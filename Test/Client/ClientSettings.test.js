import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../Client/Script/AnimationHelpers.js', () => ({
    animateOpacity : async (_ele, _start, _end, _options, callback) => { await callback?.(); },
}));

vi.mock('../../Client/Script/SVGHelper.js', () => ({
    getSvgIcon : () => document.createElementNS('http://www.w3.org/2000/svg', 'svg'),
}));

vi.mock('../../Client/Script/Tooltip.js', () => ({
    default : {
        clearStaleTooltips : vi.fn(),
        dismiss : vi.fn(),
        onScroll : vi.fn(),
        setTooltip : vi.fn(),
    },
}));

import { Setting } from '../../Shared/ServerConfig.js';

/**
 * Create the parts of the server config that are relevant for initializing client settings.
 * @param {boolean} extendedStatsUnavailable */
function serverConfig(extendedStatsUnavailable) {
    return {
        previewThumbnails : new Setting(null, true).serialize(),
        extendedMarkerStats : new Setting(null, true).serialize(),
        authEnabled : new Setting(null, false).serialize(),
        extendedStatsUnavailable : extendedStatsUnavailable,
    };
}

describe('ClientSettings', () => {
    let clientSettings;
    beforeEach(async () => {
        document.body.innerHTML = `
            <i id="settings" class="hidden"></i>
            <div id="toggleContainer"><input type="checkbox" id="darkModeCheckbox"></div>
        `;

        // ClientSettings is a singleton. Start fresh each time.
        vi.resetModules();
        const module = await import('../../Client/Script/ClientSettings.js');
        module.SettingsManager.CreateInstance(false /*settingsButton*/);
        clientSettings = module.ClientSettings;
    });

    it('allows extended marker info when the server has extended stats', () => {
        expect(clientSettings.parseServerConfig(serverConfig(false))).toBe(true);
        expect(clientSettings.extendedMarkerStatsBlocked()).toBe(false);
        expect(clientSettings.showExtendedMarkerInfo()).toBe(true);
    });

    it('blocks extended marker info when extended stats are enabled, but the server could not build them', () => {
        expect(clientSettings.parseServerConfig(serverConfig(true))).toBe(true);
        expect(clientSettings.extendedMarkerStatsBlocked()).toBe(true);
        expect(clientSettings.showExtendedMarkerInfo()).toBe(false);
    });
});

describe('Setting', () => {
    it('keeps the invalid message and unchanged state when deserialized', () => {
        const original = new Setting('/bad/path', null).setValid(false, 'Path does not exist').setUnchanged(false);
        const copy = new Setting().setFromSerialized(original.serialize(true /*includeUnchanged*/));
        expect(copy.valid()).toBe(false);
        expect(copy.message()).toBe('Path does not exist');
        expect(copy.isUnchanged()).toBe(false);
    });

    it('keeps the disabled message when deserialized', () => {
        const original = new Setting(true, false).setDisabled(true, 'Not supported');
        const copy = new Setting().setFromSerialized(original.serialize());
        expect(copy.message()).toBe('Not supported');
    });

    it('defaults to unchanged when the serialized setting does not say', () => {
        const copy = new Setting().setFromSerialized(new Setting(1, 2).serialize());
        expect(copy.isUnchanged()).toBe(true);
    });
});

const SettingsKey = 'plexIntro_settings';

/** @returns The client settings currently saved in localStorage. */
function savedSettings() {
    return JSON.parse(localStorage.getItem(SettingsKey));
}

/**
 * Find the text button in the current overlay with the given text.
 * @param {string} text */
function textButton(text) {
    return [...document.querySelectorAll('.buttonTextOnly')].find(b => b.textContent === text);
}

