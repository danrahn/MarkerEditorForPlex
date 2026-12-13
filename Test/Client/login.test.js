import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { errorToast } from '../../Client/Script/ErrorHandling.js';
import { ServerCommands } from '../../Client/Script/Commands.js';
import { SettingsManager } from '../../Client/Script/ClientSettings.js';

vi.mock('../../Client/Script/ErrorHandling.js', async importOriginal => ({
    ...(await importOriginal()),
    errorToast : vi.fn(),
}));

function buildLoginDom() {
    document.body.innerHTML = `
        <div id="loginMessage" class="hidden loginContainer"></div>
        <input type='text' id='username' />
        <input type='password' id='password' />
        <div class='hidden' id="confirmContainer"><input type='password' id='passwordConfirm' /></div>
        <input type='button' id='passwordGo' value='Login' />
        <div id="toastContainer"></div>`;
}

/** The 'load' handler registered by login.js, captured so each test can run it against a fresh DOM. */
let onLoad;

/**
 * Import login.js (once) and run its 'load' handler, without leaving stale load listeners on window. */
async function loadLoginPage() {
    if (!onLoad) {
        const realAdd = window.addEventListener.bind(window);
        vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
            if (type === 'load') {
                onLoad = listener;
            } else {
                realAdd(type, listener, options);
            }
        });

        await import('../../Client/Script/login.js');
    }

    onLoad();
    await flush();
}

async function flush() {
    for (let i = 0; i < 5; ++i) {
        await Promise.resolve();
    }
}

/**
 * Simulate pressing Enter while the given button is focused. Browsers activate a focused
 * button on keydown, so mirror that with a click before the keyup. The server responds
 * before the key is released. */
async function pressEnterOnButton(button) {
    button.dispatchEvent(new KeyboardEvent('keydown', { key : 'Enter', bubbles : true }));
    button.click();
    await flush();
    button.dispatchEvent(new KeyboardEvent('keyup', { key : 'Enter', bubbles : true }));
    await flush();
}

describe('login', () => {
    beforeEach(() => {
        errorToast.mockClear();
        buildLoginDom();
        // Successful logins navigate away by assigning window.location, which jsdom doesn't support.
        vi.stubGlobal('location', { href : 'http://localhost/login.html' });
        vi.spyOn(SettingsManager, 'CreateInstance').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it('only attempts one login when Enter is pressed on the focused login button', async () => {
        vi.spyOn(ServerCommands, 'needsPassword').mockResolvedValue({ value : false });
        const login = vi.spyOn(ServerCommands, 'login').mockRejectedValue(new Error('Invalid credentials'));
        await loadLoginPage();

        document.getElementById('username').value = 'user';
        document.getElementById('password').value = 'pass';
        await pressEnterOnButton(document.getElementById('passwordGo'));

        expect(login).toHaveBeenCalledTimes(1);
        expect(errorToast).toHaveBeenCalledTimes(1);
    });

    it('logs in when Enter is pressed in the password field', async () => {
        vi.spyOn(ServerCommands, 'needsPassword').mockResolvedValue({ value : false });
        const login = vi.spyOn(ServerCommands, 'login').mockRejectedValue(new Error('Invalid credentials'));
        await loadLoginPage();

        const password = document.getElementById('password');
        password.value = 'pass';
        password.dispatchEvent(new KeyboardEvent('keyup', { key : 'Enter', bubbles : true }));
        await flush();

        expect(login).toHaveBeenCalledTimes(1);
    });

    it('only sets the password once when Enter is pressed on the focused button', async () => {
        vi.spyOn(ServerCommands, 'needsPassword').mockResolvedValue({ value : true });
        const changePassword = vi.spyOn(ServerCommands, 'changePassword').mockResolvedValue({});
        await loadLoginPage();

        document.getElementById('username').value = 'user';
        document.getElementById('password').value = 'pass';
        document.getElementById('passwordConfirm').value = 'pass';
        const go = document.getElementById('passwordGo');
        await pressEnterOnButton(go);

        // Even a later click after a successful request shouldn't send another one, since we're navigating away.
        go.click();
        await flush();

        expect(changePassword).toHaveBeenCalledTimes(1);
    });

    it('recovers if the initial needsPassword request fails', async () => {
        vi.useFakeTimers();
        const needsPassword = vi.spyOn(ServerCommands, 'needsPassword')
            .mockRejectedValueOnce(new Error('Failed to fetch'))
            .mockResolvedValue({ value : false });
        const login = vi.spyOn(ServerCommands, 'login').mockRejectedValue(new Error('Invalid credentials'));
        await loadLoginPage();

        const message = document.getElementById('loginMessage');
        expect(message.classList.contains('hidden')).toBe(false);

        await vi.runOnlyPendingTimersAsync();
        await flush();
        expect(needsPassword).toHaveBeenCalledTimes(2);
        expect(message.classList.contains('hidden')).toBe(true);

        document.getElementById('password').value = 'pass';
        document.getElementById('passwordGo').click();
        await flush();

        expect(login).toHaveBeenCalledTimes(1);
    });
});
