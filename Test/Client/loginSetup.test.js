import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Tests for the first-time username/password setup on the login page.
 */

const needsPassword = vi.fn();
const changePassword = vi.fn();
const errorToast = vi.fn();

/**
 * Set up the login page DOM, load login.js, and wait for it to initialize. */
async function loadLoginPage() {
    vi.resetModules();
    needsPassword.mockReset();
    changePassword.mockReset();
    errorToast.mockReset();
    needsPassword.mockResolvedValue({ value : true });
    changePassword.mockResolvedValue({});

    document.body.innerHTML = `
        <div id="loginMessage" class="hidden"></div>
        <input type="text" id="username">
        <input type="password" id="password">
        <div id="confirmContainer" class="hidden"><input type="password" id="passwordConfirm"></div>
        <input type="button" id="passwordGo" value="Log In">`;

    vi.doMock('../../Client/Script/Commands.js', () => ({
        ServerCommands : {
            needsPassword : needsPassword,
            changePassword : changePassword,
            login : vi.fn(),
        },
    }));

    vi.doMock('../../Client/Script/ErrorHandling.js', () => ({
        errorToast,
    }));

    vi.doMock('../../Client/Script/ClientSettings.js', () => ({
        SettingsManager : { CreateInstance : vi.fn() },
    }));

    await import('../../Client/Script/login.js');
    window.dispatchEvent(new Event('load'));
    await vi.waitFor(() => expect(document.getElementById('passwordGo').value).toBe('Set Authentication'));
}

/**
 * Attempt to set the initial username/password.
 * @param {string} username */
function setPassword(username) {
    document.getElementById('username').value = username;
    document.getElementById('password').value = 'password';
    document.getElementById('passwordConfirm').value = 'password';
    document.getElementById('passwordGo').click();
}

describe('login.js first-time setup', () => {
    beforeEach(async () => {
        await loadLoginPage();
    });

    it('reports an empty username as empty', () => {
        setPassword('');
        expect(errorToast).toHaveBeenCalledWith('Username cannot be empty', 5000);
        expect(changePassword).not.toHaveBeenCalled();
    });

    it('reports a username with whitespace', () => {
        setPassword('a b');
        expect(errorToast).toHaveBeenCalledWith('Username cannot contain whitespace', 5000);
        expect(changePassword).not.toHaveBeenCalled();
    });

    it('reports a username that is too long', () => {
        setPassword('a'.repeat(257));
        expect(errorToast).toHaveBeenCalledWith('Usernames are limited to 256 characters', 5000);
        expect(changePassword).not.toHaveBeenCalled();
    });

    it('accepts a 256 character username', () => {
        setPassword('a'.repeat(256));
        expect(errorToast).not.toHaveBeenCalled();
        expect(changePassword).toHaveBeenCalledWith('a'.repeat(256), '', 'password');
    });
});
