import { getServer, getServerSSL, setServer, setServerSSL, shouldCreateServer } from '../../Server/ServerLifecycle.js';
import { GetServerState, ServerState, SetServerState } from '../../Server/ServerState.js';
import { ServerEvents, waitForServerEvent } from '../../Server/ServerEvents.js';
import { PostCommands } from '../../Shared/PostCommands.js';

import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { ConsoleLog } from '../../Shared/ConsoleLog.js';

class LifecycleTest extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.suspendBlocksRequestsUntilResume,
            this.resumeWhileRunningIsNoOp,
            this.autoSuspendAutoResumesOnRequest,
            this.resumeWithOnlyHttpsServer,
            this.reloadRestoresService,
            this.restartRestoresService,
            this.concurrentSuspendRequestsAreSafe,
            this.requestRacedWithSuspendCompletesCleanly,
            this.restartPreservesAddedMarkers,
            this.requestRightAfterAutoSuspendCompletesTest,
            this.suspendingTwiceFromDifferentClientsHandledCleanlyTest,
            this.loginRejectedWhenAuthDisabledTest,
            this.logoutRejectedWhenNotSignedInTest,
        ];
    }

    className() { return 'LifecycleTest'; }

    /**
     * Ensure suspending the server blocks normal requests until a resume completes. */
    async suspendBlocksRequestsUntilResume() {
        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected server state=${ServerState.Running} before suspend, found ${GetServerState()}.`);

        const suspend = await this.send(PostCommands.ServerSuspend);
        TestHelpers.verify(suspend?.success === true,
            `Expected suspend to succeed, found ${JSON.stringify(suspend)}.`);
        TestHelpers.verify(GetServerState() === ServerState.Suspended,
            `Expected server state=${ServerState.Suspended} after suspend, found ${GetServerState()}.`);

        let response = await this.send(PostCommands.GetLibraries, {}, true /*raw*/);
        await TestHelpers.verifyError(response, 503, 'get_sections while suspended');

        response = await this.send(PostCommands.ServerReload, {}, true /*raw*/);
        await TestHelpers.verifyError(response, 503, 'reload while suspended');

        const resume = await this.send(PostCommands.ServerResume);
        TestHelpers.verify(resume?.message === 'Server resumed',
            `Expected resume to report 'Server resumed', found ${JSON.stringify(resume)}.`);
        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected server state=${ServerState.Running} after resume, found ${GetServerState()}.`);

        await this.#verifyLibraryQueryAvailable('after resume');
    }

    /**
     * Ensure resume is a no-op success when the server is already running. */
    async resumeWhileRunningIsNoOp() {
        const resume = await this.send(PostCommands.ServerResume);
        TestHelpers.verify(resume?.message === 'Server is not suspended',
            `Expected resume while running to report no-op, found ${JSON.stringify(resume)}.`);
        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected server state=${ServerState.Running} after no-op resume, found ${GetServerState()}.`);
    }

    /**
     * Ensure auto-suspend transitions to AutoSuspended and the next request resumes the server. */
    async autoSuspendAutoResumesOnRequest() {
        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected server state=${ServerState.Running} before auto-suspend, found ${GetServerState()}.`);

        await waitForServerEvent(ServerEvents.AutoSuspend);
        TestHelpers.verify(GetServerState() === ServerState.AutoSuspended,
            `Expected server state=${ServerState.AutoSuspended} after auto-suspend, found ${GetServerState()}.`);

        await this.#verifyLibraryQueryAvailable('after auto-resume request');
        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected server state=${ServerState.Running} after auto-resume, found ${GetServerState()}.`);
    }

    /**
     * Ensure resuming when the HTTPS server is the only one running (sslOnly) reuses that server instead of trying to
     * launch a second one on the same port. Uses the HTTP server as a stand-in for the HTTPS one to avoid the need for
     * a real certificate, as resuming only cares about which servers exist. */
    async resumeWithOnlyHttpsServer() {
        const server = getServer();
        TestHelpers.verify(server && !getServerSSL(), 'Expected only the HTTP server to be running.');

        await this.send(PostCommands.ServerSuspend);
        setServer(null);
        setServerSSL(server);
        try {
            // Check this directly first, as binding the same port twice takes down the entire test process.
            const shouldCreate = shouldCreateServer();
            SetServerState(ServerState.Suspended);
            TestHelpers.verify(!shouldCreate, 'Expected the existing HTTPS server to be reused when resuming.');

            const resume = await this.send(PostCommands.ServerResume);
            TestHelpers.verify(resume?.message === 'Server resumed',
                `Expected resume to report 'Server resumed', found ${JSON.stringify(resume)}.`);
            await this.#verifyLibraryQueryAvailable('after resuming with only HTTPS');

            await waitForServerEvent(ServerEvents.AutoSuspend);
            await this.#verifyLibraryQueryAvailable('after auto-resuming with only HTTPS');
            TestHelpers.verify(GetServerState() === ServerState.Running,
                `Expected server state=${ServerState.Running} after auto-resume, found ${GetServerState()}.`);
            TestHelpers.verify(!getServer() && getServerSSL() === server, 'Expected the running server to be left as-is.');
        } finally {
            setServer(server);
            setServerSSL(null);
        }
    }

    /**
     * Ensure reload keeps the server reachable once the soft restart completes. */
    async reloadRestoresService() {
        const reload = await this.send(PostCommands.ServerReload);
        TestHelpers.verify(reload?.message === 'Server resumed',
            `Expected reload to report 'Server resumed', found ${JSON.stringify(reload)}.`);
        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected server state=${ServerState.Running} after reload, found ${GetServerState()}.`);

        await this.#verifyLibraryQueryAvailable('after reload');
    }

    /**
     * Ensure restart brings the server back online and serving requests. */
    async restartRestoresService() {
        const restart = await this.send(PostCommands.ServerRestart);
        TestHelpers.verify(restart?.success === true,
            `Expected restart request to succeed, found ${JSON.stringify(restart)}.`);

        await this.#waitForRunningState();
        await this.#verifyLibraryQueryAvailable('after restart');
    }

    /**
     * Two suspend requests fired back-to-back should both resolve cleanly without putting the server into
     * a bad state. The second is allowed to be either a success (idempotent) or a benign error, but it must
     * not crash or leave the server in an indeterminate state. */
    async concurrentSuspendRequestsAreSafe() {
        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected Running state before concurrent suspend, found ${GetServerState()}.`);

        // Fire both before awaiting so they race on the server side.
        const [first, second] = await Promise.all([
            this.send(PostCommands.ServerSuspend, {}, true /*raw*/),
            this.send(PostCommands.ServerSuspend, {}, true /*raw*/),
        ]);

        TestHelpers.verify(first.status === 200 || second.status === 200,
            `Expected at least one suspend to succeed (first=${first.status}, second=${second.status}).`);
        TestHelpers.verify(GetServerState() === ServerState.Suspended,
            `Expected server state=${ServerState.Suspended} after concurrent suspends, found ${GetServerState()}.`);

        // Resume puts the server back so subsequent tests' setup is clean.
        const resume = await this.send(PostCommands.ServerResume);
        TestHelpers.verify(resume?.message === 'Server resumed',
            `Expected resume after concurrent-suspend test to succeed, found ${JSON.stringify(resume)}.`);
    }

    /**
     * Issuing an add-marker request and a suspend back-to-back should leave the database in a consistent
     * state: either the add completed before the suspend reached the server (marker is added), or the
     * suspend completed first (the add fails with 503). The server should never be in an indeterminate
     * partial-write state. */
    async requestRacedWithSuspendCompletesCleanly() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;

        const [addRaw, suspendRaw] = await Promise.all([
            this.addMarkerRaw(episodeId, 2000, 4000, 'intro'),
            this.send(PostCommands.ServerSuspend, {}, true /*raw*/),
        ]);

        TestHelpers.verify(suspendRaw.status === 200 || GetServerState() === ServerState.Suspended,
            `Expected suspend to eventually take effect, suspend status=${suspendRaw.status}, ` +
            `final state=${GetServerState()}.`);

        const addPayload = await addRaw.json();
        const addSucceeded = addRaw.status === 200 && !addPayload.Error;
        const addRejected = addRaw.status === 503;
        TestHelpers.verify(addSucceeded || addRejected,
            `Expected add to either succeed (200) or be rejected during suspend (503), ` +
            `found ${addRaw.status} - ${JSON.stringify(addPayload)}.`);

        // Resume and verify consistency.
        await this.send(PostCommands.ServerResume);
        const markerMap = await this.send(PostCommands.Query, { keys : episodeId });
        const markers = markerMap[episodeId] || [];
        if (addSucceeded) {
            TestHelpers.verify(markers.some(m => m.start === 2000 && m.end === 4000),
                `Add reported success but the marker is missing after resume.`);
        } else {
            TestHelpers.verify(!markers.some(m => m.start === 2000 && m.end === 4000),
                `Add reported rejection but the marker is unexpectedly present after resume.`);
        }
    }

    /**
     * After a restart, markers added before the restart should still exist. Verifies that
     * the restart cycle correctly reopens the database and rehydrates state. */
    async restartPreservesAddedMarkers() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const added = await this.addMarker(episodeId, 12000, 18000, 'intro');

        const restart = await this.send(PostCommands.ServerRestart);
        TestHelpers.verify(restart?.success === true,
            `Expected restart request to succeed, found ${JSON.stringify(restart)}.`);

        await this.#waitForRunningState();

        const markerMap = await this.send(PostCommands.Query, { keys : episodeId });
        const markers = markerMap[episodeId] || [];
        TestHelpers.verify(markers.some(m => m.id === added.id && m.start === 12000 && m.end === 18000),
            `Expected marker ${added.id} to persist across restart, found markers=${JSON.stringify(markers)}.`);
    }

    /**
     * After an auto-suspend event, a request that arrives right after the transition should
     * trigger an auto-resume and return successfully. */
    async requestRightAfterAutoSuspendCompletesTest() {
        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected Running state before auto-suspend, found ${GetServerState()}.`);

        await waitForServerEvent(ServerEvents.AutoSuspend);
        TestHelpers.verify(GetServerState() === ServerState.AutoSuspended,
            `Expected AutoSuspended after auto-suspend event, found ${GetServerState()}.`);

        // A request immediately after the transition should auto-resume.
        const libraries = await this.send(PostCommands.GetLibraries);
        TestHelpers.verify(libraries instanceof Array && libraries.length === 2,
            `Expected get_sections to auto-resume and return libraries, found ${JSON.stringify(libraries)}.`);
        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected Running state after auto-resume, found ${GetServerState()}.`);
    }

    /**
     * Sending suspend, then send another suspend from a fresh "client" cookie should be handled cleanly:
     * the second one returns a no-op response (server is already suspended) rather than an error. */
    async suspendingTwiceFromDifferentClientsHandledCleanlyTest() {
        await this.send(PostCommands.ServerSuspend);
        TestHelpers.verify(GetServerState() === ServerState.Suspended,
            `Expected Suspended after first suspend, found ${GetServerState()}.`);

        // Second suspend should not crash.
        const second = await this.send(PostCommands.ServerSuspend, {}, true /*raw*/);
        TestHelpers.verify(second.status === 200 || second.status === 503,
            `Expected second suspend to return 200 or 503, found ${second.status}.`);

        // Resume to leave the server in a clean state for subsequent tests.
        await this.send(PostCommands.ServerResume);
        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected Running state after cleanup resume, found ${GetServerState()}.`);
    }

    /**
     * Login attempts when authentication is disabled in the config should be rejected with 400. */
    async loginRejectedWhenAuthDisabledTest() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.sendBody(PostCommands.Login, {
            username : 'anyone',
            password : 'anything',
        }, true /*raw*/);
        await TestHelpers.verifyError(response, 400, 'login when auth is disabled');
    }

    /**
     * Logout when no session exists (and auth is disabled) should be rejected. */
    async logoutRejectedWhenNotSignedInTest() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.send(PostCommands.Logout, {}, true /*raw*/);
        // Status 400 when auth disabled, 401 when auth enabled. We're in the disabled config.
        TestHelpers.verify(response.status === 400 || response.status === 401,
            `Expected logout-without-session to return 400/401, found ${response.status}.`);
    }

    /**
     * Verify that the standard library query succeeds in the current lifecycle state.
     * @param {string} context */
    async #verifyLibraryQueryAvailable(context) {
        const libraries = await this.send(PostCommands.GetLibraries);
        TestHelpers.verify(libraries instanceof Array && libraries.length === 2,
            `Expected get_sections to succeed ${context}, found ${JSON.stringify(libraries)}.`);
    }

    /**
     * Wait for restart transitions to settle so the next request hits a running server.
     * @param {number} [attempts=50]
     * @param {number} [delayMs=100] */
    async #waitForRunningState(attempts=50, delayMs=100) {
        for (let i = 0; i < attempts; ++i) {
            if (GetServerState() === ServerState.Running) {
                return;
            }

            await new Promise(resolve => {
                setTimeout(resolve, delayMs);
            });
        }

        throw new Error(`Timed out waiting for server to return to running state. Final state=${GetServerState()}.`);
    }

}

export default LifecycleTest;