describe('ClientSettings dialog', () => {
    let module;

    /**
     * Initialize client settings with the given saved settings, and open the settings dialog.
     * @param {object} saved The settings to store in localStorage before initializing. */
    async function openSettings(saved) {
        localStorage.setItem(SettingsKey, JSON.stringify(saved));
        document.body.innerHTML = `
            <i id="settings" class="hidden"><svg></svg></i>
            <i id="helpBtn"></i>
            <div id="toggleContainer"><input type="checkbox" id="darkModeCheckbox"></div>
            <select id="libraries"><option value="-1">None</option></select>
        `;

        vi.resetModules();
        module = await import('../../Client/Script/ClientSettings.js');
        module.SettingsManager.CreateInstance(true /*settingsButton*/);
        module.ClientSettings.parseServerConfig(serverConfig(false));
        document.getElementById('settings').click();
        await vi.waitFor(() => expect(textButton('Apply')).toBeTruthy());
    }

    /** Build saved settings with the given thumbnail and extended stats values. */
    function settings({ enabled = true, collapsed = false, autoload = false, extendedStats = true }) {
        return {
            useThumbnails : { enabled, collapsed, autoload },
            extendedMarkerStats : extendedStats,
        };
    }

    it('applies all changed settings, not just the first one that changed', async () => {
        await openSettings(settings({ enabled : true, collapsed : false, extendedStats : true }));
        document.getElementById('showThumbnailsSetting').checked = false;
        document.getElementById('collapseThumbnailsSetting').checked = true;
        document.getElementById('extendedStatsSetting').checked = false;
        textButton('Apply').click();

        const saved = savedSettings();
        expect(saved.useThumbnails.enabled).toBe(false);
        expect(saved.useThumbnails.collapsed).toBe(true);
        expect(saved.extendedMarkerStats).toBe(false);
    });

    it('applies extended stats when collapse thumbnails also changed', async () => {
        await openSettings(settings({ enabled : true, collapsed : false, extendedStats : true }));
        document.getElementById('collapseThumbnailsSetting').checked = true;
        document.getElementById('extendedStatsSetting').checked = false;
        textButton('Apply').click();

        const saved = savedSettings();
        expect(saved.useThumbnails.collapsed).toBe(true);
        expect(saved.extendedMarkerStats).toBe(false);
    });

    it('keeps collapse/autoload preferences when applying settings while thumbnails are disabled', async () => {
        await openSettings(settings({ enabled : false, collapsed : true, autoload : true }));
        textButton('Apply').click();

        const saved = savedSettings();
        expect(saved.useThumbnails.enabled).toBe(false);
        expect(saved.useThumbnails.collapsed).toBe(true);
        expect(saved.useThumbnails.autoload).toBe(true);
    });

    it('keeps collapse/autoload preferences when re-enabling thumbnails', async () => {
        await openSettings(settings({ enabled : false, collapsed : true, autoload : true }));
        const showThumbs = document.getElementById('showThumbnailsSetting');
        showThumbs.checked = true;
        showThumbs.dispatchEvent(new Event('change'));
        textButton('Apply').click();

        const saved = savedSettings();
        expect(saved.useThumbnails.enabled).toBe(true);
        expect(saved.useThumbnails.collapsed).toBe(true);
        expect(saved.useThumbnails.autoload).toBe(true);
        expect(module.ClientSettings.collapseThumbnails()).toBe(true);
        expect(module.ClientSettings.autoLoadThumbnails()).toBe(true);
    });

    it.each([
        ['restart', 'Restart', 'restart', {}],
        ['quickly reload', 'Restart', 'reload', { ctrlKey : true }],
        ['shut down', 'Shutdown', 'shutdown', {}],
    ])('shows "Try Again." when failing to %s the server', async (_desc, confirmText, command, clickOptions) => {
        await openSettings(settings({}));
        const { ServerCommands } = await import('../../Client/Script/Commands.js');
        vi.spyOn(ServerCommands, command).mockRejectedValue(new Error('Server unreachable'));
        document.getElementById(`${confirmText.toLowerCase()}Server`).click();
        await vi.waitFor(() => expect(document.getElementById('srConfirm')).toBeTruthy());

        const confirm = document.getElementById('srConfirm');
        expect(confirm.textContent).toBe(confirmText);
        confirm.dispatchEvent(new MouseEvent('click', clickOptions));
        await vi.waitFor(() => expect(ServerCommands[command]).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(document.getElementById('serverStateMessage').innerText).toMatch(/^Failed/));
        expect(document.querySelector('#srConfirm .buttonText').innerText).toBe('Try Again.');
    });

    it.each([
        ['restart', 'Restart', 'restart', {}],
        ['quickly reload', 'Restart', 'reload', { ctrlKey : true }],
        ['shut down', 'Shutdown', 'shutdown', {}],
    ])('blocks dismissing and re-clicking while waiting to %s the server', async (_desc, confirmText, command, clickOptions) => {
        await openSettings(settings({}));
        const { ServerCommands } = await import('../../Client/Script/Commands.js');
        let rejectCommand;
        vi.spyOn(ServerCommands, command).mockImplementation(() => new Promise((_, reject) => { rejectCommand = reject; }));
        document.getElementById(`${confirmText.toLowerCase()}Server`).click();
        await vi.waitFor(() => expect(document.getElementById('srConfirm')).toBeTruthy());

        const overlay = document.getElementById('mainOverlay');
        const cancel = document.getElementById('srCancel');
        const confirm = document.getElementById('srConfirm');
        confirm.dispatchEvent(new MouseEvent('click', clickOptions));
        await vi.waitFor(() => expect(ServerCommands[command]).toHaveBeenCalledOnce());

        // While the request is in flight, nothing should be able to dismiss or re-trigger it.
        expect(overlay.getAttribute('data-dismissible')).toBe('0');
        expect(cancel.classList.contains('disabled')).toBe(true);
        expect(confirm.classList.contains('disabled')).toBe(true);
        confirm.dispatchEvent(new MouseEvent('click', clickOptions));
        cancel.click();
        window.dispatchEvent(new KeyboardEvent('keydown', { key : 'Escape' }));
        expect(ServerCommands[command]).toHaveBeenCalledOnce();
        expect(document.getElementById('serverStateMessage')).toBeTruthy();
        expect(overlay.isConnected).toBe(true);

        // On failure, everything should work again so the user can try again or back out.
        rejectCommand(new Error('Server unreachable'));
        await vi.waitFor(() => expect(document.getElementById('serverStateMessage').innerText).toMatch(/^Failed/));
        expect(document.querySelector('#srConfirm .buttonText').innerText).toBe('Try Again.');
        expect(overlay.getAttribute('data-dismissible')).toBe('1');
        expect(cancel.classList.contains('disabled')).toBe(false);
        expect(confirm.classList.contains('disabled')).toBe(false);
        confirm.dispatchEvent(new MouseEvent('click', clickOptions));
        await vi.waitFor(() => expect(ServerCommands[command]).toHaveBeenCalledTimes(2));
    });
});
