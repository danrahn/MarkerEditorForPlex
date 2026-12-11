import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from 'fs';
import { join, resolve, sep } from 'path';

import { ContextualLog } from '../Shared/ConsoleLog.js';

import { isTestRun } from './CLIHandler.js';
import { ProjectRoot } from './Config/MarkerEditorConfig.js';
import ServerError from './ServerError.js';
import SqliteDatabase from './SqliteDatabase.js';

const Log = ContextualLog.Create('DetachedSession');

/**
 * Name of the table inside the fork database that holds a copy of all markers as they were when
 * the session started. Pending changes, undo, and conflict detection are all based on comparing
 * against this snapshot. The fork is never seen by Plex, so adding a table to it is safe.
 * @readonly */
export const DetachedBaselineTable = 'marker_editor_detached_baseline';

/**
 * Current version of the session state. Version 2 sessions have a marker baseline table in the fork
 * and a backup database snapshot. Version 1 sessions (or a missing version) were created before either existed.
 * @readonly */
const CurrentSessionVersion = 2;

/**
 * Error codes that can indicate something else (e.g. antivirus or a search indexer) temporarily locked a file we want to replace.
 * @readonly */
const FileLockedErrors = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * How long to wait before each attempt to replace a locked file, in milliseconds. This blocks the server, so keep the total short.
 * @readonly */
const FileLockedRetryDelays = [10, 25, 50, 100, 200, 400];

/**
 * @typedef {{
 *  version: number,
 *  mode: 'live'|'detached',
 *  liveDatabasePath: string|null,
 *  forkDatabasePath: string|null,
 *  actionsSnapshotPath: string|null,
 *  actionCheckpoint: number,
 *  startedAt: number,
 *  staleForks: string[],
 *  recoveryCheckpointStart: number,
 *  recoveryCheckpointEnd: number,
 *  recoveryPending: boolean
 * }} DetachedSessionState
 *
 * @typedef {{
 *  liveDatabase: SqliteDatabase,
 *  liveDatabasePath: string,
 *  markerTagId: number,
 *  snapshotActions: (destinationPath: string) => void,
 *  latestActionId: () => number,
 * }} DetachedStartParameters
 */

/** @type {DetachedSessionManager} */
let Instance;

/**
 * Singleton manager for the detached mode session state. Persisted to a JSON file under Backup/. */
