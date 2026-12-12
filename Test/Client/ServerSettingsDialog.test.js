import { beforeEach, describe, expect, it, vi } from 'vitest';

let LaunchFirstRunSetup;
let ServerSettings;
let ServerConfigState;
let settingInput;
let validateConfigValue;
let validateConfig;
let setServerConfig;
let errorToast;
let showOverlay;
/** @type {Map<HTMLElement, string>} */
let tooltips;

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
    validateConfig = vi.fn();
    setServerConfig = vi.fn();
    errorToast = vi.fn();
    showOverlay = vi.fn();
    vi.doMock('../../Client/Script/Commands.js', () => ({ ServerCommands : { validateConfigValue, validateConfig, setServerConfig } }));
    vi.doMock('../../Client/Script/SVGHelper.js', () => ({
        getSvgIcon : () => document.createElement('span'),
    }));
    vi.doMock('../../Client/Script/AnimationHelpers.js', () => ({
        flashBackground : vi.fn(() => Promise.resolve()),
        slideDown : vi.fn(),
        slideUp : vi.fn(),
    }));
    vi.doMock('../../Client/Script/ErrorHandling.js', () => ({
        errorMessage : err => err?.message,
        errorResponseOverlay : vi.fn(),
        errorToast : errorToast,
    }));
    vi.doMock('../../Client/Script/Overlay.js', () => ({
        default : {
            build : (options, html) => {
                document.body.appendChild(html);
                options.setup?.fn(...(options.setup.args || []));
            },
            dismiss : vi.fn(),
            show : showOverlay,
        },
    }));

    ({ LaunchFirstRunSetup } = await import('../../Client/Script/ServerSettingsDialog/ServerSettingsDialog.js'));
    ({ settingInput } = await import('../../Client/Script/ServerSettingsDialog/ServerSettingsDialogHelper.js'));
    ({ ServerSettings, ServerConfigState } = await import('../../Shared/ServerConfig.js'));

    // Keep track of the current tooltip text for each element.
    const { default : Tooltip } = await import('../../Client/Script/Tooltip.js');
    tooltips = new Map();
    vi.spyOn(Tooltip, 'setTooltip').mockImplementation((element, tooltip) => { tooltips.set(element, tooltip); });
    vi.spyOn(Tooltip, 'removeTooltip').mockImplementation(element => { tooltips.delete(element); });
}

function launch() {
    const config = makeConfig();
    config.state = ServerConfigState.DoesNotExist;
    expect(LaunchFirstRunSetup(config)).toBe(true);
}

/**
 * Launch the setup dialog for a config whose data path is invalid at startup.
 * @param {boolean} explicitDatabase Whether the database path is set explicitly. */
function launchWithBadDataPath(explicitDatabase) {
    const config = makeConfig();
    config.state = ServerConfigState.Invalid;
    config.dataPath = { value : '/not/plex', defaultValue : '/plex', isValid : false, invalidMessage : 'Given path is not a directory.' };
    if (explicitDatabase) {
        config.database.value = '/db/com.plexapp.plugins.library.db';
    }

    expect(LaunchFirstRunSetup(config)).toBe(true);
    return settingInput(ServerSettings.DataPath);
}

/**
 * Change the value of a boolean (select) setting.
 * @param {string} setting
 * @param {0|1} value */
function setBoolean(setting, value) {
    const select = settingInput(setting);
    select.value = value;
    select.dispatchEvent(new Event('change'));
}

/**
 * @param {HTMLElement} input
 * @param {'invalid'|'invalidSubtle'|null} expected */
function expectInvalidClass(input, expected) {
    expect(input.classList.contains('invalid')).toBe(expected === 'invalid');
    expect(input.classList.contains('invalidSubtle')).toBe(expected === 'invalidSubtle');
}

