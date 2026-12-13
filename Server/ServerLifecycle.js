/** @typedef {!import('express').Response} ExpressResponse */
/** @typedef {!import('http').Server} httpServer */

import { GetServerState, ServerState, SetServerState } from './ServerState.js';
import { sendJsonError, sendJsonSuccess } from './ServerHelpers.js';
import { ServerEventHandler, ServerEvents } from './ServerEvents.js';
import { AuthDatabase } from './Authentication/AuthDatabase.js';
import { ContextualLog } from '../Shared/ConsoleLog.js';
import { DatabaseImportExport } from './ImportExport.js';
import { DetachedSession } from './DetachedSession.js';
import { isTestRun } from './CLIHandler.js';
import { MarkerBackupManager } from './MarkerBackupManager.js';
import { MarkerCacheManager } from './MarkerCacheManager.js';
import { MarkerEditorConfig } from './Config/MarkerEditorConfig.js';
import { PlexQueryManager } from './PlexQueryManager.js';
import { PostCommands } from '../Shared/PostCommands.js';
import { ThumbnailManager } from './ThumbnailManager.js';

import LegacyMarkerBreakdown from './LegacyMarkerBreakdown.js';
import ServerError from './ServerError.js';

const Log = ContextualLog.Create('ServerLifecycle');

/**
 * HTTP server instance.
 * @type {httpServer|null} */
let Server = null;

/**
 * HTTPS server instance.
 * @type {httpServer|null} */
let ServerSSL = null;

/**
 * The response to our resume event. Kept at the module scope
 * to avoid passing it through the mess of init callbacks initiated by `run()`.
 * @type {ExpressResponse|null} */
let ResumeResponse = null;

/**
 * The response data to send once we're ready to resume. If not set, a
 * default 'resumed' message will be sent.
 * @type {*} */
let ResumeData;

/**
 * The automatic resume that's currently in progress, if any. Requests that come in while
 * we're resuming wait on this instead of being rejected because the server is suspended.
 * @type {Promise<void>|null} */
let AutoResumePromise = null;

/**
 * Callback to restart the server. Set by MarkerEditor.js to avoid circular dependency.
 * @type {() => Promise<void>} */
let restartCallback = () => { Log.error('restartCallback not set!'); };

/**
 * Set the callback that restarts the server.
 * @param {() => Promise<void>} callback */
export function setRestartCallback(callback) {
    restartCallback = callback;
}

/**
 * Get the current HTTP server instance.
 * @returns {httpServer|null} */
export function getServer() { return Server; }

/**
 * Get the current HTTPS server instance.
 * @returns {httpServer|null} */
export function getServerSSL() { return ServerSSL; }

/**
 * Set the HTTP server instance.
 * @param {httpServer|null} server */
export function setServer(server) { Server = server; }

/**
 * Set the HTTPS server instance.
 * @param {httpServer|null} server */
export function setServerSSL(server) { ServerSSL = server; }

/**
 * Clear both server instances (used during restart). */
export function clearServers() {
    Server = null;
    ServerSSL = null;
}

/**
 * Wait for the server to be in a "ready" state (running or suspended),
 * used to ensure we don't try to restart/shutdown when we're already
 * attempting to change states. There's definitely a better way than
 * what's essentially a spin lock, but cases that require this should
 * be rare, mainly isolated to tests.
 * The server is also Suspended while it's automatically resuming, so wait for that to finish (or fail) too. */
async function waitForStable() {
    while (!ServerState.Stable() || isAutoResuming()) {
        await new Promise((resolve, _) => { setTimeout(resolve, 100); });
    }
}

/**
 * Properly close out open resources in preparation for shutting down the process.
 * @param {boolean} fullShutdown Whether we're _really_ shutting down the process, or just suspending/restarting it.
 * @param {boolean} [resetConfig=true] Whether to close the config. */
export function cleanupForShutdown(fullShutdown, resetConfig = true) {
    LegacyMarkerBreakdown.Clear();
    MarkerCacheManager.Close();
    DatabaseImportExport.Close(fullShutdown);
    PlexQueryManager.Close();
    MarkerBackupManager.Close();
    ThumbnailManager.Close(fullShutdown);

    // Ensure this is always last, as some classes above may rely on values here.
    // Also don't close it if we're just suspending the server, as the server itself
    // is still running and needs values from the config.
    if (resetConfig) {
        MarkerEditorConfig.Close();
    }

    // Either we failed to resume the server, or we got a shutdown request in the middle of
    // resuming. Send a failure response now so the server can close cleanly.
    if (ResumeResponse) {
        sendJsonError(ResumeResponse, new ServerError(`Failed to resume server.`, 500));
        ResumeResponse = null;
    }
}