class DetachedSessionManager {
    static #defaultState() {
        return {
            version : CurrentSessionVersion,
            mode : 'live',
            liveDatabasePath : null,
            forkDatabasePath : null,
            actionsSnapshotPath : null,
            actionCheckpoint : 0,
            startedAt : 0,
            staleForks : [],
            recoveryCheckpointStart : 0,
            recoveryCheckpointEnd : 0,
            recoveryPending : false,
        };
    }

    /** @type {DetachedSessionState} */
    #state = DetachedSessionManager.#defaultState();

    /** Root directory for the backup data (Test/Backup or Backup, depending on environment). */
    #backupRoot;

    /** Directory where fork databases are created. */
    #detachedRoot;

    /** Path to the persisted session state file. */
    #sessionFile;

    /** Whether a session is currently being started, to reject concurrent start requests. */
    #starting = false;

    /**
     * Create (or recreate) the singleton, reading persisted state from disk. Safe to call on
     * every server boot, including after suspend/resume - disk state is re-read each time so
     * recovery triggers (e.g. fork file deleted while suspended) are picked up.
     * @param {string} dataRoot */
    static CreateInstance(dataRoot) {
        Instance = new DetachedSessionManager(dataRoot);
        Instance.#load();
        return Instance;
    }

    static Close() { Instance = null; }

    /**
     * @param {string} dataRoot */
    constructor(dataRoot) {
        const root = dataRoot || (process.env.IS_DOCKER ? '/Data' : ProjectRoot());
        this.#backupRoot = join(isTestRun() ? join(root, 'Test') : root, 'Backup');
        this.#detachedRoot = join(this.#backupRoot, 'Detached');
        this.#sessionFile = join(this.#backupRoot, 'detachedSession.json');
    }

    /**
     * Load persisted state from disk and clean up any stale forks left from prior sessions. */
    #load() {
        this.#state = this.#readFromDisk();
        // If reading triggered recovery, persist that immediately so the next boot sees the recovered state.
        if (this.#state.staleForks.length > 0 || this.#state.recoveryPending) {
            this.#writeToDisk();
        }

        this.cleanupStaleForks();
    }

    /**
     * Resolve the upper bound of a pending recovery window once the backup manager is available.
     * @param {number} latestActionId */
    finalizeRecovery(latestActionId) {
        if (!this.#state.recoveryPending) {
            return;
        }

        const end = Number.isInteger(latestActionId) && latestActionId >= 0 ? latestActionId : 0;
        this.#state.recoveryCheckpointEnd = Math.max(this.#state.recoveryCheckpointStart, end);
        this.#state.recoveryPending = false;
        this.#writeToDisk();
    }

    active() { return this.#state.mode === 'detached'; }
    starting() { return this.#starting; }
    runtimeDatabasePath() { return this.active() ? this.#state.forkDatabasePath : null; }
    actionCheckpoint() { return this.active() ? this.#state.actionCheckpoint : 0; }
    liveDatabasePath() { return this.active() ? this.#state.liveDatabasePath : null; }
    forkDatabasePath() { return this.active() ? this.#state.forkDatabasePath : null; }

    /**
     * Path to the snapshot of the backup database taken when the session started, if it exists.
     * Sessions started by older versions don't have one.
     * @returns {string|null} */
    actionsSnapshotPath() {
        const path = this.active() ? this.#state.actionsSnapshotPath : null;
        return path && existsSync(path) ? path : null;
    }

    /**
     * Recovery window covering actions taken during a previous detached session that was abandoned,
     * or null if no recovery is in progress.
     * @returns {{start: number, end: number}|null} */
    recoveryWindow() {
        const { recoveryCheckpointStart, recoveryCheckpointEnd } = this.#state;
        if (recoveryCheckpointEnd <= recoveryCheckpointStart) {
            return null;
        }

        return { start : recoveryCheckpointStart, end : recoveryCheckpointEnd };
    }

    status() {
        const { recoveryCheckpointStart, recoveryCheckpointEnd } = this.#state;
        const incompleteActionIds = Math.max(0, recoveryCheckpointEnd - recoveryCheckpointStart);
        return {
            active : this.active(),
            mode : this.#state.mode,
            startedAt : this.#state.startedAt || null,
            actionCheckpoint : this.#state.actionCheckpoint,
            liveDatabasePath : this.#state.liveDatabasePath,
            forkDatabasePath : this.#state.forkDatabasePath,
            staleForks : this.#state.staleForks.length,
            incompleteActionIds : incompleteActionIds,
        };
    }

    /**
     * Start detached mode and persist the resulting state.
     *
     * The order here matters:
     * 1. Fork the live database with the backup API. Edits made through the same connection while the
     *    backup is running are reflected in the fork, so the fork is always consistent with live.
     * 2. Snapshot all markers in the fork. This is the baseline everything else is compared against.
     * 3. Snapshot the backup database and record the action checkpoint (both synchronous, so nothing can
     *    sneak in between them). Any action before the checkpoint is reflected in the fork's baseline.
     * @param {DetachedStartParameters} params */
    async start(params) {
        if (this.active() || this.#starting) {
            throw new ServerError('Detached mode is already active.', 409);
        }

        this.#starting = true;
        const forkDatabasePath = join(this.#detachedRoot, this.#newForkFilename());
        const actionsSnapshotPath = DetachedSessionManager.#actionsSnapshotPathFor(forkDatabasePath);
        try {
            await this.#createForkDatabase(params.liveDatabase, params.liveDatabasePath, forkDatabasePath);
            this.#createBaseline(forkDatabasePath, params.markerTagId);
            params.snapshotActions(actionsSnapshotPath);
            const checkpoint = params.latestActionId();

            this.#state = {
                ...DetachedSessionManager.#defaultState(),
                mode : 'detached',
                liveDatabasePath : params.liveDatabasePath,
                forkDatabasePath : forkDatabasePath,
                actionsSnapshotPath : actionsSnapshotPath,
                actionCheckpoint : Number.isInteger(checkpoint) && checkpoint >= 0 ? checkpoint : 0,
                startedAt : Math.floor(Date.now() / 1000),
                staleForks : this.#state.staleForks,
            };

            this.#writeToDisk();
            return this.status();
        } catch (err) {
            // Don't leave a partial fork behind. If we can't remove it now, it'll be retried on the next boot.
            if (!this.#tryRemoveForkFiles(forkDatabasePath)) {
                this.#state.staleForks.push(forkDatabasePath);
                this.#writeToDisk();
            }

            throw err;
        } finally {
            this.#starting = false;
        }
    }

    /**
     * End detached mode and return to live mode. The fork database is marked for deferred cleanup.
     * @throws {Error} If the new state can't be saved, in which case detached mode stays active. */
    finish() {
        if (!this.active()) {
            return this.status();
        }

        const oldFork = this.#state.forkDatabasePath;
        const newState = {
            ...DetachedSessionManager.#defaultState(),
            staleForks : [...this.#state.staleForks, ...(oldFork ? [oldFork] : [])],
        };

        this.#writeToDisk(newState);
        this.#state = newState;
        return this.status();
    }

    /**
     * Attempt to clean up stale fork databases from prior completed sessions.
     * Forks that cannot be removed (e.g. temporarily locked files) are retained.
     * @returns {number} Number of forks successfully removed. */
    cleanupStaleForks() {
        if (this.#state.staleForks.length === 0) {
            return 0;
        }

        const remaining = [];
        let removedCount = 0;
        for (const staleFork of this.#state.staleForks) {
            if (this.#tryRemoveForkFiles(staleFork)) {
                ++removedCount;
            } else {
                remaining.push(staleFork);
            }
        }

        if (remaining.length !== this.#state.staleForks.length) {
            this.#state.staleForks = remaining;
            this.#writeToDisk();
        }

        return removedCount;
    }

    /**
     * @param {string} forkPath
     * @returns {string} */
    static #actionsSnapshotPathFor(forkPath) {
        return `${forkPath}.actions.db`;
    }

    /**
     * Returns whether the given path is inside our detached directory. The session file is
     * just JSON on disk, so don't blindly trust paths from it before deleting anything.
     * @param {string} path */
    #isInDetachedRoot(path) {
        if (typeof path !== 'string' || !path) {
            return false;
        }

        const root = resolve(this.#detachedRoot) + sep;
        const target = resolve(path);
        return process.platform === 'win32' ?
            target.toLowerCase().startsWith(root.toLowerCase()) :
            target.startsWith(root);
    }

    /**
     * @param {string} forkPath
     * @returns {boolean} True if every companion file was removed (or already absent). */
    #tryRemoveForkFiles(forkPath) {
        if (!this.#isInDetachedRoot(forkPath)) {
            Log.warn(`Not removing "${forkPath}", as it is not in the detached data directory.`);
            return true; // Nothing we're willing to do, so don't keep retrying.
        }

        const actionsSnapshot = DetachedSessionManager.#actionsSnapshotPathFor(forkPath);
        for (const path of [forkPath, `${forkPath}-wal`, `${forkPath}-shm`, actionsSnapshot, `${actionsSnapshot}-journal`]) {
            if (!existsSync(path)) {
                continue;
            }

            try {
                rmSync(path, { force : true });
            } catch (_err) {
                return false;
            }
        }

        return true;
    }

    /**
     * Generate a unique filename for a fork database based on the current timestamp and process id. */
    #newForkFilename() {
        const now = new Date();
        const padN = (value, size=2) => value.toString().padStart(size, '0');
        return `fork-${now.getFullYear()}.${padN(now.getMonth() + 1)}.${padN(now.getDate())}-` +
            `${padN(now.getHours())}.${padN(now.getMinutes())}.${padN(now.getSeconds())}` +
            `.${padN(now.getMilliseconds(), 3)}-${process.pid}.db`;
    }

    /**
     * Copy the live database to the fork path.
     * @param {SqliteDatabase} liveDatabase An open connection to the live database.
     * @param {string} liveDatabasePath
     * @param {string} forkDatabasePath */
    async #createForkDatabase(liveDatabase, liveDatabasePath, forkDatabasePath) {
        const liveStats = statSync(liveDatabasePath, { throwIfNoEntry : false });
        if (!liveStats || !liveStats.isFile()) {
            throw new ServerError(`Cannot start detached mode: live Plex database path is invalid (${liveDatabasePath})`, 400);
        }

        mkdirSync(this.#detachedRoot, { recursive : true });
        this.#ensureFreeSpace(liveDatabasePath, liveStats.size);

        Log.info(`Creating detached database copy at "${forkDatabasePath}"...`);
        const start = Date.now();
        await liveDatabase.backup(forkDatabasePath);
        Log.info(`Created detached database copy in ${((Date.now() - start) / 1000).toFixed(1)} seconds.`);
    }

    /**
     * Make sure there's enough room for the fork (plus some slack for the WAL and backup snapshot).
     * @param {string} liveDatabasePath
     * @param {number} liveSize */
    #ensureFreeSpace(liveDatabasePath, liveSize) {
        let available;
        try {
            const stats = statfsSync(this.#detachedRoot);
            available = stats.bavail * stats.bsize;
        } catch (err) {
            Log.verbose(err.message, 'Unable to determine free disk space, continuing anyway');
            return;
        }

        const walSize = statSync(`${liveDatabasePath}-wal`, { throwIfNoEntry : false })?.size ?? 0;
        const required = Math.ceil((liveSize + walSize) * 1.1);
        if (available < required) {
            const toMB = bytes => `${Math.ceil(bytes / (1024 * 1024))} MB`;
            throw new ServerError(
                `Not enough free disk space to start detached mode. Need about ${toMB(required)}, found ${toMB(available)}.`, 507);
        }
    }

    /**
     * Store a copy of every marker in the fork, as of the start of the session.
     * @param {string} forkDatabasePath
     * @param {number} markerTagId */
    #createBaseline(forkDatabasePath, markerTagId) {
        const forkDb = SqliteDatabase.OpenDatabase(forkDatabasePath, false /*allowCreate*/);
        try {
            forkDb.exec(`DROP TABLE IF EXISTS ${DetachedBaselineTable};`);
            forkDb.run(`
CREATE TABLE ${DetachedBaselineTable} AS
SELECT id, metadata_item_id, tag_id, \`index\`, text, time_offset, end_time_offset, thumb_url, created_at, extra_data
FROM taggings WHERE tag_id=?;`, [markerTagId]);
            forkDb.exec(`CREATE UNIQUE INDEX ${DetachedBaselineTable}_id ON ${DetachedBaselineTable} (id);`);
            forkDb.exec(`CREATE INDEX ${DetachedBaselineTable}_parent ON ${DetachedBaselineTable} (metadata_item_id);`);
        } finally {
            forkDb.close();
        }
    }

    /**
     * @returns {DetachedSessionState} */
    #readFromDisk() {
        if (!existsSync(this.#sessionFile)) {
            return DetachedSessionManager.#defaultState();
        }

        let raw;
        try {
            raw = JSON.parse(readFileSync(this.#sessionFile, { encoding : 'utf-8' }));
        } catch (err) {
            Log.warn(`Failed to parse detached session file: ${err?.message ?? err}`);
            return DetachedSessionManager.#defaultState();
        }

        return this.#normalize(raw);
    }

    /**
     * Coerce a parsed JSON object into a valid DetachedSessionState, recovering when state is detached
     * but its fork database is missing.
     * @param {any} raw
     * @returns {DetachedSessionState} */
    #normalize(raw) {
        if (!raw || typeof raw !== 'object') {
            return DetachedSessionManager.#defaultState();
        }

        const validPath = path => typeof path === 'string' && path ? path : null;
        const state = {
            ...DetachedSessionManager.#defaultState(),
            ...raw,
            version : +raw.version || 1,
            mode : raw.mode === 'detached' ? 'detached' : 'live',
            liveDatabasePath : validPath(raw.liveDatabasePath),
            forkDatabasePath : validPath(raw.forkDatabasePath),
            actionsSnapshotPath : validPath(raw.actionsSnapshotPath),
            actionCheckpoint : +raw.actionCheckpoint || 0,
            startedAt : +raw.startedAt || 0,
            recoveryCheckpointStart : +raw.recoveryCheckpointStart || 0,
            recoveryCheckpointEnd : +raw.recoveryCheckpointEnd || 0,
            staleForks : Array.isArray(raw.staleForks) ? raw.staleForks.filter(path => typeof path === 'string' && path) : [],
            recoveryPending : !!raw.recoveryPending,
        };

        // If we think we should be in detached mode but don't have the data required to recover, reset to live mode.
        if (state.mode === 'detached') {
            if (!state.liveDatabasePath || !state.forkDatabasePath) {
                return this.#recoverIncomplete(state, 'Detached session state is missing database paths, resetting to live mode.');
            }

            if (!existsSync(state.forkDatabasePath)) {
                return this.#recoverIncomplete(state, 'Detached session fork database was not found, resetting to live mode.');
            }
        }

        return state;
    }

    /**
     * Build a recovered live-mode state from an abandoned detached session. The upper bound of the
     * recovery window is filled in by finalizeRecovery() once the backup manager exists.
     * @param {DetachedSessionState} state
     * @param {string} reason
     * @returns {DetachedSessionState} */
    #recoverIncomplete(state, reason) {
        Log.warn(reason);
        const recoveryStart = Math.max(state.recoveryCheckpointStart, state.actionCheckpoint);
        return {
            ...DetachedSessionManager.#defaultState(),
            staleForks : [...state.staleForks, ...(state.forkDatabasePath ? [state.forkDatabasePath] : [])],
            recoveryCheckpointStart : recoveryStart,
            recoveryCheckpointEnd : recoveryStart,
            recoveryPending : true,
        };
    }

    /**
     * Atomically persist the given state to disk.
     * @param {DetachedSessionState} [state] */
    #writeToDisk(state=this.#state) {
        mkdirSync(this.#backupRoot, { recursive : true });
        const tempPath = `${this.#sessionFile}.tmp`;
        writeFileSync(tempPath, JSON.stringify(state, null, 2), { encoding : 'utf-8' });
        this.#replaceSessionFile(tempPath);
    }

    /**
     * Replace the session file with the given file, retrying for a short time if something else is using it. Intentionally
     * synchronous, since callers rely on nothing else being able to run between changing the state and saving it.
     * @param {string} tempPath
     * @throws {Error} If the file couldn't be replaced. The existing session file won't have been changed. */
    #replaceSessionFile(tempPath) {
        for (const delay of FileLockedRetryDelays) {
            try {
                renameSync(tempPath, this.#sessionFile);
                return;
            } catch (err) {
                if (!FileLockedErrors.has(err.code)) {
                    throw err;
                }

                Log.verbose(`Failed to save detached session file (${err.code}), trying again in ${delay}ms.`);
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
            }
        }

        // Last attempt. If it's still locked, let the caller deal with it.
        renameSync(tempPath, this.#sessionFile);
    }
}

export { DetachedSessionManager, Instance as DetachedSession };
