import { pbkdf2Sync, randomBytes } from 'crypto';

import { AuthDB } from './AuthDatabase.js';
import { ContextualLog } from '../../Shared/ConsoleLog.js';
import ServerError from '../ServerError.js';
import { UserTableName } from './AuthenticationConstants.js';

/** @typedef {!import('express').Request} ExpressRequest */
/** @typedef {!import('./AuthenticationConstants').DBUser} DBUser */

/**
 * @typedef {{
 *  username: string,
 *  salt: string,
 *  iterations: number,
 *  algorithm: string,
 *  hash: string,
 * }} PasswordInfo
 */

/* (Overkill?) auth parameters. */

const SALT_LEN = 64;
const SALT_ITERATIONS = 10_000;
const HASH_KEY_LEN = 128;
const HASH_ALG = 'sha512';

/** Condition that matches users that can't log in. Older versions could create them during initial setup. */
const unusableUser = `username=''`;

const Log = ContextualLog.Create('Auth');

/**
 * Return why the given username can't be used, or an empty string if it's valid.
 * Everything that sets a username should use this, so the rules stay the same everywhere.
 * @param {string} username */
export function usernameError(username) {
    if (!username) {
        return 'Username cannot be empty';
    }

    if (typeof username !== 'string') {
        return 'Username must be a string';
    }

    if (username.length > 256) {
        return 'Usernames are limited to 256 characters';
    }

    return /\s/.test(username) ? 'Username cannot contain whitespace' : '';
}

/** @readonly @type {UserAuthentication} */ // readonly in the sense that external classes should not be modifying it.
export let User;

/**
 * Class that handles simple single-user authentication.
 */
export class UserAuthentication {
    /** Create the singleton UserAuthentication object. */
    static Initialize() {
        if (User) {
            return User;
        }

        User = new UserAuthentication();
        User.#init();
        return User;
    }

    /** The (normalized) username required to log into a session. Currently only a single user is supported. */
    #username = '';

    /**
     * Verify authorization management. */
    #init() {
        if (!AuthDB || !AuthDB.db()) {
            throw new ServerError(`UserAuthentication initialized before authentication database. Cannot continue.`, 500);
        }

        const db = AuthDB.db();
        /** @type {DBUser[]} */
        let allUsers = db.all(`SELECT * FROM ${UserTableName};`);

        // A user with an empty username can't log in, and would make setup add a second user, so remove it.
        // Other invalid usernames (e.g. with whitespace) can still log in, so they're kept.
        const unusableCount = allUsers.filter(user => !user.username).length;
        if (unusableCount > 0) {
            Log.warn(`Removing ${unusableCount} user(s) with an empty username from auth.db, since they can't be used to log in.`);
            db.run(`DELETE FROM ${UserTableName} WHERE ${unusableUser};`);
            allUsers = allUsers.filter(user => user.username);
        }

        // We only expect one user (for now?). We can't tell which one the user expects to log in with
        // (password changes don't add a new row), so don't guess, since deleting the wrong one can't be undone.
        if (allUsers.length > 1) {
            throw new ServerError(`Found ${allUsers.length} users in auth.db, but only one is supported. ` +
                `Remove all but one row from its ${UserTableName} table, or delete auth.db to set up a new login.`, 500);
        }

        if (allUsers.length !== 1) {
            return; // No user has been created.
        }

