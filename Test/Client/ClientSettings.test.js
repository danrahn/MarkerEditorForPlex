import { beforeEach, describe, expect, it, vi } from 'vitest';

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