/**
 * Shut down the server and exit the process (if we're not restarting).
 * @param {String} signal The signal that initiated this shutdown.
 * @param {boolean} [restart=false] Whether we should restart the server after closing */
export async function handleClose(signal, restart = false) {
    SetServerState(ServerState.ShuttingDown);
    if (restart) {
        Log.info(`${signal} detected, attempting shut down for a reboot...`);
    } else {
        Log.info(`${signal} detected, attempting to exit cleanly... Ctrl+Break to exit immediately`);
    }

    cleanupForShutdown(!restart);
    const exitFn = async (error, forRestart) => {
        if (forRestart) {
            Log.info('Restarting server...');
            SetServerState(ServerState.ReInit);
            clearServers();
            await restartCallback();
        } else if (!isTestRun()) {
            // Gross, but integration tests does its own killing
            // of the process.
            Log.info('Exiting process.');

            setTimeout(() => process.exit(error ? 1 : 0), 1000);
        }
    };

    let anyError = false;
    const closeFn = (r, s) =>
        (err) => {
            if (err) {
                anyError = true;
                Log.error(err, `Failed to cleanly shut down ${s} server`);
            } else {
                Log.info(`Successfully shut down ${s} server.`);
            }

            // Only close session DB after the server itself has shut down.
            if (!restart) {
                AuthDatabase.Close();
            }

            r();
        };

    await Promise.all([
        new Promise(r => { if (Server) { Server.close(closeFn(r, 'HTTP')); } else { r(); } }),
        new Promise(r => { if (ServerSSL) { ServerSSL.close(closeFn(r, 'HTTPS')); } else { r(); } })
    ]);

    await exitFn(anyError || (!Server && !ServerSSL), restart);
}

/**
 * Shuts down the server after a user-initiated shutdown request.
 * @param {ExpressResponse} res */
async function userShutdown(res) {
    // Make sure we're in a stable state before shutting down
    await waitForStable();
    sendJsonSuccess(res);
    await handleClose('User Shutdown');
}

/**
 * Restarts the server after a user-initiated restart request.
 * @param {ExpressResponse} res
 * @param {*} [data] Optional data to return in the response. */
async function userRestart(res, data = undefined) {
    await waitForStable();
    sendJsonSuccess(res, data);
    await handleClose('User Restart', true /*restart*/);
}

/**
 * Suspends the server, keeping the HTTP server running, but disconnects from the Plex database.
 * @param {ExpressResponse} [res] Optional response object (not present for auto-suspend).
 * @param {boolean} [autoSuspend=false] Whether this request originated from auto-suspend logic.
 * @returns {Promise<boolean>} True if server was suspended, false if skipped. */
async function userSuspend(res, autoSuspend=false) {
    Log.verbose('Attempting to pause the server');
    await waitForStable();

    // The user expects a manual suspend to last until they resume it themselves. This also covers being in the
    // middle of a resume/reload, which we don't want to interrupt.
    if (autoSuspend && [ServerState.Suspended, ServerState.AutoSuspended].includes(GetServerState())) {
        Log.verbose('Server is already suspended. Skipping auto-suspend.');
        return false;
    }

    if (DetachedSession?.active() || DetachedSession?.starting()) {
        const message = DetachedSession.starting() ?
            'Cannot suspend server while detached mode is starting.' :
            'Cannot suspend server while detached mode is active.';
        if (autoSuspend) {
            Log.verbose(`${message} Skipping auto-suspend.`);
            return false;
        }

        throw new ServerError(message, 409, true /*expected*/);
    }

    // Set this before cleaning up so that the next request resumes the server even if auto-suspend fails partway through.
    SetServerState(autoSuspend ? ServerState.AutoSuspended : ServerState.Suspended);
    cleanupForShutdown(false /*fullShutdown*/, false /*resetConfig*/);
    Log.info('Server successfully suspended.');

    // We won't have a response for auto-suspend.
    if (res) {
        sendJsonSuccess(res);
    }

    return true;
}

/**
 * Resumes the server after being disconnected from the Plex database.
 * @param {ExpressResponse} res */
async function userResume(res) {
    Log.verbose('Attempting to resume the server');
    // The server is also Suspended while it's automatically resuming. Wait for that instead of starting another resume.
    if (isAutoResuming()) {
        Log.verbose('userResume: Waiting for automatic resume to finish');
        await autoResume();
        return sendJsonSuccess(res, { message : 'Server resumed' });
    }

    if (GetServerState() !== ServerState.Suspended) {
        Log.verbose(`userResume: Server isn't suspended (${GetServerState()})`);
        return sendJsonSuccess(res, { message : 'Server is not suspended' });
    }

    if (ResumeResponse) {
        Log.verbose('userResume: Already in a resume operation');
        return sendJsonSuccess(res, { message : 'Server is already resuming.' });
    }

    ResumeResponse = res;

    // Only once we resume do we clear out the old config and reload any potential changes.
    MarkerEditorConfig.Close();
    restartCallback();
}

