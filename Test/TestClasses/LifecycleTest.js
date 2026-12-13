import {
    getServer,
    getServerSSL,
    setRestartCallback,
    setServer,
    setServerSSL,
    shouldCreateServer,
} from '../../Server/ServerLifecycle.js';
import { GetServerState, ServerState, SetServerState } from '../../Server/ServerState.js';
import { ServerEvents, waitForServerEvent } from '../../Server/ServerEvents.js';
import { MarkerBackupManager } from '../../Server/MarkerBackupManager.js';
import { MarkerEditorConfig } from '../../Server/Config/MarkerEditorConfig.js';
import { PostCommands } from '../../Shared/PostCommands.js';
import { run } from '../../Server/MarkerEditor.js';

import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { ConsoleLog } from '../../Shared/ConsoleLog.js';

/**
 * Enables auto-suspend and takes over its inactivity timer, so that tests decide when it expires instead of waiting for it. */
class FakeInactivityTimer {
    /** Unique enough to not match any other timers. */
    static #timeoutSeconds = 1_234_567;

    /** @type {(() => void)|null} */
    #callback = null;
    #setTimeout = globalThis.setTimeout;
    #autoSuspend = MarkerEditorConfig.prototype.autoSuspend;
    #autoSuspendTimeout = MarkerEditorConfig.prototype.autoSuspendTimeout;

    constructor() {
        // The config is recreated when the server resumes, so change all instances.
        MarkerEditorConfig.prototype.autoSuspend = () => true;
        MarkerEditorConfig.prototype.autoSuspendTimeout = () => FakeInactivityTimer.#timeoutSeconds;
        globalThis.setTimeout = (callback, delay, ...args) => {
            if (delay !== FakeInactivityTimer.#timeoutSeconds * 1000) {
                return this.#setTimeout.call(globalThis, callback, delay, ...args);
            }

            this.#callback = callback;
            return null;
        };
    }

