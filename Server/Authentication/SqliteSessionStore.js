import { Store } from 'express-session';

import { AuthDB } from './AuthDatabase.js';
import { ContextualLog } from '../../Shared/ConsoleLog.js';
import ServerError from '../ServerError.js';
import { SessionSecretTableName } from './AuthenticationConstants.js';

/** @typedef {!import('express-session').Session} Session */
/** @typedef {!import('express-session').SessionData} SessionData */

/**
 * @typedef {Object} SessionStoreOptions
 * @property {number} expire The session timeout, in seconds.
 * @property {boolean?} clear Whether to clear expired sessions after a given interval
 * @property {number?} clearIntervalMs The interval to check for cleared sessions, in milliseconds.
 */

/** @typedef {(err?: any) => void} EmptyStoreCallback */
/** @typedef {(err: any, session?: import('express-session').SessionData | null) => void} StoreCallbackWithSession */

const Log = ContextualLog.Create('SessionStore');

const doNothing = () => {};


// By default, check for expired sessions every 10 minutes
const ExpireCheckDefaultInterval = 600_000;

/**
 * A simple sqlite-backed session store.
 *
 * This is loosely based on better-sqlite3-session-store, but was written before
 * moving to better-sqlite3, so is kept around for now.
 */
export default class Sqlite3Store extends Store {
    /** @type {SessionStoreOptions} */
    #options;

    /**
     * @param {SessionStoreOptions} options */
    static CreateInstance(options) {
        const store = new Sqlite3Store(options);
        return store;
    }

    /**
     * Retrieve a list of ~recent session secrets, used to validate sessions that were created
     * outside of the current process.
     * @returns {string[]} */
    static oldSecrets(https) {
        // Only grab secrets from the last 7 days (and opportunistically prune them). This will
        // invalidate older sessions if the server has restarted, but that's not the end of the world.
        const oneWeekAgo = Math.floor(new Date().getTime() / 1000) - (86_400 * 7);
        AuthDB.db().run(`DELETE FROM ${SessionSecretTableName} WHERE created_at < ?;`, [oneWeekAgo]);
        return AuthDB.db().all(`SELECT key FROM ${SessionSecretTableName} WHERE https=?;`, https ? 1 : 0).map(secret => secret.key);
    }

    /**
     * Sets this process's secret that will be used to validate new sessions.
     * @param {string} newSecret
     * @param {string} https Whether this secret is associated with an HTTPS connection. */
    static setNewSecret(newSecret, https) {
        AuthDB.db().run(`INSERT INTO ${SessionSecretTableName} (key, https) VALUES (?, ?)`, [newSecret, https ? 1 : 0]);
    }

    /**
     * @param {SessionStoreOptions} options */
    constructor(options) {
        super();

        if (!AuthDB || !AuthDB.db()) {
            throw new ServerError(`Cannot initialize session store without session db.`, 500);
        }

        this.#options = {
            expire : options.expire,
            clear : options.clear === undefined ? true : options.clear,
            clearIntervalMs : options.intervalMs || ExpireCheckDefaultInterval,
        };

        if (this.#options.clear) {
            const clearTimer = setInterval(this.#clearExpiredSessions.bind(this), this.#options.clearIntervalMs);
            clearTimer.unref?.(); // Don't keep the process alive just for this timer
        }
    }

    /**
     * @param {string} sessionId
     * @param {Session} session
     * @param {EmptyStoreCallback} callback */
    set(sessionId, session, callback=doNothing) {
        const maxAge = session.cookie?.maxAge || this.#expire();
        const expireTime = Math.floor(new Date(new Date().getTime() + maxAge).getTime() / 1000);
        try {
            this.#db().run(`INSERT OR REPLACE INTO sessions VALUES(?, ?, ?)`, [sessionId, JSON.stringify(session), expireTime]);
        } catch (ex) {
            callback(ex);
            return;
        }

        callback();
    }

    /**
     * Retrieve an existing session, switching it over to the current session timeout if that has changed.
     * @param {string} sessionId
     * @param {(err?: any, session?: SessionData| null) => null} callback */
    get(sessionId, callback=doNothing) {
        let session;
        try {
            session = this.#db().get(
                `SELECT session, expire FROM sessions WHERE session_id=? AND strftime('%s', 'now') < expire`, [sessionId]);
        } catch (ex) {
            callback(ex);
            return;
        }

        const data = session ? JSON.parse(session.session) : null;
        if (data) {
            // If the timeout was shortened, the stored expiration is too far in the future. Don't
            // let a session that's been idle for longer than the new timeout become active again.
            const shortenedBy = data.cookie.originalMaxAge - this.#expire();
            if (shortenedBy > 0 && session.expire * 1000 - shortenedBy <= Date.now()) {
                this.destroy(sessionId, err => callback(err, null));
                return;
            }

            // express-session uses this to renew the session and its cookie.
            data.cookie.originalMaxAge = this.#expire();
        }

        callback(null, data);
    }

    /**
     * Destroy the session with the given sessionId
     * @param {string} sessionId
     * @param {EmptyStoreCallback} callback */
    destroy(sessionId, callback=doNothing) {
        try {
            this.#db().run(`DELETE FROM sessions WHERE session_id=?`, [sessionId]);
        } catch (ex) {
            callback(ex);
            return;
        }

        callback();
    }

    /**
     * Retrieve all sessions, valid or otherwise.
     * @param {(err?: any, obj?: SessionData[] | { [sid: string]: SessionData} | null) => void} callback */
    all(callback=doNothing) {
        let sessions;
        try {
            sessions = this.#db().all(`SELECT * from sessions`);
        } catch (ex) {
            callback(ex);
            return;
        }

        callback(null, sessions);
    }

    /**
     * Retrieve the current number of sessions in the database, valid or otherwise.
     * @param {(err?: any, length?: number) => void} callback */
    length(callback=doNothing) {
        let result;
        try {
            result = this.#db().get(`SELECT COUNT(*) as count FROM sessions;`);
        } catch (ex) {
            callback(ex);
            return;
        }

        callback(null, result.count);
    }

    /**
     * Delete all sessions, valid or otherwise.
     * @param {EmptyStoreCallback} callback */
    clear(callback=doNothing) {
        try {
            this.#db().run(`DELETE FROM sessions;`);
        } catch (ex) {
            callback(ex);
            return;
        }

        callback();
    }

    /**
     * Update the expiration time of the given session, along with the timeout it's based on.
     * @param {string} sessionId
     * @param {SessionData} session
     * @param {EmptyStoreCallback} callback */
    touch(sessionId, session, callback=doNothing) {
        const expireTime = new Date(session?.cookie?.expires || (new Date().getTime() + this.#expire())).getTime();
        try {
            this.#db().run(
                `UPDATE sessions SET expire=?, session=json_set(session, '$.cookie.originalMaxAge', ?)
                WHERE session_id=? AND strftime('%s', 'now') < expire;`,
                [Math.floor(expireTime / 1000), session?.cookie?.originalMaxAge ?? this.#expire(), sessionId]
            );
        } catch (ex) {
            callback(ex);
            return;
        }

        callback();
    }

    /**
     * Delete all sessions in the database that have expired. */
    #clearExpiredSessions() {
        if (!this.#db()) {
            return;
        }

        try {
            this.#db().run(`DELETE FROM sessions WHERE strftime('%s', 'now') > expire`);
        } catch (ex) {
            Log.warn(`Failed to clear expired sessions: ${ex.message}`);
        }
    }

    /** The current session timeout, in milliseconds. */
    #expire() { return this.#options.expire * 1000; }

    #db() { return AuthDB?.db(); }
}
