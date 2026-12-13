import { Config } from '../Config/MarkerEditorConfig.js';
import { PostCommands } from '../../Shared/PostCommands.js';
import { registerCommand } from './PostCommand.js';
import ServerError from '../ServerError.js';
import { ServerSettings } from '../../Shared/ServerConfig.js';
import { User } from '../Authentication/Authentication.js';

/** @typedef {!import('express').Request} ExpressRequest */
/** @typedef {!import('express').Response} ExpressResponse */

/**
 * Replace the request's session with a new one (and a new session id) before signing it in, so that
 * a session id that existed before signing in can't be used to access the authenticated session.
 * @param {ExpressRequest} request */
function regenerateSession(request) {
    return new Promise((resolve, reject) => {
        request.session.regenerate(err => {
            if (err) {
                reject(new ServerError(`Failed to create a new session: ${err.message}`, 500));
                return;
            }

            resolve();
        });
    });
}

/**
 * Attempts to log into marker editor.
 * @param {string} username
 * @param {string} password
 * @param {ExpressRequest} request */
async function login(username, password, request) {
    if (!Config.useAuth() || !User.passwordSet()) {
        throw new ServerError('Unexpected call to /login - authentication is disabled or not set up.', 400);
    }

    if (!User.login(username, password)) {
        throw new ServerError('Incorrect username or password', 401);
    }

    // regenerate replaces request.session, so only set data on the new session.
    await regenerateSession(request);
    request.session.authenticated = true; // eslint-disable-line require-atomic-updates
}

/**
 * Log out of the current session.
 * @param {ExpressRequest} request
 * @param {ExpressResponse} response */
function logout(request, response) {
    if (!Config.useAuth() || !User.passwordSet() || !request.session.authenticated) {
        throw new ServerError('Unexpected call to /logout - user is not signed in.', 400);
    }

    return new Promise((resolve, reject) => {
        request.session.destroy(err => {
            response.clearCookie('markereditor.sid');
            if (err) {
                reject(new ServerError(`Failed to logout: ${err.message}`, 500));
                return;
            }

            resolve();
        });
    });
}

/**
 * Change the current single-user password.
 * @param {string} username
 * @param {string} oldPassword
 * @param {string} newPassword
 * @param {ExpressRequest} request */
async function changePassword(username, oldPassword, newPassword, request) {
    // This can also enable auth if no password is set and oldPassword is blank.
    if (!Config.useAuth() && oldPassword !== '') {
        throw new ServerError('Unexpected call to /change_password, authentication is not enabled.', 400);
    }

    const firstSet = !request.session?.authenticated && !User.passwordSet();
    if (!request.session?.authenticated && User.passwordSet()) {
        throw new ServerError('Cannot change password when not logged in.', 403);
    }

    if (!newPassword) {
        throw new ServerError('New password cannot be empty.', 400);
    }

    if (oldPassword === newPassword) {
        throw new ServerError('New password cannot match old password.', 400);
    }

    // Initial setup creates the user, so it has to follow the same rules as changing the username.
    if (!User.passwordSet()) {
        const usernameSetting = Config.validateField(ServerSettings.Username, { value : username, isValid : true });
        if (!usernameSetting.valid()) {
            throw new ServerError(`Invalid username: ${usernameSetting.message()}`, 400);
        }
    }

    // Setting the first password signs in the current session, so give it a new id. Do this before creating
    // the user, so that a failure here doesn't leave a password set without a signed in session.
    // There's no session if auth is currently disabled.
    const signIn = firstSet && request.session;
    if (signIn) {
        await regenerateSession(request);
    }

    // If another request completed initial setup while we were waiting above, this checks
    // the (empty) old password against the new user's password, and fails.
    if (!(User.changePassword(username, oldPassword, newPassword))) {
        throw new ServerError('Old password does not match.', 403);
    }

    if (signIn) {
        request.session.authenticated = true; // eslint-disable-line require-atomic-updates
    }
}

/**
 * Check whether user authentication is enabled, but a password is not set.
 * @returns {{ value: boolean }} */
function needsPassword() {
    return {
        value : Config.useAuth() && !User.passwordSet()
    };
}

/** Register authentication related commands. */
export function registerAuthCommands() {
    registerCommand(PostCommands.Login, q => login(q.fs('username'), q.fs('password'), q.r()));
    registerCommand(PostCommands.Logout, q => logout(q.r(), q.response()));
    registerCommand(PostCommands.ChangePassword, q => changePassword(q.fs('username'), q.fs('oldPass'), q.fs('newPass'), q.r()));
    registerCommand(PostCommands.NeedsPassword, _q => needsPassword());
}