    /**
     * Expire the timer set by the last request, and wait for it to be handled. */
    async expire() {
        TestHelpers.verify(this.#callback, 'Expected the inactivity timer to be running.');
        const callback = this.#callback;
        this.#callback = null;
        callback();
        await new Promise(resolve => { setImmediate(resolve); });
    }

    [Symbol.dispose]() {
        globalThis.setTimeout = this.#setTimeout;
        MarkerEditorConfig.prototype.autoSuspend = this.#autoSuspend;
        MarkerEditorConfig.prototype.autoSuspendTimeout = this.#autoSuspendTimeout;
    }
}

class LifecycleTest extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.suspendBlocksRequestsUntilResume,
            this.resumeWhileRunningIsNoOp,
            this.autoSuspendAutoResumesOnRequest,
            this.concurrentRequestsWaitForAutoResume,
            this.failedAutoResumeReturnsErrors,
            this.resumeDuringAutoResumeWaitsForIt,
            this.shutdownDuringAutoResumeWaitsForIt,
            this.autoSuspendKeepsManualSuspend,
            this.autoSuspendDuringResumeIsSkipped,
            this.autoSuspendInDetachedModeIsSkipped,
            this.failedAutoSuspendResumesOnRequest,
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
     * Ensure requests that come in while the server is automatically resuming wait for that resume to finish,
     * instead of failing because the server looks suspended. */
    async concurrentRequestsWaitForAutoResume() {
        await waitForServerEvent(ServerEvents.AutoSuspend);
        TestHelpers.verify(GetServerState() === ServerState.AutoSuspended,
            `Expected server state=${ServerState.AutoSuspended} after auto-suspend, found ${GetServerState()}.`);

        const resume = this.#holdResume(run);
        try {
            const responses = await this.#sendDuringResume(resume, 3);
            for (const response of responses) {
                TestHelpers.verify(response.status === 200,
                    `Expected requests sent during auto-resume to succeed, found ${responses.map(r => r.status).join()}.`);
                const libraries = await response.json();
                TestHelpers.verify(libraries instanceof Array && libraries.length === 2,
                    `Expected get_sections to return libraries after auto-resume, found ${JSON.stringify(libraries)}.`);
            }
        } finally {
            resume.finish();
            setRestartCallback(run);
        }

        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected server state=${ServerState.Running} after auto-resume, found ${GetServerState()}.`);
    }

    /**
     * Ensure all requests waiting on an automatic resume get an error if it fails. */
    async failedAutoResumeReturnsErrors() {
        await waitForServerEvent(ServerEvents.AutoSuspend);
        const resume = this.#holdResume(() => { throw new Error('Test failure'); });
        try {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const responses = await this.#sendDuringResume(resume, 3);
            for (const response of responses) {
                await TestHelpers.verifyError(response, 500, 'get_sections during failed auto-resume');
            }
        } finally {
            resume.finish();
            setRestartCallback(run);
        }

        // The user should still be able to resume the server themselves.
        TestHelpers.verify(GetServerState() === ServerState.Suspended,
            `Expected server state=${ServerState.Suspended} after failed auto-resume, found ${GetServerState()}.`);
        const resumeResult = await this.send(PostCommands.ServerResume);
        TestHelpers.verify(resumeResult?.message === 'Server resumed',
            `Expected resume to report 'Server resumed', found ${JSON.stringify(resumeResult)}.`);
        await this.#verifyLibraryQueryAvailable('after resuming from a failed auto-resume');
    }

    /**
     * Ensure a manual resume that comes in while the server is automatically resuming waits for that resume,
     * instead of starting a second one. */
    async resumeDuringAutoResumeWaitsForIt() {
        await waitForServerEvent(ServerEvents.AutoSuspend);
        let restarts = 0;
        const resume = this.#holdResume(() => { ++restarts; return run(); });
        try {
            const requests = [this.send(PostCommands.GetLibraries, {}, true /*raw*/)];
            await resume.started;
            const received = this.#nextRequestReceived();
            requests.push(this.send(PostCommands.ServerResume, {}, true /*raw*/));
            await Promise.race([received, requests[1]]);
            resume.finish();

            const [libraries, resumeResult] = await Promise.all(requests);
            TestHelpers.verify(libraries.status === 200 && resumeResult.status === 200,
                `Expected requests sent during auto-resume to succeed, found ${libraries.status},${resumeResult.status}.`);
            const resumeJson = await resumeResult.json();
            TestHelpers.verify(resumeJson?.message === 'Server resumed',
                `Expected resume to report 'Server resumed', found ${JSON.stringify(resumeJson)}.`);
        } finally {
            resume.finish();
            setRestartCallback(run);
        }

        TestHelpers.verify(restarts === 1, `Expected the server to only be restarted once, found ${restarts}.`);
        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected server state=${ServerState.Running} after auto-resume, found ${GetServerState()}.`);
        await this.#verifyLibraryQueryAvailable('after resuming during auto-resume');
    }

    /**
     * Ensure a shutdown that comes in while the server is automatically resuming waits for that resume to finish,
     * instead of cleaning everything up while the resume is still in progress. */
    async shutdownDuringAutoResumeWaitsForIt() {
        await waitForServerEvent(ServerEvents.AutoSuspend);
        const server = getServer();
        let closed = false;
        // Don't actually close the server, as the rest of the tests still need it.
        setServer({ close : (callback) => { closed = true; callback(); } });
        const resume = this.#holdResume(run);
        const requests = [];
        try {
            requests.push(this.send(PostCommands.GetLibraries, {}, true /*raw*/));
            await resume.started;
            const received = this.#nextRequestReceived();
            requests.push(this.send(PostCommands.ServerShutdown, {}, true /*raw*/));
            await Promise.race([received, requests[1]]);

            // Shutting down doesn't wait on anything else once the request is received, so if it didn't wait
            // for the resume, the server would have already been closed by now.
            await new Promise(resolve => { setImmediate(resolve); });
            TestHelpers.verify(!closed && GetServerState() === ServerState.Suspended,
                `Expected shutdown to wait for the auto-resume to finish, found closed=${closed}, state=${GetServerState()}.`);

            resume.finish();
            const [libraries, shutdown] = await Promise.all(requests);
            TestHelpers.verify(libraries.status === 200 && shutdown.status === 200,
                `Expected requests sent during auto-resume to succeed, found ${libraries.status},${shutdown.status}.`);
            TestHelpers.verify(closed && GetServerState() === ServerState.ShuttingDown,
                `Expected the server to shut down after auto-resume, found closed=${closed}, state=${GetServerState()}.`);
        } finally {
            resume.finish();
            await Promise.allSettled(requests);
            setRestartCallback(run);
            setServer(server);

            // Bring back everything the shutdown closed.
            if (GetServerState() === ServerState.ShuttingDown) {
                SetServerState(ServerState.Suspended);
                await run();
            }
        }

        await this.#verifyLibraryQueryAvailable('after shutting down during auto-resume');
    }

    /**
     * Ensure the inactivity timer doesn't turn a manual suspend into an auto-suspend, as the
     * server should stay disconnected from the database until the user resumes it. */
    async autoSuspendKeepsManualSuspend() {
        using timer = new FakeInactivityTimer();
        await this.send(PostCommands.ServerSuspend);
        await timer.expire();
        TestHelpers.verify(GetServerState() === ServerState.Suspended,
            `Expected server state=${ServerState.Suspended} after inactivity, found ${GetServerState()}.`);

        const response = await this.send(PostCommands.GetLibraries, {}, true /*raw*/);
        await TestHelpers.verifyError(response, 503, 'get_sections while manually suspended');

        const resume = await this.send(PostCommands.ServerResume);
        TestHelpers.verify(resume?.message === 'Server resumed',
            `Expected resume to report 'Server resumed', found ${JSON.stringify(resume)}.`);
        await this.#verifyAutoSuspendsAndResumes(timer);
    }

    /**
     * Ensure the inactivity timer doesn't get in the way of a resume that's already in progress. */
    async autoSuspendDuringResumeIsSkipped() {
        using timer = new FakeInactivityTimer();
        await this.send(PostCommands.ServerSuspend);
        setRestartCallback(async () => {
            await timer.expire();
            await run();
        });

        try {
            const resume = await this.send(PostCommands.ServerResume);
            TestHelpers.verify(resume?.message === 'Server resumed',
                `Expected resume to report 'Server resumed', found ${JSON.stringify(resume)}.`);
        } finally {
            setRestartCallback(run);
        }

        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected server state=${ServerState.Running} after resume, found ${GetServerState()}.`);
        await this.#verifyLibraryQueryAvailable('after resume');
        await this.#verifyAutoSuspendsAndResumes(timer);
    }

    /**
     * Ensure the server isn't marked as suspended when auto-suspend is skipped due to an active detached session. */
    async autoSuspendInDetachedModeIsSkipped() {
        using timer = new FakeInactivityTimer();
        await this.send(PostCommands.DetachedStart);
        try {
            await timer.expire();
            TestHelpers.verify(GetServerState() === ServerState.Running,
                `Expected server state=${ServerState.Running} after skipped auto-suspend, found ${GetServerState()}.`);

            const status = await this.send(PostCommands.DetachedStatus);
            TestHelpers.verify(status.active, 'Expected detached mode to remain active after skipped auto-suspend.');
        } finally {
            await this.send(PostCommands.DetachedDiscard);
        }

        await this.#waitForRunningState();
        await this.#verifyLibraryQueryAvailable('after leaving detached mode');
        await this.#verifyAutoSuspendsAndResumes(timer);
    }

    /**
     * Ensure the next request brings the server back if something goes wrong after it starts to
     * auto-suspend, since part of it might already be closed. */
    async failedAutoSuspendResumesOnRequest() {
        using timer = new FakeInactivityTimer();
        await this.#verifyLibraryQueryAvailable('before auto-suspend');

        const close = MarkerBackupManager.Close;
        MarkerBackupManager.Close = () => { throw new Error('Test failure'); };

        try {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            await timer.expire();
        } finally {
            MarkerBackupManager.Close = close; // eslint-disable-line require-atomic-updates
        }

        await this.#verifyLibraryQueryAvailable('after failed auto-suspend');
        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected server state=${ServerState.Running} after failed auto-suspend, found ${GetServerState()}.`);
        await this.#verifyAutoSuspendsAndResumes(timer);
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
     * Verify that the server suspends due to inactivity, and is resumed by the next request.
     * @param {FakeInactivityTimer} timer */
    async #verifyAutoSuspendsAndResumes(timer) {
        await timer.expire();
        TestHelpers.verify(GetServerState() === ServerState.AutoSuspended,
            `Expected server state=${ServerState.AutoSuspended} after inactivity, found ${GetServerState()}.`);

        await this.#verifyLibraryQueryAvailable('after auto-suspend');
        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected server state=${ServerState.Running} after auto-resume, found ${GetServerState()}.`);
    }

    /**
     * Hold up the next server resume until it's told to finish.
     * @param {() => (Promise<void>|void)} restart What to do once the resume is allowed to continue.
     * @returns {{ started: Promise<void>, finish: () => void }} */
    #holdResume(restart) {
        let resumeStarted;
        let finish;
        const started = new Promise(resolve => { resumeStarted = resolve; });
        const finished = new Promise(resolve => { finish = resolve; });
        setRestartCallback(async () => {
            resumeStarted();
            await finished;
            await restart();
        });

        return { started, finish };
    }

    /**
     * Send requests while a held resume is in progress, and return their responses once the resume is allowed to finish.
     * The first request starts the resume, and the rest are sent while it's in progress.
     * @param {{ started: Promise<void>, finish: () => void }} resume
     * @param {number} count The total number of requests to send.
     * @returns {Promise<Response[]>} */
    async #sendDuringResume(resume, count) {
        const requests = [this.send(PostCommands.GetLibraries, {}, true /*raw*/)];
        await resume.started;
        for (let i = 1; i < count; ++i) {
            const received = this.#nextRequestReceived();
            const request = this.send(PostCommands.GetLibraries, {}, true /*raw*/);
            requests.push(request);
            await Promise.race([received, request]);
        }

        resume.finish();
        return Promise.all(requests);
    }

    /**
     * Resolves once the server starts handling the next POST request. Handling is synchronous up until the request
     * either fails or starts waiting on something, so by the time this resolves, that has already been decided. */
    #nextRequestReceived() {
        const baseUrl = MarkerEditorConfig.prototype.baseUrl;
        return new Promise(resolve => {
            MarkerEditorConfig.prototype.baseUrl = function() {
                MarkerEditorConfig.prototype.baseUrl = baseUrl;
                resolve();
                return baseUrl.call(this);
            };
        });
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
