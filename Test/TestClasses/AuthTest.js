import fs, { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { PassThrough, Writable } from 'stream';
import { join } from 'path';
import { syncBuiltinESMExports } from 'module';
import { tmpdir } from 'os';

import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { GetServerState, ServerState } from '../../Server/ServerState.js';
import { getTestHarnessToken, TestHarnessHeader } from '../../Server/CLIHandler.js';
import { ServerEventHandler, ServerEvents, waitForServerEvent } from '../../Server/ServerEvents.js';
import { SessionTableName, UserTableName } from '../../Server/Authentication/AuthenticationConstants.js';
import { AuthDB } from '../../Server/Authentication/AuthDatabase.js';
import FirstRunConfig from '../../Server/Config/FirstRunConfig.js';
import { MarkerEditorConfig } from '../../Server/Config/MarkerEditorConfig.js';
import Sqlite3Store from '../../Server/Authentication/SqliteSessionStore.js';
import { User } from '../../Server/Authentication/Authentication.js';

import { getPostCommand } from '../../Server/Commands/PostCommand.js';
import ServerError from '../../Server/ServerError.js';

import { ConsoleLog } from '../../Shared/ConsoleLog.js';
import { PostCommands } from '../../Shared/PostCommands.js';
import { ServerConfigState } from '../../Shared/ServerConfig.js';

/**
 * Integration tests for authentication and session handling.
 */
class AuthTest extends TestBase {
    static #username = 'AuthUser';
    static #initialPassword = 'Password123!';
    static #nextPassword = 'Password456!';
    static #nextUsername = 'NewAuthUser';
    static #defaultTimeout = 3600;

    /** @type {string} Everything logged to the console during the last CLI setup. */
    #cliOutput = '';

    constructor() {
        super();
        this.testMethods = [
            this.needsPasswordBeforeSetup,
            this.firstPasswordSetAuthenticatesSession,
            this.unauthenticatedCommandFails,
            this.unauthenticatedGetRequestsFail,
            this.lifecycleCommandsRequireHarnessToken,
            this.loginLogoutCycle,
            this.logoutSessionDestroyFailureRejects,
            this.loginRegeneratesSession,
            this.initialPasswordSetRegeneratesSession,
            this.sessionRegenerateFailureRejects,
            this.changePasswordRequiresAuthentication,
            this.changePasswordValidation,
            this.changePasswordRejectsWrongCredentials,
            this.changePasswordRotatesCredentials,
            this.failedInitialPasswordSetupCanBeRetried,
            this.initialSetupRejectsInvalidUsernames,
            this.startupRemovesEmptyUsername,
            this.startupRemovesEmptyUsernameAlongsideUser,
            this.startupWithMultipleUsersFails,
            this.initialSetupReplacesEmptyUsername,
            this.initialSetupWithUnknownUserAddsNoRow,
            this.loginWithMissingUserRowRejected,
            this.changeUsernameUpdatesCredentials,
            this.changeUsernameCasing,
            this.changeUsernameRejectsInvalidNames,
            this.changeUsernameFailureKeepsOldName,
            this.changeUsernameWithRestart,
            this.changeUsernameWhileTogglingAuth,
            this.changeUsernameFailedSaveKeepsOldName,
            this.disablingAuthRequiresPassword,
            this.cliSetupCreatesUser,
            this.cliSetupRejectsInvalidUsernames,
            this.cliSetupSavesSessionTimeoutAsNumber,
            this.cliSetupChangesPassword,
            this.cliSetupChangesUsername,
            this.cliSetupChangesUsernameAndPassword,
            this.cliSetupUnchangedCredentials,
            this.cliSetupWrongPasswordChangesNothing,
            this.cliSetupAbandonedChangesNothing,
            this.cliSetupAbandonedInitialDisablesAuth,
            this.cliSetupDeclineAuthKeepsLogin,
            this.cliSetupFailedUpdateChangesNothing,
            this.tamperedSessionCookieRejected,
            this.emptyCredentialsRejected,
            this.veryLongPasswordHandledSafely,
            this.loginUsernameIsCaseInsensitive,
            this.loginWithMismatchedUsernameRejected,
            this.unauthenticatedRequestsDontAutoResume,
            this.loginAllowedWhileServerSuspended,
            this.coreCommandsBlockedWhileSuspendedEvenWhenAuthenticated,
            this.loginAllowedWithInvalidConfig,
            this.loginRateLimitedWithInvalidConfig,
            this.multipleConcurrentSessionsAreValidTest,
            this.expiredOrInvalidSessionDoesNotAffectOtherSessionsTest,
            this.activeSessionIsExtendedTest,
            this.inactiveSessionIsNotRevivedTest,
            this.timeoutChangeAppliesToExistingSessionsTest,
            this.sessionStoreErrorsCallBackOnce,
        ];
    }

    className() { return 'AuthTest'; }

    setupConfig() { this.#writeConfig(AuthTest.#defaultTimeout); }

    /**
     * When auth is enabled without a password, the server should require initial setup. */
    async needsPasswordBeforeSetup() {
        const result = await this.send(PostCommands.NeedsPassword);
        TestHelpers.verify(result?.value === true,
            `Expected check_password to report setup needed, found ${JSON.stringify(result)}.`);

        const response = await this.sendBody(PostCommands.Login, {
            username : AuthTest.#username,
            password : AuthTest.#initialPassword,
        }, true /*raw*/);
        await TestHelpers.verifyError(response, 400, 'login before initial password setup');
    }

    /**
     * Setting the first password should also authenticate the current session. */
    async firstPasswordSetAuthenticatesSession() {
        await this.#setInitialPassword();

        const needsPassword = await this.send(PostCommands.NeedsPassword);
        TestHelpers.verify(needsPassword?.value === false,
            `Expected check_password to return false after setup, found ${JSON.stringify(needsPassword)}.`);

        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout after initial password setup');
    }

    /**
     * Endpoints outside the auth whitelist should reject unauthenticated requests. */
    async unauthenticatedCommandFails() {
        await this.#setInitialPassword();
        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout before unauthorized access check');

        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.send(PostCommands.GetLibraries, {}, true /*raw*/);
        await TestHelpers.verifyError(response, 401, 'authenticated command without login');
    }

    /**
     * Exports and thumbnails require authentication, even if the URL looks like a static file. */
    async unauthenticatedGetRequestsFail() {
        // Use an invalid section so that we never create a real export file, even if the request gets through.
        const endpoints = ['export/99999', 'export/99999.js', 'export/99999.html', 't/100/45', 't/100/45.svg', 't/-1/45.svg'];

        await this.#setInitialPassword();
        let response = await this.get('export/99999.js');
        TestHelpers.verify(response.status === 400,
            `Expected export of an invalid section to return 400 when signed in, found ${response.status}.`);

        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout before unauthorized GET check');
        for (const endpoint of endpoints) {
            response = await this.get(endpoint);
            TestHelpers.verify(response.status === 401,
                `Expected unauthenticated request for "${endpoint}" to return 401, found ${response.status}.`);
        }

        // Static files needed by the login page should still be available.
        for (const endpoint of ['login.html', 'Client/Script/login.js', 'SVG/favicon.svg', 'i/loading.svg']) {
            response = await this.get(endpoint);
            TestHelpers.verify(response.status === 200,
                `Expected unauthenticated request for "${endpoint}" to return 200, found ${response.status}.`);
        }
    }

    /**
     * Server lifecycle commands are only allowed without authentication when the request carries the
     * in-process test harness token, not just because the server was launched with --test. */
    async lifecycleCommandsRequireHarnessToken() {
        await this.#setInitialPassword();
        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout before lifecycle auth check');

        for (const [description, token] of [['no harness token', undefined], ['bad harness token', 'a'.repeat(64)]]) {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const headers = { accept : 'application/json' };
            if (token) {
                headers[TestHarnessHeader] = token;
            }

            const response = await fetch(`http://localhost:3233/${PostCommands.ServerSuspend}`, { method : 'POST', headers : headers });
            await TestHelpers.verifyError(response, 401, `unauthenticated suspend with ${description}`);
        }
    }

    /**
     * Verify a normal login/logout flow, including incorrect credentials. */
    async loginLogoutCycle() {
        await this.#setInitialPassword();
        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout before login test');

        let response;
        {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            response = await this.sendBody(PostCommands.Login, {
                username : AuthTest.#username,
                password : 'WrongPassword!',
            }, true /*raw*/);
        }

        await TestHelpers.verifyError(response, 401, 'login with incorrect password');

        this.#verifySuccess(await this.sendBody(PostCommands.Login, {
            username : AuthTest.#username.toLowerCase(),
            password : AuthTest.#initialPassword,
        }), 'login with correct credentials');

        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout after successful login');

        {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            response = await this.send(PostCommands.Logout, {}, true /*raw*/);
        }

        await TestHelpers.verifyError(response, 401, 'logout while already signed out');
    }

    /**
     * If the session store fails to destroy the session, logout should reject with a 500 error
     * instead of throwing an uncaught exception and never settling. */
    async logoutSessionDestroyFailureRejects() {
        await this.#setInitialPassword();

        // Swap out the server's handler, which would exit the process.
        const uncaught = [];
        const listeners = process.listeners('uncaughtException');
        process.removeAllListeners('uncaughtException');
        process.on('uncaughtException', err => uncaught.push(err));

        let cookieCleared = false;
        const request = {
            session : {
                authenticated : true,
                // Session stores report errors asynchronously.
                destroy : callback => setImmediate(() => callback(new Error('Simulated session store failure'))),
            },
        };

        const response = { clearCookie : () => { cookieCleared = true; } };
        let result;
        try {
            const logout = getPostCommand(PostCommands.Logout).handler()({ r : () => request, response : () => response });
            const timeout = new Promise(resolve => { setTimeout(() => resolve('timed out'), 1000); });
            result = await Promise.race([logout.then(() => 'resolved', err => err), timeout]);
        } finally {
            process.removeAllListeners('uncaughtException');
            listeners.forEach(listener => process.on('uncaughtException', listener));
        }

        TestHelpers.verify(uncaught.length === 0,
            `Expected no uncaught exceptions during logout, found: ${uncaught.map(err => err.message).join(', ')}`);
        TestHelpers.verify(result instanceof ServerError && result.code === 500,
            `Expected logout to reject with a 500 ServerError, found ${result?.code ?? ''} ${result?.message ?? result}.`);
        TestHelpers.verify(cookieCleared, 'Expected logout to clear the session cookie even when destroying the session fails.');

        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout after simulated failure');
    }

    /**
     * Logging in should switch to a new session id, so that a session id that was known before signing in
     * (e.g. one planted by someone else) can't be used to access the signed in session. */
    async loginRegeneratesSession() {
        await this.#setInitialPassword();
        const oldCookie = await this.#unauthenticatedSessionCookie();

        const response = await this.#postWithCookie(PostCommands.Login, {
            username : AuthTest.#username,
            password : AuthTest.#initialPassword,
        }, oldCookie);

        await this.#verifySessionRegenerated(response, oldCookie, 'login');
    }

    /**
     * Initial password setup authenticates the current session, so it should also switch to a new session id. */
    async initialPasswordSetRegeneratesSession() {
        await this.#setInitialPassword();
        const oldCookie = await this.#unauthenticatedSessionCookie();
        User.removePassword();

        const response = await this.#postWithCookie(PostCommands.ChangePassword, {
            username : AuthTest.#username,
            oldPass : '',
            newPass : AuthTest.#initialPassword,
        }, oldCookie);

        await this.#verifySessionRegenerated(response, oldCookie, 'initial password setup');
    }

    /**
     * If the session can't be regenerated, login and initial setup should fail without authenticating the
     * session, and initial setup should not create the user. */
    async sessionRegenerateFailureRejects() {
        const failingRequest = () => {
            const request = {};
            request.session = {
                // Like express-session, a new (unauthenticated) session replaces the old one even if destroying the old one fails.
                regenerate : callback => setImmediate(() => {
                    request.session = {};
                    callback(new Error('Simulated session store failure'));
                }),
            };

            return request;
        };

        const runCommand = async (endpoint, fields, request) => {
            const query = { fs : key => fields[key], r : () => request };
            const command = Promise.resolve().then(() => getPostCommand(endpoint).handler()(query));
            const timeout = new Promise(resolve => { setTimeout(() => resolve('timed out'), 1000); });
            const result = await Promise.race([command.then(() => 'resolved', err => err), timeout]);
            TestHelpers.verify(result instanceof ServerError && result.code === 500,
                `Expected ${endpoint} to reject with a 500 ServerError, found ${result?.code ?? ''} ${result?.message ?? result}.`);
            TestHelpers.verify(!request.session?.authenticated, `Expected ${endpoint} not to authenticate the session.`);
        };

        await runCommand(PostCommands.ChangePassword,
            { username : AuthTest.#username, oldPass : '', newPass : AuthTest.#initialPassword }, failingRequest());
        TestHelpers.verify(!User.passwordSet(), `Expected no user after a failed initial setup, found '${User.username()}'.`);

        await this.#setInitialPassword();
        await runCommand(PostCommands.Login, { username : AuthTest.#username, password : AuthTest.#initialPassword }, failingRequest());
    }

    /**
     * Changing the password after setup should require an authenticated session. */
    async changePasswordRequiresAuthentication() {
        await this.#setInitialPassword();
        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout before password change auth check');

        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.sendBody(PostCommands.ChangePassword, {
            username : AuthTest.#username,
            oldPass : AuthTest.#initialPassword,
            newPass : AuthTest.#nextPassword,
        }, true /*raw*/);
        await TestHelpers.verifyError(response, 401, 'change password without authentication');
    }

    /**
     * Password changes should reject empty and unchanged new passwords. */
    async changePasswordValidation() {
        await this.#setInitialPassword();

        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        let response = await this.sendBody(PostCommands.ChangePassword, {
            username : AuthTest.#username,
            oldPass : AuthTest.#initialPassword,
            newPass : '',
        }, true /*raw*/);
        await TestHelpers.verifyError(response, 400, 'change password with empty new password');

        response = await this.sendBody(PostCommands.ChangePassword, {
            username : AuthTest.#username,
            oldPass : AuthTest.#initialPassword,
            newPass : AuthTest.#initialPassword,
        }, true /*raw*/);
        await TestHelpers.verifyError(response, 400, 'change password with unchanged password');
    }

    /**
     * Password changes should be rejected if the old password or the username doesn't match,
     * even when signed in, and the existing password should keep working. */
    async changePasswordRejectsWrongCredentials() {
        await this.#setInitialPassword();

        for (const [username, oldPass, scenario] of [
            [AuthTest.#username, 'WrongPassword!', 'wrong old password'],
            ['NotTheRealUser', AuthTest.#initialPassword, 'wrong username'],
        ]) {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const response = await this.sendBody(PostCommands.ChangePassword, {
                username : username,
                oldPass : oldPass,
                newPass : AuthTest.#nextPassword,
            }, true /*raw*/);
            await TestHelpers.verifyError(response, 403, `change password with ${scenario}`);
        }

        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout after rejected password changes');

        {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const response = await this.sendBody(PostCommands.Login, {
                username : AuthTest.#username,
                password : AuthTest.#nextPassword,
            }, true /*raw*/);
            await TestHelpers.verifyError(response, 401, 'login with password from rejected change');
        }

        await this.#verifyLogin(AuthTest.#username, 'login with original password after rejected changes');
    }

    /**
     * A successful password change should invalidate the old password and accept the new one. */
    async changePasswordRotatesCredentials() {
        await this.#setInitialPassword();

        this.#verifySuccess(await this.sendBody(PostCommands.ChangePassword, {
            username : AuthTest.#username,
            oldPass : AuthTest.#initialPassword,
            newPass : AuthTest.#nextPassword,
        }), 'change password while authenticated');

        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout after password change');

        {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const response = await this.sendBody(PostCommands.Login, {
                username : AuthTest.#username,
                password : AuthTest.#initialPassword,
            }, true /*raw*/);
            await TestHelpers.verifyError(response, 401, 'login with old password after change');
        }

        this.#verifySuccess(await this.sendBody(PostCommands.Login, {
            username : AuthTest.#username,
            password : AuthTest.#nextPassword,
        }), 'login with updated password');
    }

    /**
     * If the initial user can't be written to auth.db, the server should still require initial setup,
     * and a later attempt should succeed. */
    async failedInitialPasswordSetupCanBeRetried() {
        const db = AuthDB.db();
        const errorMessage = 'Blocked user insert';
        db.exec(`CREATE TEMP TRIGGER block_user_insert BEFORE INSERT ON ${UserTableName}
            BEGIN SELECT RAISE(ABORT, '${errorMessage}'); END;`);
        try {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const response = await this.sendBody(PostCommands.ChangePassword, {
                username : AuthTest.#username,
                oldPass : '',
                newPass : AuthTest.#initialPassword,
            }, true /*raw*/);
            await TestHelpers.verifyError(response, 500, 'initial password setup with a failed insert');
        } finally {
            db.exec(`DROP TRIGGER block_user_insert;`);
        }

        TestHelpers.verify(!User.passwordSet(), `Expected no user after a failed initial setup, found '${User.username()}'.`);
        const needsPassword = await this.send(PostCommands.NeedsPassword);
        TestHelpers.verify(needsPassword?.value === true,
            `Expected check_password to report setup needed after a failed setup, found ${JSON.stringify(needsPassword)}.`);

        await this.#setInitialPassword();
        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout after retried initial setup');
        await this.#verifyLogin(AuthTest.#username, 'login after retried initial setup');
    }

    /**
     * Initial setup should reject the same usernames that set_config does, without adding a user to auth.db.
     * Otherwise an empty username adds a row while setup is still required, and the next setup adds a second
     * row, which prevents the server from starting. */
    async initialSetupRejectsInvalidUsernames() {
        for (const badName of ['', ' ', '\t', 'New AuthUser', 'a'.repeat(257)]) {
            {
                using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
                const response = await this.sendBody(PostCommands.ChangePassword, {
                    username : badName,
                    oldPass : '',
                    newPass : AuthTest.#initialPassword,
                }, true /*raw*/);
                await TestHelpers.verifyError(response, 400, `initial password setup with username '${badName}'`);
            }

            const userCount = AuthDB.db().get(`SELECT COUNT(*) AS count FROM ${UserTableName};`).count;
            TestHelpers.verify(userCount === 0, `Expected no users after setup with username '${badName}', found ${userCount}.`);
            TestHelpers.verify(!User.passwordSet(), `Expected setup to still be required after setup with username '${badName}'.`);
        }

        const needsPassword = await this.send(PostCommands.NeedsPassword);
        TestHelpers.verify(needsPassword?.value === true,
            `Expected check_password to report setup needed after invalid setups, found ${JSON.stringify(needsPassword)}.`);

        await this.#setInitialPassword();
        const userCount = AuthDB.db().get(`SELECT COUNT(*) AS count FROM ${UserTableName};`).count;
        TestHelpers.verify(userCount === 1, `Expected a single user after valid setup, found ${userCount}.`);
        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout after setup following invalid usernames');
        await this.#verifyLogin(AuthTest.#username, 'login after setup following invalid usernames');
    }

    /**
     * Older versions could save a user with an empty username, which can't be used to log in, but still blocked
     * setup from working. Startup should remove it so setup can be completed. */
    async startupRemovesEmptyUsername() {
        this.#insertUser('');
        let freshUser;
        {
            using _expectWarn = new ExpectLog(ConsoleLog.Level.Warn);
            freshUser = await this.#reloadUser('emptyUsername');
        }

        TestHelpers.verify(!freshUser.passwordSet(), `Expected setup to be required, found user '${freshUser.username()}'.`);
        const users = AuthDB.db().all(`SELECT username FROM ${UserTableName};`);
        TestHelpers.verify(users.length === 0, `Expected the empty username to be removed, found ${JSON.stringify(users)}.`);
    }

    /**
     * A user with an empty username shouldn't prevent startup when there's also a real user, which should be kept. */
    async startupRemovesEmptyUsernameAlongsideUser() {
        await this.#setInitialPassword();
        this.#insertUser('');
        let freshUser;
        {
            using _expectWarn = new ExpectLog(ConsoleLog.Level.Warn);
            freshUser = await this.#reloadUser('emptyAndValidUsername');
        }

        this.#verifyUsername(AuthTest.#username);
        TestHelpers.verify(freshUser.username() === AuthTest.#username,
            `Expected the existing user to be loaded, found '${freshUser.username()}'.`);
        TestHelpers.verify(freshUser.login(AuthTest.#username, AuthTest.#initialPassword),
            'Expected the existing user to log in after removing the empty username.');
    }

    /**
     * There's no way to tell which of multiple real users should be kept, so startup should
     * fail without deleting either one. */
    async startupWithMultipleUsersFails() {
        await this.#setInitialPassword();
        this.#insertUser(AuthTest.#nextUsername);
        let message = '';
        try {
            await this.#reloadUser('multipleUsers');
        } catch (err) {
            message = err.message;
        }

        TestHelpers.verify(message.includes('auth.db'), `Expected startup to fail with multiple users, found '${message}'.`);
        const users = AuthDB.db().all(`SELECT username FROM ${UserTableName};`);
        TestHelpers.verify(users.length === 2, `Expected both users to be kept, found ${JSON.stringify(users)}.`);
    }

    /**
     * Initial setup should replace an existing unusable user instead of adding a second one,
     * which would prevent the server from starting. */
    async initialSetupReplacesEmptyUsername() {
        this.#insertUser('');
        TestHelpers.verify(!User.passwordSet(), 'Expected setup to be required with only an empty username.');
        await this.#setInitialPassword();
        this.#verifyUsername(AuthTest.#username);
        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout after replacing an empty username');
        await this.#verifyLogin(AuthTest.#username, 'login after replacing an empty username');
    }

    /**
     * If auth.db has a real user we don't know about, initial setup should fail instead of adding a second one. */
    async initialSetupWithUnknownUserAddsNoRow() {
        this.#insertUser(AuthTest.#nextUsername);
        {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const response = await this.sendBody(PostCommands.ChangePassword, {
                username : AuthTest.#username,
                oldPass : '',
                newPass : AuthTest.#initialPassword,
            }, true /*raw*/);
            await TestHelpers.verifyError(response, 500, 'initial password setup with an unknown existing user');
        }

        TestHelpers.verify(!User.passwordSet(), `Expected setup to still be required, found user '${User.username()}'.`);
        const users = AuthDB.db().all(`SELECT username FROM ${UserTableName};`);
        TestHelpers.verify(users.length === 1 && users[0].username === AuthTest.#nextUsername,
            `Expected only the existing user, found ${JSON.stringify(users)}.`);
    }

    /**
     * If the user's row disappears from auth.db, login attempts should be rejected instead of throwing. */
    async loginWithMissingUserRowRejected() {
        await this.#setInitialPassword();
        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout before removing user row');
        AuthDB.db().run(`DELETE FROM ${UserTableName};`);

        TestHelpers.verify(User.loginInternal(AuthTest.#initialPassword) === false,
            'Expected password check to fail without a user row.');
        await this.#verifyLoginRejected(AuthTest.#username, 'login without a user row');
    }

    /**
     * Changing the username through set_config should only let the new name log in, keep existing
     * sessions signed in, and be what's read from auth.db on the next launch. */
    async changeUsernameUpdatesCredentials() {
        await this.#setInitialPassword();
        const otherSession = await this.#sessionCookieFromLogin();

        await this.#changeUsername(AuthTest.#nextUsername);
        const config = await this.send(PostCommands.GetConfig);
        TestHelpers.verify(config.authUsername?.value === AuthTest.#nextUsername,
            `Expected get_config to return the new username, found ${JSON.stringify(config.authUsername)}.`);
        const rawConfig = readFileSync(TestBase.testConfig).toString();
        TestHelpers.verify(!rawConfig.includes('authUsername'),
            `Expected the username to only be saved in auth.db, but found it in the config file: ${rawConfig}`);

        const otherResponse = await this.#fetchWithCookie(PostCommands.GetLibraries, otherSession);
        TestHelpers.verify(otherResponse.status === 200,
            `Expected existing session to survive a username change, found ${otherResponse.status}.`);

        // A new copy of the module has its own User, which has to load its state from auth.db like a new process would.
        const freshModule = await import('../../Server/Authentication/Authentication.js?afterUsernameChange');
        const freshUser = freshModule.UserAuthentication.Initialize();
        TestHelpers.verify(freshUser.username() === AuthTest.#nextUsername,
            `Expected auth.db to contain the new username, found '${freshUser.username()}'.`);
        TestHelpers.verify(freshUser.login(AuthTest.#nextUsername, AuthTest.#initialPassword),
            `Expected the new username to log in after reloading auth.db.`);
        TestHelpers.verify(!freshUser.login(AuthTest.#username, AuthTest.#initialPassword),
            `Expected the old username to be rejected after reloading auth.db.`);

        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout after username change');
        await this.#verifyLoginRejected(AuthTest.#username, 'login with old username after change');
        await this.#verifyLogin(AuthTest.#nextUsername.toLowerCase(), 'login with new username');
    }

    /**
     * Changing only the casing of the username shouldn't conflict with the existing (case-insensitive) user. */
    async changeUsernameCasing() {
        await this.#setInitialPassword();
        const newName = AuthTest.#username.toUpperCase();
        await this.#changeUsername(newName);

        const config = await this.send(PostCommands.GetConfig);
        TestHelpers.verify(config.authUsername?.value === newName,
            `Expected username to be '${newName}', found ${JSON.stringify(config.authUsername)}.`);

        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout after username casing change');
        await this.#verifyLogin(AuthTest.#username, 'login after username casing change');
    }

    /**
     * Empty usernames and usernames with whitespace should not be saved. */
    async changeUsernameRejectsInvalidNames() {
        await this.#setInitialPassword();
        for (const badName of ['', ' ', '\t', 'New AuthUser', 'a'.repeat(257)]) {
            const result = await this.#trySetUsername(badName);
            TestHelpers.verify(result?.success === false && result.config?.state === ServerConfigState.Invalid,
                `Expected username '${badName}' to be rejected, found ${JSON.stringify(result)}.`);
        }

        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout after invalid username changes');
        await this.#verifyLogin(AuthTest.#username, 'login after invalid username changes');
    }

    /**
     * If auth.db can't be updated, the old username should remain in effect, and no other changes should be saved. */
    async changeUsernameFailureKeepsOldName() {
        await this.#setInitialPassword();

        const db = AuthDB.db();
        const errorMessage = 'Blocked username update';
        const rawConfig = readFileSync(TestBase.testConfig).toString();
        db.exec(`CREATE TEMP TRIGGER block_user_update BEFORE UPDATE ON ${UserTableName}
            BEGIN SELECT RAISE(ABORT, '${errorMessage}'); END;`);
        try {
            // Try both with and without another change that requires a restart.
            await this.#verifyFailedSave({}, errorMessage);
            await this.#verifyFailedSave({ authSessionTimeout : AuthTest.#defaultTimeout * 2 }, errorMessage);
        } finally {
            db.exec(`DROP TRIGGER block_user_update;`);
        }

        TestHelpers.verify(readFileSync(TestBase.testConfig).toString() === rawConfig,
            'Expected the config file to be unchanged after a failed username change.');

        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout after failed username change');
        await this.#verifyLoginRejected(AuthTest.#nextUsername, 'login with new username after failed change');
        await this.#verifyLogin(AuthTest.#username, 'login with old username after failed change');
    }

    /**
     * Changing the username along with something that requires a restart should apply both changes. */
    async changeUsernameWithRestart() {
        await this.#setInitialPassword();
        let oldName = AuthTest.#username;
        try {
            for (const [newName, setting, value, state] of [
                ['ReloadUser', 'extendedMarkerStats', false, ServerConfigState.ReloadNeeded],
                ['RestartUser', 'authSessionTimeout', 5400, ServerConfigState.FullReloadNeeded],
                ['RESTARTUSER', 'authSessionTimeout', 7200, ServerConfigState.FullReloadNeeded],
            ]) {
                const result = await this.#trySetUsername(newName, { [setting] : value });
                this.#verifySuccess(result, `username change to ${newName} with ${setting}`);
                TestHelpers.verify(result.config?.state === state, `Expected state ${state}, found ${result.config?.state}.`);
                await this.#waitForRunning();

                this.#verifyUsername(newName);
                if (newName.toLowerCase() !== oldName.toLowerCase()) {
                    await this.#verifyLoginRejected(oldName, `login with old username after changing ${setting}`);
                }

                await this.#verifyLogin(newName, `login with new username after changing ${setting}`);
                const config = await this.send(PostCommands.GetConfig);
                TestHelpers.verify(config.authUsername?.value === newName && config[setting]?.value === value,
                    `Expected username ${newName} and ${setting}=${value}, found ${JSON.stringify(config)}.`);
                oldName = newName;
            }
        } finally {
            await this.#restartWithTimeout(AuthTest.#defaultTimeout);
        }
    }

    /**
     * Username changes are ignored when disabling authentication, but not when enabling it. */
    async changeUsernameWhileTogglingAuth() {
        await this.#setInitialPassword();
        try {
            let result = await this.#trySetUsername(
                AuthTest.#nextUsername, { authEnabled : false, authPassword : AuthTest.#initialPassword });
            this.#verifySuccess(result, 'disabling authentication');
            await this.#waitForRunning();
            this.#verifyUsername(AuthTest.#username);

            result = await this.#trySetUsername(AuthTest.#nextUsername, { authEnabled : true });
            this.#verifySuccess(result, 'username change while enabling authentication');
            await this.#waitForRunning();
            this.#verifyUsername(AuthTest.#nextUsername);
            await this.#verifyLoginRejected(AuthTest.#username, 'login with old username after enabling authentication');
            await this.#verifyLogin(AuthTest.#nextUsername, 'login with new username after enabling authentication');
        } finally {
            await this.#restartWithTimeout(AuthTest.#defaultTimeout);
        }
    }

    /**
     * Being signed in isn't enough to disable authentication, the current password is also required. */
    async disablingAuthRequiresPassword() {
        await this.#setInitialPassword();
        const rawConfig = readFileSync(TestBase.testConfig).toString();
        const tryDisable = (authEnabled, authPassword) => this.#trySetUsername(
            AuthTest.#username, { authEnabled : authEnabled, authPassword : authPassword, autoOpen : true });

        try {
            // A null value means "use the default", which is also disabled.
            for (const authEnabled of [false, null]) {
                for (const password of [undefined, null, '', 'WrongPassword123!']) {
                    const result = await tryDisable(authEnabled, password);
                    await this.#waitForRunning();
                    TestHelpers.verify(result?.success === false && /password/i.test(result.message),
                        `Expected disabling auth (${authEnabled}) with password '${password}' to fail, found ${JSON.stringify(result)}.`);
                    TestHelpers.verify(readFileSync(TestBase.testConfig).toString() === rawConfig,
                        `Expected no settings to be saved after disabling auth (${authEnabled}) with password '${password}'.`);
                }
            }

            // A missing password setting is no different than an incorrect one.
            const config = await this.send(PostCommands.GetConfig);
            config.authEnabled.value = false;
            delete config.authPassword;
            let result = await this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(config) });
            TestHelpers.verify(result?.success === false, 'Expected disabling auth without a password to fail.');

            result = await tryDisable(false, AuthTest.#initialPassword);
            this.#verifySuccess(result, 'disabling authentication with the correct password');
            TestHelpers.verify(!JSON.stringify(result).includes(AuthTest.#initialPassword), 'Expected password to not be in the response.');
            await this.#waitForRunning();
            const saved = readFileSync(TestBase.testConfig).toString();
            TestHelpers.verify(JSON.parse(saved).authentication.enabled === false, 'Expected auth to be disabled in the config file.');
            TestHelpers.verify(!saved.includes(AuthTest.#initialPassword), 'Expected password to not be in the config file.');
        } finally {
            await this.#restartWithTimeout(AuthTest.#defaultTimeout);
        }
    }

    /**
     * If other settings can't be applied or saved, the old username should remain in effect. */
    async changeUsernameFailedSaveKeepsOldName() {
        await this.#setInitialPassword();
        const rawConfig = readFileSync(TestBase.testConfig).toString();

        // Fail to apply another setting.
        const listeners = ServerEventHandler.listeners(ServerEvents.ReloadThumbnailManager);
        ServerEventHandler.removeAllListeners(ServerEvents.ReloadThumbnailManager);
        ServerEventHandler.on(ServerEvents.ReloadThumbnailManager, () => { throw new Error('Blocked thumbnail reload'); });
        try {
            await this.#verifyFailedSave({ pathMappings : [{ from : 'test', to : TestBase.root }] }, 'Blocked thumbnail reload');
        } finally {
            ServerEventHandler.removeAllListeners(ServerEvents.ReloadThumbnailManager);
            listeners.forEach(listener => ServerEventHandler.on(ServerEvents.ReloadThumbnailManager, listener));
        }

        // Fail to save the config file, both with and without another change that requires a restart.
        const { writeFileSync } = fs;
        fs.writeFileSync = () => { throw Object.assign(new Error('ENOSPC: simulated write failure'), { code : 'ENOSPC' }); };

        syncBuiltinESMExports(); // Update what the config sees when it imports writeFileSync.
        try {
            await this.#verifyFailedSave({}, 'ENOSPC');
            await this.#verifyFailedSave({ authSessionTimeout : AuthTest.#defaultTimeout * 2 }, 'ENOSPC');
        } finally {
            fs.writeFileSync = writeFileSync; // eslint-disable-line require-atomic-updates
            syncBuiltinESMExports();
        }

        TestHelpers.verify(readFileSync(TestBase.testConfig).toString() === rawConfig,
            'Expected the config file to be unchanged after failing to save it.');

        // Once whatever caused the problem is fixed, trying again should work.
        await this.#changeUsername(AuthTest.#nextUsername);
        this.#verifyUser(AuthTest.#nextUsername, AuthTest.#initialPassword);
    }

    /**
     * CLI setup can create the initial username and password. */
    async cliSetupCreatesUser() {
        const config = await this.#runCliSetup({
            Username : [AuthTest.#username],
            Password : [AuthTest.#initialPassword],
            'Confirm password' : [AuthTest.#initialPassword],
        });

        TestHelpers.verify(config.authentication.enabled === true, 'Expected auth to be enabled after initial CLI setup.');
        this.#verifyUser(AuthTest.#username, AuthTest.#initialPassword);
    }

    /**
     * CLI setup should reject the same usernames that set_config does, explaining why and asking again. */
    async cliSetupRejectsInvalidUsernames() {
        const config = await this.#runCliSetup({
            Username : ['', ' ', 'New\tAuthUser', ` ${AuthTest.#username}`, 'a'.repeat(257), AuthTest.#username],
            Password : [AuthTest.#initialPassword],
            'Confirm password' : [AuthTest.#initialPassword],
        });

        TestHelpers.verify(config.authentication.enabled === true, 'Expected auth to be enabled after CLI setup.');
        this.#verifyUser(AuthTest.#username, AuthTest.#initialPassword);
        const messages = ['Username cannot be empty', 'Username cannot contain whitespace', 'Usernames are limited to 256 characters'];
        for (const message of messages) {
            TestHelpers.verify(this.#cliOutput.includes(message), `Expected CLI setup to print '${message}', found '${this.#cliOutput}'.`);
        }

        TestHelpers.verify(this.#cliOutput.match(/Username cannot contain whitespace/g).length === 3,
            `Expected all three usernames with whitespace to be rejected, found '${this.#cliOutput}'.`);
    }

    /**
     * A session timeout typed during CLI setup should be saved as a number, and invalid timeouts should be rejected. */
    async cliSetupSavesSessionTimeoutAsNumber() {
        const config = await this.#runCliSetup({
            'Session timeout' : ['abc', '299', '600'],
            Username : [AuthTest.#username],
            Password : [AuthTest.#initialPassword],
            'Confirm password' : [AuthTest.#initialPassword],
        });

        const timeout = config.authentication.sessionTimeout;
        TestHelpers.verify(timeout === 600, `Expected sessionTimeout to be saved as the number 600, found ${JSON.stringify(timeout)}.`);
        TestHelpers.verify(this.#cliOutput.match(/at least 300/g)?.length === 2,
            `Expected both invalid timeouts to be rejected, found '${this.#cliOutput}'.`);
    }

    /**
     * CLI setup can change the password of an existing user. */
    cliSetupChangesPassword() {
        return this.#cliCredentialChange(AuthTest.#username, AuthTest.#nextPassword);
    }

    /**
     * CLI setup can change the username of an existing user. */
    cliSetupChangesUsername() {
        return this.#cliCredentialChange(AuthTest.#nextUsername, AuthTest.#initialPassword);
    }

    /**
     * CLI setup can change the username and password of an existing user at the same time. */
    cliSetupChangesUsernameAndPassword() {
        return this.#cliCredentialChange(AuthTest.#nextUsername, AuthTest.#nextPassword);
    }

    /**
     * Entering the existing credentials during CLI setup is allowed. */
    cliSetupUnchangedCredentials() {
        return this.#cliCredentialChange(AuthTest.#username, AuthTest.#initialPassword);
    }

    /**
     * CLI setup shouldn't ask for new credentials if the current password is wrong, and aborting
     * at that point should keep the existing login. */
    async cliSetupWrongPasswordChangesNothing() {
        await this.#setInitialPassword();

        // No answers for the new username/password, so this will fail if we're asked for them.
        const config = await this.#runCliSetup({ 'Current password' : ['', AuthTest.#nextPassword, '-1'] });
        this.#verifyCliLoginKept(config, '-1 to keep the existing login');
    }

    /**
     * Giving up on a new password during CLI setup should keep the existing login. */
    async cliSetupAbandonedChangesNothing() {
        await this.#setInitialPassword();
        const config = await this.#runCliSetup({
            'Current password' : [AuthTest.#initialPassword],
            Username : [AuthTest.#nextUsername],
            Password : [AuthTest.#nextPassword, AuthTest.#nextPassword, '-1'],
            'Confirm password' : ['a', 'b', 'c', 'd', 'e', 'f'],
        });

        this.#verifyCliLoginKept(config, '-1 to keep the existing login and continue setup');
    }

    /**
     * Giving up on a password during initial CLI setup should disable auth, since there's no login to keep. */
    async cliSetupAbandonedInitialDisablesAuth() {
        const config = await this.#runCliSetup({
            Username : [AuthTest.#username],
            Password : [AuthTest.#initialPassword, AuthTest.#initialPassword, '-1'],
            'Confirm password' : ['a', 'b', 'c', 'd', 'e', 'f'],
        });

        TestHelpers.verify(config.authentication.enabled === false, 'Expected auth to be disabled after abandoning initial CLI setup.');
        TestHelpers.verify(this.#cliOutput.includes('-1 to disable auth and continue setup'),
            `Expected a hint that -1 disables auth, found '${this.#cliOutput}'.`);
        TestHelpers.verify(!User.passwordSet(), 'Expected no login after abandoning initial CLI setup.');
    }

    /**
     * Authentication can be disabled during CLI setup without knowing the existing password. */
    async cliSetupDeclineAuthKeepsLogin() {
        await this.#setInitialPassword();

        // No answers, so this will fail if we're asked for any credentials.
        const config = await this.#runCliSetup({}, false /*requireAuth*/);
        TestHelpers.verify(config.authentication.enabled === false, 'Expected auth to be disabled after declining it in CLI setup.');
        this.#verifyUser(AuthTest.#username, AuthTest.#initialPassword);
    }

    /**
     * If new credentials can't be saved, the old username and password should both still be in effect,
     * and we shouldn't write a config file that disables authentication. */
    async cliSetupFailedUpdateChangesNothing() {
        await this.#setInitialPassword();

        const db = AuthDB.db();
        const errorMessage = 'Blocked user update';
        for (const column of ['username', 'password']) {
            db.exec(`CREATE TEMP TRIGGER block_user_update BEFORE UPDATE OF ${column} ON ${UserTableName}
                BEGIN SELECT RAISE(ABORT, '${errorMessage}'); END;`);
            let message = '';
            try {
                await this.#runCliSetup(AuthTest.#cliAnswers(AuthTest.#nextUsername, AuthTest.#nextPassword));
            } catch (err) {
                message = err.message;
            } finally {
                db.exec(`DROP TRIGGER block_user_update;`);
            }

            TestHelpers.verify(message.includes(errorMessage),
                `Expected CLI setup to fail when ${column} can't be updated, found '${message}'.`);
            this.#verifyUser(AuthTest.#username, AuthTest.#initialPassword);
        }
    }

    /**
     * A tampered session cookie should be rejected. The server uses a signed session id, so
     * any modification invalidates the signature. */
    async tamperedSessionCookieRejected() {
        await this.#setInitialPassword();

        // We're authenticated post-setInitialPassword; a query should succeed with the real cookie.
        const ok = await this.send(PostCommands.GetLibraries);
        TestHelpers.verify(ok instanceof Array,
            `Precondition failed: get_sections with valid session should return an array.`);

        // Use real sessions, so a request can only be rejected because of the signature, not because the
        // session doesn't exist. Make sure both sessions are valid before tampering with them.
        const cookie = await this.#sessionCookieFromLogin();
        const otherCookie = await this.#sessionCookieFromLogin();
        for (const [c, description] of [[cookie, 'first'], [otherCookie, 'second']]) {
            const response = await this.#fetchWithCookie(PostCommands.GetLibraries, c);
            TestHelpers.verify(response.status === 200,
                `Precondition failed: expected ${description} session to be valid, found ${response.status}.`);
        }

        const [, id, signature] = /=s:(?<id>[^.]+)\.(?<sig>.+)$/.exec(decodeURIComponent(cookie));
        const [, otherId, otherSignature] = /=s:(?<id>[^.]+)\.(?<sig>.+)$/.exec(decodeURIComponent(otherCookie));
        const signed = (sessionId, sig) => `markereditor.sid=${encodeURIComponent(`s:${sessionId}.${sig}`)}`;

        // Valid session id with an altered signature.
        const alteredSignature = (signature[0] === 'A' ? 'B' : 'A') + signature.substring(1);
        await this.#verifySessionRejected(signed(id, alteredSignature), 'request with tampered session signature');

        // Valid session ids, but with each other's (valid) signature.
        await this.#verifySessionRejected(signed(id, otherSignature), 'request with another session\'s signature');
        await this.#verifySessionRejected(signed(otherId, signature), 'request with session id swapped');

        // Tampering shouldn't affect the real sessions.
        const response = await this.#fetchWithCookie(PostCommands.GetLibraries, cookie);
        TestHelpers.verify(response.status === 200, `Expected untampered session to still be valid, found ${response.status}.`);
    }

    /**
     * Empty username and empty password should both fail login with 401 (not crash, not 500). */
    async emptyCredentialsRejected() {
        await this.#setInitialPassword();
        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout before empty-credentials test');

        let response;
        {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            response = await this.sendBody(PostCommands.Login, {
                username : '',
                password : AuthTest.#initialPassword,
            }, true /*raw*/);
        }

        await TestHelpers.verifyError(response, 401, 'login with empty username');

        {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            response = await this.sendBody(PostCommands.Login, {
                username : AuthTest.#username,
                password : '',
            }, true /*raw*/);
        }

        await TestHelpers.verifyError(response, 401, 'login with empty password');
    }

    /**
     * A very long password should fail safely without crashing the server. */
    async veryLongPasswordHandledSafely() {
        await this.#setInitialPassword();
        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout before long-password test');

        // 10K-character password - vastly exceeds anything reasonable.
        const massivePassword = 'a'.repeat(10000);

        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.sendBody(PostCommands.Login, {
            username : AuthTest.#username,
            password : massivePassword,
        }, true /*raw*/);
        await TestHelpers.verifyError(response, 401, 'login with 10K-character password');

        // Server should still be responsive afterwards (no crash).
        this.#verifySuccess(await this.sendBody(PostCommands.Login, {
            username : AuthTest.#username,
            password : AuthTest.#initialPassword,
        }), 'login after long-password attempt');
    }

    /**
     * Usernames should be case-insensitive on login. */
    async loginUsernameIsCaseInsensitive() {
        await this.#setInitialPassword();
        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout before case-insensitive test');

        // Mixed casing - should still log in.
        this.#verifySuccess(await this.sendBody(PostCommands.Login, {
            username : AuthTest.#username.toUpperCase(),
            password : AuthTest.#initialPassword,
        }), 'login with uppercased username');
    }

    /**
     * Logging in with a username that doesn't match the configured user should be rejected. */
    async loginWithMismatchedUsernameRejected() {
        await this.#setInitialPassword();
        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout before mismatched-username test');

        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.sendBody(PostCommands.Login, {
            username : 'NotTheRealUser',
            password : AuthTest.#initialPassword,
        }, true /*raw*/);
        await TestHelpers.verifyError(response, 401, 'login with mismatched username');
    }

    /**
     * Requests that aren't allowed without signing in shouldn't reconnect an auto-suspended server
     * to the database, or keep it from auto-suspending again. */
    async unauthenticatedRequestsDontAutoResume() {
        await this.#setInitialPassword();
        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout before auto-suspend');
        await waitForServerEvent(ServerEvents.AutoSuspend);
        TestHelpers.verify(GetServerState() === ServerState.AutoSuspended,
            `Expected server state=${ServerState.AutoSuspended} after auto-suspend, found ${GetServerState()}.`);

        // Resetting the inactivity timer always checks whether auto-suspend is enabled.
        const autoSuspend = MarkerEditorConfig.prototype.autoSuspend;
        let timerResets = 0;
        MarkerEditorConfig.prototype.autoSuspend = function() {
            ++timerResets;
            return autoSuspend.call(this);
        };

        try {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            for (const endpoint of [PostCommands.GetLibraries, 'not_a_real_endpoint']) {
                const response = await this.send(endpoint, {}, true /*raw*/);
                await TestHelpers.verifyError(response, 401, `unauthenticated ${endpoint} while auto-suspended`);
            }

            // No harness header, since that allows server lifecycle commands without signing in.
            const response = await fetch(`http://localhost:3233/${PostCommands.ServerReload}`,
                { method : 'POST', headers : { accept : 'application/json' } });
            await TestHelpers.verifyError(response, 401, 'unauthenticated reload while auto-suspended');
        } finally {
            MarkerEditorConfig.prototype.autoSuspend = autoSuspend; // eslint-disable-line require-atomic-updates
        }

        TestHelpers.verify(GetServerState() === ServerState.AutoSuspended,
            `Expected unauthenticated requests to leave the server auto-suspended, found state=${GetServerState()}.`);
        TestHelpers.verify(timerResets === 0,
            `Expected unauthenticated requests to not reset the inactivity timer, found ${timerResets} resets.`);

        // Signing back in should still bring the server back.
        await this.#verifyLogin(AuthTest.#username, 'login while auto-suspended');
        TestHelpers.verify(Array.isArray(await this.send(PostCommands.GetLibraries)),
            'Expected get_sections to resume the server after signing in.');
        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected server state=${ServerState.Running} after auto-resume, found ${GetServerState()}.`);
    }

    /**
     * Login should work even when the server is suspended AND auth is enabled - both whitelists allow it. */
    async loginAllowedWhileServerSuspended() {
        await this.#setInitialPassword();
        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout before suspend');

        // Suspend the server. The suspend endpoint requires auth, but check_password and login don't.
        // Since we're logged out, we can't suspend ourselves - log back in first.
        this.#verifySuccess(await this.sendBody(PostCommands.Login, {
            username : AuthTest.#username,
            password : AuthTest.#initialPassword,
        }), 'login before suspending');
        await this.send(PostCommands.ServerSuspend);

        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout while suspended');

        // Verify login is still possible while suspended.
        this.#verifySuccess(await this.sendBody(PostCommands.Login, {
            username : AuthTest.#username,
            password : AuthTest.#initialPassword,
        }), 'login while server suspended');

        // Cleanup - resume the server.
        await this.send(PostCommands.ServerResume);
    }

    /**
     * Even an authenticated user can't run non-whitelisted commands while the server is suspended. */
    async coreCommandsBlockedWhileSuspendedEvenWhenAuthenticated() {
        await this.#setInitialPassword();

        // We're authenticated at this point. Suspend, then try a non-whitelisted command.
        await this.send(PostCommands.ServerSuspend);

        const response = await this.send(PostCommands.GetLibraries, {}, true /*raw*/);
        await TestHelpers.verifyError(response, 503, 'get_sections while authenticated but suspended');

        // Cleanup.
        await this.send(PostCommands.ServerResume);
    }

    /**
     * If the config is invalid, users still need to be able to sign in to fix it, but nothing else should be exposed. */
    async loginAllowedWithInvalidConfig() {
        await this.#setInitialPassword();
        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout before invalidating config');
        try {
            await this.#restartWithInvalidDatabase();

            const needsPassword = await this.send(PostCommands.NeedsPassword);
            TestHelpers.verify(needsPassword?.value === false,
                `Expected check_password to return false with an invalid config, found ${JSON.stringify(needsPassword)}.`);

            await this.#verifyBlocked(401, 'while signed out with an invalid config', [
                PostCommands.GetConfig,
                PostCommands.SetConfig,
                PostCommands.ValidateConfig,
                PostCommands.ChangePassword,
                PostCommands.Logout,
                PostCommands.GetLibraries,
            ]);

            await this.#verifyLoginRejected('WrongUser', 'login as the wrong user with an invalid config');
            await this.#verifyLogin(AuthTest.#username, 'login with an invalid config');
            await this.#verifyBlocked(503, 'while signed in with an invalid config', [
                PostCommands.ChangePassword,
                PostCommands.GetLibraries,
            ]);

            this.#verifySuccess(await this.send(PostCommands.Logout), 'logout with an invalid config');
            await this.#verifyBlocked(401, 'after signing out with an invalid config', [PostCommands.GetConfig]);

            // Make sure signing in actually lets us fix things.
            await this.#verifyLogin(AuthTest.#username, 'second login with an invalid config');
            const config = await this.send(PostCommands.GetConfig);
            TestHelpers.verify(config.state === ServerConfigState.Invalid,
                `Expected get_config state=${ServerConfigState.Invalid}, found ${config.state}.`);
            config.database.value = TestBase.testDbPath;
            this.#verifySuccess(
                await this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(config) }), 'fixing an invalid config');
            await this.#waitForRunning();
            TestHelpers.verify(Array.isArray(await this.send(PostCommands.GetLibraries)),
                'Expected the session to still be valid after fixing the config.');
        } finally {
            await this.#restoreDatabase();
        }
    }

    /**
     * Login attempts should still be rate limited when the config is invalid. */
    async loginRateLimitedWithInvalidConfig() {
        await this.#setInitialPassword();
        this.#verifySuccess(await this.send(PostCommands.Logout), 'logout before invalidating config');
        try {
            await this.#restartWithInvalidDatabase();

            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const statuses = [];
            for (let i = 0; i < 6; ++i) {
                const form = new FormData();
                form.append('username', AuthTest.#username);
                form.append('password', 'WrongPassword!');

                // No harness header, since that bypasses rate limiting.
                const response = await fetch(`http://localhost:3233/${PostCommands.Login}`, { method : 'POST', body : form });
                await response.arrayBuffer();
                statuses.push(response.status);
            }

            TestHelpers.verify(statuses.join() === '401,401,401,401,401,429',
                `Expected five rejected logins followed by a rate limited one, found ${statuses.join()}.`);
        } finally {
            await this.#restoreDatabase();
        }
    }

    /**
     * Two sessions for the same user (e.g. different browser tabs) should both be valid concurrently.
     * Verifies the session store doesn't invalidate prior sessions on new login. */
    async multipleConcurrentSessionsAreValidTest() {
        await this.#setInitialPassword();
        // We're already authenticated from setInitialPassword.

        // First session: make a regular request to confirm we're authenticated.
        const sessionACookie = await this.#sessionCookieFromLogin();
        TestHelpers.verify(!!sessionACookie, `Expected session A to have a cookie.`);

        // Second session: log in again as the same user with a fresh "client" (no cookie).
        const sessionBCookie = await this.#sessionCookieFromLogin();
        TestHelpers.verify(!!sessionBCookie, `Expected session B to have a cookie.`);
        TestHelpers.verify(sessionACookie !== sessionBCookie,
            `Expected the two sessions to have different cookies.`);

        // Both should be valid - hit get_sections with each.
        const aResponse = await this.#fetchWithCookie(PostCommands.GetLibraries, sessionACookie);
        TestHelpers.verify(aResponse.status === 200,
            `Expected session A to remain valid (200), found ${aResponse.status}.`);

        const bResponse = await this.#fetchWithCookie(PostCommands.GetLibraries, sessionBCookie);
        TestHelpers.verify(bResponse.status === 200,
            `Expected session B to remain valid (200), found ${bResponse.status}.`);
    }

    /**
     * Logging out one session should NOT invalidate other concurrent sessions. */
    async expiredOrInvalidSessionDoesNotAffectOtherSessionsTest() {
        await this.#setInitialPassword();

        const sessionA = await this.#sessionCookieFromLogin();
        const sessionB = await this.#sessionCookieFromLogin();

        // Log out session A explicitly.
        const logoutResp = await fetch(`http://localhost:3233/${PostCommands.Logout}`, {
            method : 'POST',
            headers : { ...AuthTest.#harnessHeaders(), accept : 'application/json', cookie : sessionA },
        });
        TestHelpers.verify(logoutResp.status === 200, `Expected logout of session A to succeed, found ${logoutResp.status}.`);

        // Session A should now be rejected.
        {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const aAfter = await this.#fetchWithCookie(PostCommands.GetLibraries, sessionA);
            await TestHelpers.verifyError(aAfter, 401, 'session A after logout');
        }

        // Session B should still work.
        const bAfter = await this.#fetchWithCookie(PostCommands.GetLibraries, sessionB);
        TestHelpers.verify(bAfter.status === 200,
            `Expected session B to remain valid after A logged out, found ${bAfter.status}.`);
    }

    /**
     * Requests that don't modify the session should still push back its expiration time, without affecting other sessions. */
    async activeSessionIsExtendedTest() {
        await this.#setInitialPassword();

        const sessionA = await this.#sessionCookieFromLogin();
        const sessionB = await this.#sessionCookieFromLogin();
        const now = Math.floor(Date.now() / 1000);
        const almostExpired = now + 60;
        this.#setSessionExpiration(sessionA, almostExpired);
        this.#setSessionExpiration(sessionB, almostExpired);

        const response = await this.#fetchWithCookie(PostCommands.GetLibraries, sessionA);
        await response.arrayBuffer(); // The session is updated before the response ends, but potentially after headers are sent.
        TestHelpers.verify(response.status === 200, `Expected session A to be valid (200), found ${response.status}.`);

        // Max age is one hour. Allow for some wiggle room to account for processing time.
        const remaining = this.#sessionExpiration(sessionA) - now;
        TestHelpers.verify(remaining >= 3600 && remaining < 3660,
            `Expected an active session to expire in 3600 seconds, found ${remaining}.`);

        const otherExpire = this.#sessionExpiration(sessionB);
        TestHelpers.verify(otherExpire === almostExpired,
            `Expected inactive session's expiration to stay at ${almostExpired}, found ${otherExpire}.`);
    }

    /**
     * Requests that use an expired or logged out session should not make the session valid again. */
    async inactiveSessionIsNotRevivedTest() {
        await this.#setInitialPassword();

        const expired = await this.#sessionCookieFromLogin();
        const loggedOut = await this.#sessionCookieFromLogin();
        const expireTime = Math.floor(Date.now() / 1000) - 60;
        this.#setSessionExpiration(expired, expireTime);
        const logoutResponse = await this.#fetchWithCookie(PostCommands.Logout, loggedOut);
        TestHelpers.verify(logoutResponse.status === 200, `Expected logout to succeed, found ${logoutResponse.status}.`);

        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        for (const [description, cookie, expected] of [['expired', expired, expireTime], ['logged out', loggedOut, undefined]]) {
            const response = await this.#fetchWithCookie(PostCommands.GetLibraries, cookie);
            await TestHelpers.verifyError(response, 401, `request with ${description} session`);
            const expire = this.#sessionExpiration(cookie);
            TestHelpers.verify(expire === expected,
                `Expected ${description} session's expiration to be ${expected}, found ${expire}.`);
        }
    }

    /**
     * Existing sessions should switch to a new session timeout (shorter or longer) the next time they're used,
     * unless they've already been idle for longer than the new timeout. */
    async timeoutChangeAppliesToExistingSessionsTest() {
        try {
            // Restart before logging in, since the current session secret was removed from the database
            // during test setup, which means sessions signed with it wouldn't survive a restart.
            await this.#restartWithTimeout(7200);
            await this.#setInitialPassword();
            const idle = await this.#sessionCookieFromLogin();
            const active = await this.#sessionCookieFromLogin();
            const now = Math.floor(Date.now() / 1000);
            this.#setSessionExpiration(idle, now + 7200 - 3700); // Last used 3700 seconds ago
            this.#setSessionExpiration(active, now + 7200 - 3500); // Last used 3500 seconds ago

            // Make multiple requests, to ensure the session is still considered active after switching to the new timeout.
            await this.#restartWithTimeout(3600);
            await this.#verifySessionTimeout(active, 3600);
            await this.#verifySessionTimeout(active, 3600);
            await this.#verifySessionRejected(idle, 'idle session after shortening timeout');

            // Once it's been rejected, going back to the old timeout shouldn't bring the idle session back.
            await this.#restartWithTimeout(7200);
            await this.#verifySessionTimeout(active, 7200);
            await this.#verifySessionTimeout(active, 7200);
            await this.#verifySessionRejected(idle, 'idle session after restoring timeout');
        } finally {
            await this.#restartWithTimeout(AuthTest.#defaultTimeout);
        }
    }

    /**
     * Database errors in the session store should be reported to express-session exactly once. */
    sessionStoreErrorsCallBackOnce() {
        const store = new Sqlite3Store({ expire : AuthTest.#defaultTimeout, clear : false });
        const cookie = { originalMaxAge : AuthTest.#defaultTimeout * 1000, expires : new Date(Date.now() + 60_000) };
        const session = { cookie : cookie, authenticated : true };
        const errorMessage = 'Session store failure';
        const fail = () => { throw new Error(errorMessage); };

        /** @type {{ [method: string]: (callback: Function) => void }} */
        const methods = {
            get : callback => store.get('sessionStoreErrorTest', callback),
            set : callback => store.set('sessionStoreErrorTest', session, callback),
            touch : callback => store.touch('sessionStoreErrorTest', session, callback),
            destroy : callback => store.destroy('sessionStoreErrorTest', callback),
            all : callback => store.all(callback),
            length : callback => store.length(callback),
            clear : callback => store.clear(callback),
        };

        // Shadow the database getter so every query fails, without touching the real auth.db.
        AuthDB.db = () => ({ get : fail, all : fail, run : fail });
        try {
            for (const [method, invoke] of Object.entries(methods)) {
                const calls = [];
                invoke((...args) => { calls.push(args); });
                TestHelpers.verify(calls.length === 1,
                    `Expected session store ${method}() to call back once on a database error, found ${calls.length} calls.`);
                TestHelpers.verify(calls[0][0]?.message === errorMessage,
                    `Expected session store ${method}() to report the database error, found ${calls[0][0]}.`);
            }
        } finally {
            delete AuthDB.db;
        }
    }

    /** Write the test config with the given session timeout. */
    #writeConfig(sessionTimeout) {
        this.createConfig({
            authentication : {
                enabled : true,
                sessionTimeout : sessionTimeout,
                trustProxy : false,
            }
        });
    }

    /** Change the session timeout and do a full restart, which is what happens when it's changed via set_config. */
    async #restartWithTimeout(sessionTimeout) {
        await this.#waitForRunning(); // In case we're already in the middle of a restart.
        this.#writeConfig(sessionTimeout);
        await this.send(PostCommands.ServerRestart);
        await this.#waitForRunning();
    }

    /** Wait for the server to be running again after a restart. */
    async #waitForRunning(expectedState=ServerState.Running) {
        for (let i = 0; i < 50 && GetServerState() !== expectedState; ++i) {
            await new Promise(resolve => { setTimeout(resolve, 100); });
        }

        TestHelpers.verify(GetServerState() === expectedState, `Timed out waiting for the server to restart.`);
    }

    /** Restart the server with a database path that doesn't exist. */
    async #restartWithInvalidDatabase() {
        const config = JSON.parse(readFileSync(TestBase.testConfig).toString());
        config.database = join(TestBase.root, 'missing-plex-db.db');
        fs.writeFileSync(TestBase.testConfig, JSON.stringify(config));
        await this.send(PostCommands.ServerRestart);
        await this.#waitForRunning(ServerState.RunningWithoutConfig);
    }

    /** Restart the server with a valid database path, regardless of whether the config is currently valid. */
    async #restoreDatabase() {
        this.#writeConfig(AuthTest.#defaultTimeout);
        await this.send(PostCommands.ServerRestart);
        await this.#waitForRunning();
    }

    /** Verify that all of the given commands fail with the given status. */
    async #verifyBlocked(status, action, commands) {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        for (const command of commands) {
            const response = await this.sendBody(command, {}, true /*raw*/);
            await TestHelpers.verifyError(response, status, `${command} ${action}`);
        }
    }

    /** Verify that a request with the given session succeeds, and that the session and its cookie now expire after the given timeout. */
    async #verifySessionTimeout(cookie, timeout) {
        const now = Math.floor(Date.now() / 1000);
        const response = await this.#fetchWithCookie(PostCommands.GetLibraries, cookie);
        await response.arrayBuffer(); // The session is updated before the response ends, but potentially after headers are sent.
        TestHelpers.verify(response.status === 200, `Expected session to be valid (200), found ${response.status}.`);

        const cookieExpire = /Expires=(?<expires>[^;]+)/i.exec(response.headers.get('set-cookie') || '')?.groups.expires;
        const expirations = { session : this.#sessionExpiration(cookie), cookie : Math.floor(Date.parse(cookieExpire) / 1000) };
        for (const [description, expire] of Object.entries(expirations)) {
            const remaining = expire - now;
            TestHelpers.verify(remaining >= timeout && remaining < timeout + 60,
                `Expected ${description} to expire in ${timeout} seconds, found ${remaining}.`);
        }
    }

    /** Verify that a request with the given session is not authorized. */
    async #verifySessionRejected(cookie, action) {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.#fetchWithCookie(PostCommands.GetLibraries, cookie);
        await TestHelpers.verifyError(response, 401, action);
    }

    /** Extract the session id from a (signed) session cookie. */
    #sessionId(cookie) {
        return /=s:(?<id>[^.]+)\./.exec(decodeURIComponent(cookie)).groups.id;
    }

    /** Retrieve the expiration time of the given session, in seconds. Undefined if the session doesn't exist. */
    #sessionExpiration(cookie) {
        return AuthDB.db().get(`SELECT expire FROM ${SessionTableName} WHERE session_id=?;`, [this.#sessionId(cookie)])?.expire;
    }

    /** Overwrite the expiration time of the given session. */
    #setSessionExpiration(cookie, expire) {
        AuthDB.db().run(`UPDATE ${SessionTableName} SET expire=? WHERE session_id=?;`, [expire, this.#sessionId(cookie)]);
    }

    /** Log in and return just the resulting session cookie (without affecting the test's #sessionCookie). */
    async #sessionCookieFromLogin() {
        // The server's POST handler parses multipart/form-data; use FormData to mirror the wire protocol.
        const form = new FormData();
        form.append('username', AuthTest.#username);
        form.append('password', AuthTest.#initialPassword);
        const response = await fetch(`http://localhost:3233/${PostCommands.Login}`, {
            method : 'POST',
            headers : AuthTest.#harnessHeaders(),
            body : form,
        });
        const setCookie = response.headers.get('set-cookie');
        const match = /markereditor\.sid=(?<sessionId>[^;]*)/.exec(setCookie || '');
        return match?.groups?.sessionId ? `markereditor.sid=${match.groups.sessionId}` : '';
    }

    /**
     * Return the cookie for a valid session that isn't signed in. The session store only saves sessions with data,
     * so create one by logging in, then remove the authenticated flag from the stored session. */
    async #unauthenticatedSessionCookie() {
        const cookie = await this.#sessionCookieFromLogin();
        AuthDB.db().run(`UPDATE ${SessionTableName} SET session=json_remove(session, '$.authenticated') WHERE session_id=?;`,
            [this.#sessionId(cookie)]);
        await this.#verifySessionRejected(cookie, 'request with unauthenticated session');
        TestHelpers.verify(this.#sessionExpiration(cookie) !== undefined, 'Expected the unauthenticated session to still exist.');
        return cookie;
    }

    /**
     * Post form data with the given cookie, bypassing the test's #sessionCookie.
     * @param {string} endpoint
     * @param {{ [key: string]: string }} fields
     * @param {string} cookie */
    #postWithCookie(endpoint, fields, cookie) {
        const form = new FormData();
        for (const [key, value] of Object.entries(fields)) {
            form.append(key, value);
        }

        return fetch(`http://localhost:3233/${endpoint}`, {
            method : 'POST',
            headers : { ...AuthTest.#harnessHeaders(), cookie },
            body : form,
        });
    }

    /**
     * Verify that the given successful response signed in with a new session, and that the old session can't be used.
     * @param {Response} response
     * @param {string} oldCookie
     * @param {string} action */
    async #verifySessionRegenerated(response, oldCookie, action) {
        TestHelpers.verify(response.status === 200, `Expected ${action} to succeed, found ${response.status}.`);
        await response.arrayBuffer(); // Make sure the session has been saved.
        const match = /markereditor\.sid=(?<sessionId>[^;]*)/.exec(response.headers.get('set-cookie') || '');
        const newCookie = match?.groups?.sessionId ? `markereditor.sid=${match.groups.sessionId}` : '';
        TestHelpers.verify(newCookie, `Expected ${action} to set a session cookie.`);
        TestHelpers.verify(this.#sessionId(newCookie) !== this.#sessionId(oldCookie),
            `Expected ${action} to switch to a new session id, but it kept the old one.`);
        TestHelpers.verify(this.#sessionExpiration(oldCookie) === undefined,
            `Expected ${action} to remove the old session.`);
        await this.#verifySessionRejected(oldCookie, `request with the session from before ${action}`);

        const newResponse = await this.#fetchWithCookie(PostCommands.GetLibraries, newCookie);
        TestHelpers.verify(newResponse.status === 200,
            `Expected the new session to be signed in after ${action}, found ${newResponse.status}.`);
    }

    /** Make a raw request with the given cookie, bypassing the test's #sessionCookie. */
    #fetchWithCookie(endpoint, cookie) {
        return fetch(`http://localhost:3233/${endpoint}`, {
            method : 'POST',
            headers : { ...AuthTest.#harnessHeaders(), accept : 'application/json', cookie : cookie },
        });
    }

    /**
     * Headers that identify raw requests as coming from the test harness. This only exempts them from
     * rate limiting, as these tests don't target server lifecycle commands (the only auth bypass). */
    static #harnessHeaders() {
        return { [TestHarnessHeader] : getTestHarnessToken() };
    }

    async #setInitialPassword() {
        this.#verifySuccess(await this.sendBody(PostCommands.ChangePassword, {
            username : AuthTest.#username,
            oldPass : '',
            newPass : AuthTest.#initialPassword,
        }), 'initial password setup');
    }

    /**
     * Attempt to change the username via set_config.
     * @param {string} username
     * @param {{ [setting: string]: any }} otherSettings Other settings to change along with the username.
     * @param {boolean} raw Whether to return the raw response instead of the parsed JSON. */
    async #trySetUsername(username, otherSettings={}, raw=false) {
        const config = await this.send(PostCommands.GetConfig);
        for (const [setting, value] of Object.entries({ ...otherSettings, authUsername : username })) {
            config[setting].value = value;
        }

        return this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(config) }, raw);
    }

    /** Change the username via set_config, verifying that it succeeds without requiring a restart. */
    async #changeUsername(username) {
        const result = await this.#trySetUsername(username);
        this.#verifySuccess(result, `username change to ${username}`);
        TestHelpers.verify(result.config?.state === ServerConfigState.Valid,
            `Expected username change to apply without a restart, found state ${result.config?.state}.`);
    }

    /**
     * Attempt to save the config with a new username, verifying that it fails and doesn't change the username.
     * @param {{ [setting: string]: any }} otherSettings Other settings to change along with the username.
     * @param {string} expectedError */
    async #verifyFailedSave(otherSettings, expectedError) {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.#trySetUsername(AuthTest.#nextUsername, otherSettings, true /*raw*/);
        const payload = await response.json();
        await this.#waitForRunning(); // If this unexpectedly succeeds, make sure a restart doesn't affect other tests.
        TestHelpers.verify(response.status === 500 && payload.Error?.includes(expectedError),
            `Expected save to fail with '${expectedError}', found ${response.status}: ${JSON.stringify(payload)}.`);
        this.#verifyUser(AuthTest.#username, AuthTest.#initialPassword);
    }

    /** Verify that the given username (and initial password) can log in. */
    async #verifyLogin(username, action) {
        this.#verifySuccess(await this.sendBody(PostCommands.Login, {
            username : username,
            password : AuthTest.#initialPassword,
        }), action);
    }

    /** Verify that the given username (and initial password) cannot log in. */
    async #verifyLoginRejected(username, action) {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.sendBody(PostCommands.Login, {
            username : username,
            password : AuthTest.#initialPassword,
        }, true /*raw*/);
        await TestHelpers.verifyError(response, 401, action);
    }

    /** CLI setup answers that change the initial credentials to the given username/password. */
    static #cliAnswers(username, password) {
        return {
            'Current password' : [AuthTest.#initialPassword],
            Username : [username],
            Password : [password],
            'Confirm password' : [password],
        };
    }

    /** Change the initial credentials via CLI setup, verifying that only the new ones work. */
    async #cliCredentialChange(username, password) {
        await this.#setInitialPassword();
        const config = await this.#runCliSetup(AuthTest.#cliAnswers(username, password));
        TestHelpers.verify(config.authentication.enabled === true, 'Expected auth to be enabled after changing credentials.');
        this.#verifyUser(username, password);
    }

    /** Verify that aborting a credential change in CLI setup kept the existing login, and that the user was told about it. */
    #verifyCliLoginKept(config, hint) {
        TestHelpers.verify(config.authentication.enabled === true, 'Expected auth to stay enabled after aborting a credential change.');
        for (const message of [hint, 'keeping the existing login']) {
            TestHelpers.verify(this.#cliOutput.includes(message),
                `Expected CLI setup to print '${message}', found '${this.#cliOutput}'.`);
        }

        this.#verifyUser(AuthTest.#username, AuthTest.#initialPassword);
    }

    /**
     * Add a user directly to auth.db, without the active User knowing about it.
     * @param {string} username */
    #insertUser(username) {
        AuthDB.db().run(`INSERT INTO ${UserTableName} (username, user_norm, password) VALUES (?, ?, ?);`,
            [username, username.toLowerCase(), 'salt/2710/sha512/hash']);
    }

    /**
     * Load the user from auth.db like a new process would, using a new copy of the
     * module (which has its own User).
     * @param {string} tag Unique identifier for the module copy. */
    async #reloadUser(tag) {
        const freshModule = await import(`../../Server/Authentication/Authentication.js?${tag}`);
        return freshModule.UserAuthentication.Initialize();
    }

    /** Verify that the given username is the only one that exists. */
    #verifyUsername(username) {
        const users = AuthDB.db().all(`SELECT username FROM ${UserTableName};`);
        TestHelpers.verify(users.length === 1 && users[0].username === username && User.username() === username,
            `Expected a single user named ${username}, found ${JSON.stringify(users)} (active: ${User.username()}).`);
    }

    /** Verify that the given username and password are the only ones that can be used to log in. */
    #verifyUser(username, password) {
        this.#verifyUsername(username);

        for (const testUser of [AuthTest.#username, AuthTest.#nextUsername]) {
            for (const testPass of [AuthTest.#initialPassword, AuthTest.#nextPassword]) {
                const expected = testUser === username && testPass === password;
                TestHelpers.verify(User.login(testUser, testPass) === expected,
                    `Expected login with ${testUser}/${testPass} to ${expected ? 'succeed' : 'fail'}.`);
            }
        }
    }

    /**
     * Run through CLI setup with a temporary data root.
     * @param {{ [prompt: string]: string[] }} answers Ordered answers to each credential prompt.
     * @param {boolean} requireAuth Whether to enable authentication.
     * @returns {Promise<any>} The config that was written to disk. */
    async #runCliSetup(answers, requireAuth=true) {
        const dataRoot = mkdtempSync(join(tmpdir(), 'MarkerEditorTest-'));
        const configPath = join(dataRoot, 'config.json');
        const stdin = Object.getOwnPropertyDescriptor(process, 'stdin');
        const stdout = Object.getOwnPropertyDescriptor(process, 'stdout');
        const isDocker = process.env.IS_DOCKER;
        const consoleLog = console.log;

        const input = new PassThrough();
        const unexpectedPrompt = Promise.withResolvers();
        const output = new Writable({
            write(chunk, _encoding, callback) {
                callback();
                const prompt = chunk.toString().trim().replace(/:$/, '');
                let answer = ''; // Use the default value for anything we don't care about.
                if (prompt.startsWith('Do you want to require a username')) {
                    answer = requireAuth ? 'y' : 'n';
                } else if (prompt.startsWith('Do you want to change the existing')) {
                    answer = 'y';
                } else if (prompt.startsWith('Do you want to view preview thumbnails')) {
                    answer = 'n';
                } else if (prompt.startsWith('Session timeout')) {
                    answer = answers['Session timeout']?.shift() ?? '';
                } else if (/^(?:Current password|Username|Password|Confirm password)$/.test(prompt)) {
                    answer = answers[prompt]?.shift();
                    if (answer === undefined) {
                        unexpectedPrompt.reject(new Error(`Unexpected CLI prompt '${prompt}'`));
                        return;
                    }
                }

                setImmediate(() => input.write(answer + '\n'));
            }
        });

        try {
            Object.defineProperty(process, 'stdin', { configurable : true, value : input });
            Object.defineProperty(process, 'stdout', { configurable : true, value : output });
            process.env.IS_DOCKER = '1'; // Avoids having to answer questions about local paths.
            this.#cliOutput = '';
            console.log = (...args) => { this.#cliOutput += args.join(' ') + '\n'; };

            await Promise.race([FirstRunConfig(dataRoot, true /*forceCli*/), unexpectedPrompt.promise]);
            return JSON.parse(readFileSync(configPath));
        } catch (err) {
            TestHelpers.verify(!existsSync(configPath), 'Expected no config file after failed CLI setup.');
            throw err;
        } finally {
            Object.defineProperty(process, 'stdin', stdin);
            Object.defineProperty(process, 'stdout', stdout);
            console.log = consoleLog; // eslint-disable-line require-atomic-updates
            if (isDocker === undefined) {
                delete process.env.IS_DOCKER;
            } else {
                process.env.IS_DOCKER = isDocker;
            }

            rmSync(dataRoot, { recursive : true });
        }
    }

    #verifySuccess(result, action) {
        TestHelpers.verify(result?.success === true,
            `Expected ${action} to succeed, found ${JSON.stringify(result)}.`);
    }

}

export default AuthTest;
