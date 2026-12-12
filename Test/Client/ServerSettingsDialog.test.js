import { beforeEach, describe, expect, it, vi } from 'vitest';

let LaunchFirstRunSetup;
let ServerSettings;
let ServerConfigState;
let settingInput;
let validateConfigValue;

/**
 * @param {any} value
 * @param {any} defaultValue */
function typed(value, defaultValue) {
    return { value : value, defaultValue : defaultValue, isValid : true };
}

function makeConfig() {
    return {
        dataPath : typed(null, '/plex'),
        database : typed(null, '/plex/Plug-in Support/Databases/com.plexapp.plugins.library.db'),
        host : typed(null, 'localhost'),
        port : typed(null, 3232),
        baseUrl : typed(null, '/'),
        logLevel : typed(null, 'Info'),
        sslEnabled : typed(null, true),
        sslHost : typed(null, '0.0.0.0'),
        sslPort : typed(null, 3233),
        certType : typed(null, 'pfx'),
        pfxPath : typed(null, ''),
        pfxPassphrase : typed(null, ''),
        pemCert : typed(null, ''),
        pemKey : typed(null, ''),
        sslOnly : typed(null, false),
        authEnabled : typed(null, false),
        authSessionTimeout : typed(null, 86400),
        authUsername : typed(null, ''),
        authPassword : typed(null, ''),
        trustProxy : typed(null, false),
        autoOpen : typed(null, true),
        extendedMarkerStats : typed(null, true),
        previewThumbnails : typed(null, true),
        preciseThumbnails : typed(null, false),
        writeExtraData : typed(null, false),
        autoSuspend : typed(null, false),
        autoSuspendTimeout : typed(null, 300),
        pathMappings : typed(null, []),
        version : typed(null, '1.0.0'),
        state : 0,
        extendedStatsUnavailable : false,
        isDocker : false,
    };
}

async function loadModule() {
    vi.resetModules();
    validateConfigValue = vi.fn();
    vi.doMock('../../Client/Script/Commands.js', () => ({ ServerCommands : { validateConfigValue } }));
    vi.doMock('../../Client/Script/SVGHelper.js', () => ({
        getSvgIcon : () => document.createElement('span'),
    }));
    vi.doMock('../../Client/Script/Overlay.js', () => ({
        default : {
            build : (_options, html) => { document.body.appendChild(html); },
            dismiss : vi.fn(),
        },
    }));

    ({ LaunchFirstRunSetup } = await import('../../Client/Script/ServerSettingsDialog/ServerSettingsDialog.js'));
    ({ settingInput } = await import('../../Client/Script/ServerSettingsDialog/ServerSettingsDialogHelper.js'));
    ({ ServerSettings, ServerConfigState } = await import('../../Shared/ServerConfig.js'));
}

function launch() {
    const config = makeConfig();
    config.state = ServerConfigState.DoesNotExist;
    expect(LaunchFirstRunSetup(config)).toBe(true);
}

/** Let pending validation promises settle. */
async function flush() {
    for (let i = 0; i < 5; ++i) {
        await Promise.resolve();
    }
}

describe('ServerSettingsDialog', () => {
    beforeEach(async () => {
        await loadModule();
    });

    it('validates later change events after a successful validation', async () => {
        validateConfigValue.mockResolvedValue({ value : null, defaultValue : '', isValid : true });
        launch();

        settingInput(ServerSettings.BaseUrl).dispatchEvent(new Event('change'));
        await flush();
        expect(validateConfigValue).toHaveBeenCalledTimes(1);

        settingInput(ServerSettings.Database).dispatchEvent(new Event('change'));
        await flush();
        expect(validateConfigValue).toHaveBeenCalledTimes(2);
        expect(validateConfigValue.mock.calls[1][0]).toBe(ServerSettings.Database);
    });

    it('clears the paired host error state when the port is invalid', async () => {
        validateConfigValue.mockResolvedValue({ value : null, defaultValue : 0, isValid : false, invalidMessage : 'Bad port' });
        launch();

        const host = settingInput(ServerSettings.Host);
        const sslHost = settingInput(ServerSettings.SslHost);
        host.classList.add('invalid');
        sslHost.classList.add('invalid');

        const sslPort = settingInput(ServerSettings.SslPort);
        sslPort.value = '99999';
        sslPort.dispatchEvent(new Event('change'));
        await flush();

        expect(sslPort.classList.contains('invalid')).toBe(true);
        expect(sslHost.classList.contains('invalid')).toBe(false);
        expect(host.classList.contains('invalid')).toBe(true);

        const port = settingInput(ServerSettings.Port);
        host.classList.add('invalid');
        sslHost.classList.add('invalid');
        port.value = '99999';
        port.dispatchEvent(new Event('change'));
        await flush();

        expect(port.classList.contains('invalid')).toBe(true);
        expect(host.classList.contains('invalid')).toBe(false);
        expect(sslHost.classList.contains('invalid')).toBe(true);
    });
});