        this.#username = allUsers[0].username;

    }

    /**
     * Verify that the given username and password matches what's in the authentication database.
     * @param {string} username
     * @param {string} password */
    login(username, password) {
        if (!this.passwordSet()) {
            throw new ServerError(`Cannot verify password when it has not been set up yet!`, 500);
        }

        if (username.toLowerCase() !== this.usernameNorm()) {
            return false;
        }

        return this.loginInternal(password);
    }

    /**
     * Verify that the given password matches our single user's password.
     * If there is ever a need for multiple users, this _must_ go away.
     * @param {string} password */
    loginInternal(password) {
        if (!password) {
            return false;
        }

        /** @type {DBUser} */
        const userInfo = AuthDB.db().get(`SELECT * FROM ${UserTableName} WHERE user_norm=?;`, this.usernameNorm());
        if (!userInfo) {
            return false;
        }

        const [salt, iterations, algorithm, hash] = userInfo.password.split('/');

        // Key length is half the hash length, since it takes two hex characters to represent a single key byte.
        return hash === pbkdf2Sync(password, salt, parseInt(iterations, 16), hash.length / 2, algorithm).toString('hex');
    }

    /**
     * Change the current password (or set one for the first time)
     * @param {string} username
     * @param {string} oldPassword
     * @param {string} newPassword
     * @param {string} [newUsername] The new username, if it should be changed along with an existing password.
     * @returns {boolean} False if the old password does not match.*/
    changePassword(username, oldPassword, newPassword, newUsername=this.username()) {
        if (this.passwordSet() && !this.login(username, oldPassword)) {
            return false;
        }

        const salt = randomBytes(SALT_LEN).toString('hex');
        const hash = pbkdf2Sync(newPassword, salt, SALT_ITERATIONS, HASH_KEY_LEN, HASH_ALG).toString('hex');
        const iterations = SALT_ITERATIONS.toString(16);
        const pass = `${salt}/${iterations}/${HASH_ALG}/${hash}`;

        if (this.passwordSet()) {
            // Update everything at once so that a failure can't leave us with mismatched credentials.
            AuthDB.db().run(
                `UPDATE ${UserTableName} SET username=?, user_norm=?, password=? WHERE user_norm=?`,
                [newUsername, newUsername.toLowerCase(), pass, this.usernameNorm()]
            );

            this.#username = newUsername;
        } else {
            // Initial setup. Replace any users that can't log in, and make sure there isn't one we don't know about,
            // so we never end up with multiple users, which prevents the server from starting.
            // Only set the username once the user exists, so a failure leaves us needing setup.
            const db = AuthDB.db();
            db.exec('BEGIN IMMEDIATE TRANSACTION;');
            try {
                db.run(`DELETE FROM ${UserTableName} WHERE ${unusableUser};`);
                if (db.get(`SELECT COUNT(*) AS count FROM ${UserTableName};`).count !== 0) {
                    throw new ServerError(`Cannot set up a new login, auth.db already has a user that wasn't loaded. ` +
                        `Restart Marker Editor to use it, or delete auth.db to set up a new login.`, 500);
                }

                db.run(
                    `INSERT INTO ${UserTableName} (username, user_norm, password) VALUES (?, ?, ?)`,
                    [username, username.toLowerCase(), pass]
                );
                db.exec('COMMIT TRANSACTION;');
            } catch (err) {
                db.rollbackIfActive();
                throw err;
            }

            this.#username = username;
        }

        return true;
    }

    /**
     * Change the current username. Existing sessions are not affected.
     * @param {string} newUsername The new username, which should already be validated. */
    changeUsername(newUsername) {
        if (!this.passwordSet()) {
            throw new ServerError(`Cannot change username when it has not been set up yet!`, 500);
        }

        // Update the database first, so the current name stays in effect if that fails.
        AuthDB.db().run(
            `UPDATE ${UserTableName} SET username=?, user_norm=? WHERE user_norm=?`,
            [newUsername, newUsername.toLowerCase(), this.usernameNorm()]
        );

        this.#username = newUsername;
    }

    /**
     * Remove the current user's password. This will result in the user being asked to (re-)set up a username/password. */
    removePassword() {
        // Just wipe out the table, since we should only have one user anyway.
        AuthDB.db().run(`DELETE FROM ${UserTableName};`);
        this.#username = '';
    }

    /**
     * Username for authentication */
    username() { return this.#username; }

    /**
     * Returns the normalized (lowercase) username. */
    usernameNorm() { return this.#username.toLowerCase(); }

    /**
     * Whether a password has been set. Should only be false if the user has not gone through first-time setup. */
    passwordSet() { return !!this.username(); }

    /**
     * Return whether the given request is from an authenticated session.
     * @param {ExpressRequest} request
     * @returns {boolean} */
    signedIn(request) {
        return !!request?.session?.authenticated;
    }
}