/** Validation echoes back the given config, with everything but the data path being valid. */
function badDataPathValidation() {
    validateConfig.mockImplementation(config => {
        const validated = {};
        for (const [setting, value] of Object.entries(config)) {
            validated[setting] = { ...value, isValid : true };
        }

        validated.dataPath = { ...validated.dataPath, isValid : false, invalidMessage : 'Given path is not a directory.' };
        return Promise.resolve(validated);
    });
    setServerConfig.mockImplementation(config => Promise.resolve(
        { success : true, message : '', config : { ...config, state : ServerConfigState.ReloadNeeded } }));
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

    it('explains that a bad data path is only needed for Plex-generated thumbnails', () => {
        const dataPath = launchWithBadDataPath(true /*explicitDatabase*/);

        expectInvalidClass(dataPath, 'invalid');
        expect(tooltips.get(dataPath)).toContain('Given path is not a directory.');
        expect(tooltips.get(dataPath)).toContain('only needed for Plex-generated preview thumbnails');
    });

    it('re-evaluates a bad data path when thumbnail settings change', () => {
        const dataPath = launchWithBadDataPath(true /*explicitDatabase*/);

        setBoolean(ServerSettings.PreviewThumbnails, 0);
        expectInvalidClass(dataPath, 'invalidSubtle');
        expect(tooltips.get(dataPath)).toContain('can be ignored');

        setBoolean(ServerSettings.PreviewThumbnails, 1);
        expectInvalidClass(dataPath, 'invalid');
        expect(tooltips.get(dataPath)).toContain('only needed for Plex-generated preview thumbnails');

        setBoolean(ServerSettings.FFmpegThumbnails, 1);
        expectInvalidClass(dataPath, 'invalidSubtle');
        expect(tooltips.get(dataPath)).toContain('can be ignored');
    });

    it('does not say the data path is only for thumbnails when it is needed to find the database', () => {
        const dataPath = launchWithBadDataPath(false /*explicitDatabase*/);

        expectInvalidClass(dataPath, 'invalid');
        expect(tooltips.get(dataPath)).toContain('Given path is not a directory.');
        expect(tooltips.get(dataPath)).not.toContain('only needed');

        setBoolean(ServerSettings.PreviewThumbnails, 0);
        expectInvalidClass(dataPath, 'invalid');
        expect(tooltips.get(dataPath)).not.toContain('can be ignored');
    });

    it('saves with a bad data path once Plex-generated thumbnails are off', async () => {
        badDataPathValidation();
        launchWithBadDataPath(true /*explicitDatabase*/);

        setBoolean(ServerSettings.PreviewThumbnails, 0);
        document.getElementById('applyServerSettings').click();
        await vi.waitFor(() => expect(showOverlay).toHaveBeenCalled());

        expect(setServerConfig).toHaveBeenCalledTimes(1);
        expect(setServerConfig.mock.calls[0][0].previewThumbnails.value).toBe(false);
        expect(errorToast).not.toHaveBeenCalled();
        expectInvalidClass(settingInput(ServerSettings.DataPath), 'invalidSubtle');
    });

    it('does not save a bad data path that Plex-generated thumbnails still need', async () => {
        badDataPathValidation();
        launchWithBadDataPath(true /*explicitDatabase*/);

        document.getElementById('applyServerSettings').click();
        await vi.waitFor(() => expect(errorToast).toHaveBeenCalled());

        expect(validateConfig).toHaveBeenCalledTimes(1);
        expect(setServerConfig).not.toHaveBeenCalled();
        expectInvalidClass(settingInput(ServerSettings.DataPath), 'invalid');
    });

    it('clears the data path error once the path is fixed', async () => {
        const dataPath = launchWithBadDataPath(true /*explicitDatabase*/);
        setBoolean(ServerSettings.PreviewThumbnails, 0);
        expectInvalidClass(dataPath, 'invalidSubtle');

        validateConfigValue.mockResolvedValue({ value : '/plex', defaultValue : '/plex', isValid : true });
        dataPath.value = '/plex';
        dataPath.dispatchEvent(new Event('change'));
        await flush();

        expect(validateConfigValue).toHaveBeenCalledWith(ServerSettings.DataPath, expect.any(String));
        expectInvalidClass(dataPath, null);
        expect(tooltips.has(dataPath)).toBe(false);
    });

    it('shows why HTTPS is enabled but not running', () => {
        const config = makeConfig();
        config.state = ServerConfigState.Invalid;
        const reason = 'HTTPS is enabled, but could not be started: PEM cert/key not found.';
        config.sslEnabled = { value : true, defaultValue : false, isValid : false, invalidMessage : reason };
        expect(LaunchFirstRunSetup(config)).toBe(true);

        const sslEnabled = settingInput(ServerSettings.UseSsl);
        expect(sslEnabled.value).toBe('1');
        expectInvalidClass(sslEnabled, 'invalid');
        expect(tooltips.get(sslEnabled)).toBe(reason);
    });
});