/**
 * Restart without restarting the HTTP server. Essentially a suspend+resume.
 * @param {ExpressResponse} res
 * @param {*} [data] Optional data to return in the response. */
function userReload(res, data) {
    Log.verbose('Attempting to reload marker data');
    if (![ServerState.Running, ServerState.RunningWithoutConfig].includes(GetServerState())) {
        return sendJsonError(res, new ServerError('Server must be running in order to reload.', 400));
    }

    SetServerState(ServerState.Suspended);
    cleanupForShutdown(false /*fullShutdown*/);
    if (ResumeResponse) {
        Log.verbose('userReload: Already in the middle of a user operation');
        return sendJsonSuccess(res, { message : 'Server is already resuming.' });
    }

    ResumeResponse = res;
    ResumeData = data;
    restartCallback();
}

/**
 * Return whether we're in the middle of automatically resuming the server. The server state is
 * Suspended while that happens, but requests should wait for it instead of being rejected. */
export function isAutoResuming() {
    return !!AutoResumePromise;
}

/**
 * Automatically resumes the server after it was previously suspended due to inactivity.
 * If it's already being resumed, waits for that resume to finish instead. */
export async function autoResume() {
    if (!AutoResumePromise) {
        if (GetServerState() !== ServerState.AutoSuspended) {
            Log.verbose(`autoResume: Server isn't auto-suspended (${GetServerState()})`);
            return;
        }

        // TODO: Do we need to handle any potential issues with ResumeResponse/ResumeData?
        Log.info('Resuming server after auto-suspended.');
        SetServerState(ServerState.Suspended);
        const resume = (async () => {
            await restartCallback();
            Log.info('Server automatically resumed after inactivity.');
        })();

        // finally() always runs asynchronously, so this can't be cleared before it's set.
        AutoResumePromise = resume.finally(() => { AutoResumePromise = null; });
    }

    try {
        await AutoResumePromise;
    } catch (err) {
        // Every waiting request gets its own error, since the original one is shared between all of them.
        // The server is left suspended, so the user can try to resume it themselves.
        throw new ServerError(`Failed to resume server: ${err.message}`, 500);
    }
}

/**
 * Return whether we should attempt to create the server. Will only return false
 * if we're resuming from a previous suspension.
 * @returns {boolean} */
export function shouldCreateServer() {
    // Check both, as only the HTTPS server will exist if sslOnly is set.
    if (!Server && !ServerSSL) {
        return true;
    }

    if (GetServerState() !== ServerState.Suspended && GetServerState() !== ServerState.SoftBoot) {
        Log.warn('Calling launchServer when server already exists!');
    }

    SetServerState(ServerState.Running);
    if (ResumeResponse) {
        const data = ResumeData || { message : 'Server resumed' };
        sendJsonSuccess(ResumeResponse, data);
        ResumeResponse = null;
        ResumeData = null;
    }

    return false;
}

/**
 * Map of server actions (shutdown/restart/etc) to their corresponding functions.
 * Split from EndpointMap as some of these require direct access to the ExpressResponse.
 * @type {{[endpoint: string]: (res: ExpressResponse) => any}} */
export const ServerActionMap = {
    [PostCommands.ServerShutdown] : (res) => userShutdown(res),
    [PostCommands.ServerRestart]  : (res) => userRestart(res),
    [PostCommands.ServerSuspend]  : (res) => userSuspend(res),
    [PostCommands.ServerResume]   : (res) => userResume(res),
    [PostCommands.ServerReload]   : (res) => userReload(res),
};

// Register event handlers for server lifecycle events
ServerEventHandler.on(ServerEvents.HardRestart, (response, data, resolve) => {
    userRestart(response, data).catch(err => {
        Log.error(err.message, 'Hard restart failed');
    }).finally(() => {
        resolve();
    });
});

ServerEventHandler.on(ServerEvents.SoftRestart, (response, data, resolve) => {
    userReload(response, data);
    resolve();
});

ServerEventHandler.on(ServerEvents.AutoSuspend, (resolve) => {
    userSuspend(undefined, true /*autoSuspend*/).then((suspended) => {
        if (suspended) {
            Log.info('Server auto-suspended due to inactivity.');
        }
    }).catch(err => {
        Log.error(err.message, 'Auto-suspend failed');
    }).finally(() => {
        resolve();
    });
});
