import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';
import { TestLog } from '../TestRunner.js';

import { ConsoleLog } from '../../Shared/ConsoleLog.js';

import { GetServerState, ServerState } from '../../Server/ServerState.js';
import { ServerConfigState, ServerSettings, SslState } from '../../Shared/ServerConfig.js';
import { getDefaultPlexDataPath } from '../../Server/Config/ConfigHelpers.js';
import { PostCommands } from '../../Shared/PostCommands.js';
import { testHostPort } from '../../Server/ServerHelpers.js';

import { createServer } from 'http';
import { join } from 'path';
import { readFileSync } from 'fs';

/** @typedef {!import('/Shared/ServerConfig').SerializedConfig} SerializedConfig */
/** @template T @typedef {!import('/Shared/ServerConfig').TypedSetting<T>} TypedSetting<T> */

export default class ConfigTest extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.validateEmptyConfig,
            this.getConfigReflectsCurrentSettings,
            this.setConfigAppliesAutoOpenWithoutRestart,
            this.setConfigReloadsForExtendedStats,
            this.testPort,
            this.testHostPort,
            this.testLogLevel,
            this.testAutoOpen,
            this.testExtendedStats,
            this.testPreviewThumbnails,
            this.testAutoSuspend,
            this.testAutoSuspendTimeout,
            this.testPathMappings,
            this.testCertType,
            this.testSslPathValidation,
            this.setConfigRejectsInvalidSslEnable,
            this.validateConfigValueRejectsMalformedJsonTest,
            this.validateConfigValueRejectsUnknownSettingTest,
            this.baseUrlNormalizesMissingLeadingSlashTest,
            this.baseUrlEmptyStringNormalizesToRootTest,
            // Must run last - this enables auth which persists for remaining tests.
            this.setConfigRestartsForAuthenticationToggle,
        ];
    }

    className() { return 'ConfigTest'; }

    /**
     * Ensure that an empty configuration is considered valid */
    async validateEmptyConfig() {
        // NOTE: This class is expected to fail if Marker Editor is unable to find the Plex data path automatically
        const dataPath = getDefaultPlexDataPath();
        /** @type {SerializedConfig} */
        const defaultConfig = {
            dataPath : this.#testValue(null, dataPath),
            database : this.#testValue(null, join(dataPath, 'Plug-in Support', 'Databases', 'com.plexapp.plugins.library.db')),
            host : this.#testValue(null, 'localhost'),
            port : this.#testValue(null, 3232),
            baseUrl : this.#testValue(null, '/'),
            logLevel : this.#testValue(null, 'Info'),
            sslEnabled : this.#testValue(null, false),
            sslOnly : this.#testValue(null, false),
            sslHost : this.#testValue(null, '0.0.0.0'),
            sslPort : this.#testValue(null, 3233),
            certType :  this.#testValue(null, 'pfx'),
            pfxPath : this.#testValue(null, ''),
            pfxPassphrase : this.#testValue(null, ''),
            pemCert : this.#testValue(null, ''),
            pemKey : this.#testValue(null, ''),
            authEnabled : this.#testValue(null, false),
            authUsername : this.#testValue(null, ''),
            authSessionTimeout : this.#testValue(null, 86_400),
            trustProxy : this.#testValue(null, false),
            autoOpen : this.#testValue(null, true),
            extendedMarkerStats : this.#testValue(null, true),
            previewThumbnails : this.#testValue(null, true),
            preciseThumbnails : this.#testValue(null, false),
            writeExtraData : this.#testValue(null, true),
            autoSuspend : this.#testValue(null, false),
            autoSuspendTimeout : this.#testValue(null, 300),
            pathMappings : this.#testValue(null, [])
        };

        const form = new FormData();
        form.append('config', defaultConfig);
        try {
            /** @type {SerializedConfig} */
            const newConfig = await this.sendBody(PostCommands.ValidateConfig, { config : JSON.stringify(defaultConfig) });
            TestHelpers.verify(newConfig.dataPath?.value === null && newConfig.dataPath?.defaultValue === dataPath);
        }  catch {
            TestHelpers.verify(false, 'ValidateConfig POST command failed');
        }
    }

    /**
     * Ensure get_config returns the current test configuration and defaults. */
    async getConfigReflectsCurrentSettings() {
        const config = await this.#getConfig();

        TestHelpers.verify(config.state === ServerConfigState.Valid,
            `Expected get_config state=${ServerConfigState.Valid}, found ${config.state}.`);
        TestHelpers.verify(config.host.value === 'localhost',
            `Expected host.value='localhost', found '${config.host.value}'.`);
        TestHelpers.verify(config.port.value === 3233,
            `Expected port.value=3233, found ${config.port.value}.`);
        TestHelpers.verify(config.autoOpen.value === false,
            `Expected autoOpen.value=false, found ${config.autoOpen.value}.`);
        TestHelpers.verify(config.previewThumbnails.value === false,
            `Expected previewThumbnails.value=false, found ${config.previewThumbnails.value}.`);
        TestHelpers.verify(config.extendedMarkerStats.value === null && config.extendedMarkerStats.defaultValue === true,
            `Expected extendedMarkerStats to use default true, found ${JSON.stringify(config.extendedMarkerStats)}.`);
    }

    /**
     * Ensure set_config applies in-place config changes without a restart when possible. */
    async setConfigAppliesAutoOpenWithoutRestart() {
        const config = await this.#getConfig();
        config.autoOpen.value = true;

        const result = await this.#setConfig(config);
        this.#verifySetConfigResponse(result, ServerConfigState.Valid, 'autoOpen in-place update');
        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected server state=${ServerState.Running} after in-place config apply, found ${GetServerState()}.`);

        const updated = await this.#getConfig();
        TestHelpers.verify(updated.autoOpen.value === true,
            `Expected autoOpen.value=true after set_config, found ${updated.autoOpen.value}.`);

        const raw = this.#readRawConfig();
        TestHelpers.verify(raw.features?.autoOpen === true,
            `Expected config file features.autoOpen=true, found ${raw.features?.autoOpen}.`);
    }

    /**
     * Ensure set_config triggers a soft reload for extended marker stats changes. */
    async setConfigReloadsForExtendedStats() {
        const config = await this.#getConfig();
        config.extendedMarkerStats.value = false;

        const result = await this.#setConfig(config);
        this.#verifySetConfigResponse(result, ServerConfigState.ReloadNeeded, 'extendedMarkerStats soft reload');
        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected server state=${ServerState.Running} after soft reload, found ${GetServerState()}.`);

        const libraries = await this.send(PostCommands.GetLibraries);
        TestHelpers.verify(libraries instanceof Array && libraries.length === 2,
            `Expected get_sections to succeed after soft reload, found ${JSON.stringify(libraries)}.`);

        const updated = await this.#getConfig();
        TestHelpers.verify(updated.extendedMarkerStats.value === false,
            `Expected extendedMarkerStats.value=false after reload, found ${updated.extendedMarkerStats.value}.`);

        const raw = this.#readRawConfig();
        TestHelpers.verify(raw.features?.extendedMarkerStats === false,
            `Expected config file features.extendedMarkerStats=false, found ${raw.features?.extendedMarkerStats}.`);
    }

    /**
     * Ensure invalid SSL config does not get written or applied. */
    async setConfigRejectsInvalidSslEnable() {
        const config = await this.#getConfig();
        const beforeRaw = JSON.stringify(this.#readRawConfig());

        config.sslEnabled.value = true;
        config.sslHost.value = 'localhost';
        config.sslPort.value = this.#findAvailablePort(3234);
        config.certType.value = 'pfx';
        config.pfxPath.value = join(TestBase.root, 'missing-test-cert.pfx');
        config.pfxPassphrase.value = 'placeholder-passphrase';

        const result = await this.#setConfig(config);
        TestHelpers.verify(result?.success === false,
            `Expected invalid SSL config apply to fail, found ${JSON.stringify(result)}.`);
        TestHelpers.verify(result.config?.state === ServerConfigState.Invalid,
            `Expected invalid SSL config state=${ServerConfigState.Invalid}, found ${result.config?.state}.`);
        TestHelpers.verify(result.message.indexOf('pfxPath') !== -1,
            `Expected invalid SSL config message to mention pfxPath, found '${result.message}'.`);
        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected server state=${ServerState.Running} after rejected SSL config, found ${GetServerState()}.`);
        TestHelpers.verify(JSON.stringify(this.#readRawConfig()) === beforeRaw,
            'Expected invalid SSL config apply to leave config file unchanged.');

        const libraries = await this.send(PostCommands.GetLibraries);
        TestHelpers.verify(libraries instanceof Array && libraries.length === 2,
            `Expected get_sections to remain available after rejected SSL config, found ${JSON.stringify(libraries)}.`);
    }

    /**
     * Ensure set_config returns a full-restart response when authentication is enabled. */
    async setConfigRestartsForAuthenticationToggle() {
        const config = await this.#getConfig();
        config.authEnabled.value = true;
        config.authUsername.value = 'ConfigUser';

        const result = await this.#setConfig(config);
        this.#verifySetConfigResponse(result, ServerConfigState.FullReloadNeeded, 'authEnabled full restart');

        await this.#waitForRunningState();
        const needsPassword = await this.send(PostCommands.NeedsPassword);
        TestHelpers.verify(needsPassword?.value === true,
            `Expected check_password to report setup needed after enabling auth, found ${JSON.stringify(needsPassword)}.`);

        const raw = this.#readRawConfig();
        TestHelpers.verify(raw.authentication?.enabled === true,
            `Expected config file authentication.enabled=true, found ${raw.authentication?.enabled}.`);
    }

    /**
     * Ensure various ports are correctly considered valid/invalid. */
    async testPort() {
        const setting = ServerSettings.Port;

        // Test "valid" ports. Note that a port being valid doesn't necessarily mean it can actually be bound.
        // We're really just ensuring that the port is between 1 and 65535.
        for (const testPort of [1, 1025, 3333, 3080, 10000, 20000, 30000, 65535]) {
            const result = await this.#configValueTestResult(setting, this.#testValue(testPort, 3232));
            TestHelpers.verify(result.isValid, `Expected valid port ${testPort} to be marked valid, found invalid.`);
            TestHelpers.verify(
                !result.invalidMessage,
                `Expected valid port to have an empty invalid message, found "${result.invalidMessage}"`);
        }

        // Test invalid ports
        for (const testPort of [-3232, -10, 0, 65536, 100000]) {
            const result = await this.#configValueTestResult(setting, this.#testValue(testPort, 3232));
            TestHelpers.verify(!result.isValid, `Expected invalid port ${testPort} to be marked invalid, found valid.`);
            TestHelpers.verify(result.invalidMessage, `Expected invalid port to have an invalid message, found nothing.`);
        }
    }

    /**
     * Verify various host:port combinations. */
    async testHostPort() {
        const setting = ServerSettings.HostPort;

        // First, test a valid port, digging into ServerHelpers. The obvious downside is that since
        // the server-side validation uses this method, if there's something wrong with the method
        // itself, that won't be caught.
        let goodPort = 3333;
        while (goodPort < 65536) {
            if (testHostPort('localhost', goodPort)) {
                break;
            }

            TestLog.warn(`testHostPort - Could not bind to port ${goodPort}, trying ${goodPort + 1}`);
            ++goodPort;
        }

        const validationData = (host, port) => JSON.stringify({
            host : host,
            port : port,
            sslHost : '',
            sslPort : port,
            sslState : SslState.Disabled,
        });

        const goodHostPort = this.#testValue(validationData('localhost', goodPort));
        /** @type {TypedSetting<string>} */
        let result = await this.#configValueTestResult(setting, goodHostPort);
        TestHelpers.verify(result.isValid, `Expected known good host:port to be valid, but was marked invalid`);
        TestHelpers.verify(!result.invalidMessage, `Expected an empty invalid message, found "${result.invalidMessage}"`);


        // Test in-use port. Can't use test server port, since that's explicitly filtered out.
        const tempServer = createServer();
        await new Promise(resolve => {
            tempServer.listen(goodPort, 'localhost', () => {
                resolve();
            }).on('error', (err) => {
                TestHelpers.verify(false, `Unable to start up temp server to test in-use host/port: ${err.message}.`);
                resolve();
            });
        });

        result = await this.#configValueTestResult(setting, goodHostPort);
        await new Promise(resolve => { tempServer.close(_ => resolve()); });
        TestHelpers.verify(!result.isValid, `Expected known bad host:port to be invalid, but was marked valid.`);
        TestHelpers.verify(result.invalidMessage, `Expected an invalid message, found nothing.`);

        // Test invalid hostnames (makes a reasonable assumption that the given hosts aren't valid)
        const badHosts = ['local7host', '192.168.0', '192.168.1.256', 'github.com'];
        for (const badHost of badHosts) {
            result = await this.#configValueTestResult(setting, this.#testValue(validationData(badHost, goodPort), ''));
            TestHelpers.verify(!result.isValid, `Expected known bad host to be invalid, but was marked valid.`);
            TestHelpers.verify(
                result.invalidMessage?.indexOf('not be found') !== -1 || result.invalidMessage?.indexOf('not available') !== -1,
                `Expected an invalid hostname message, found "${result.invalidMessage}".`);
        }

        // Test invalid ports. Some overlap with testPort(), but good to check in conjunction with the host
        const badPorts = [-3232, -1, 0, 65536];
        for (const badPort of badPorts) {
            result = await this.#configValueTestResult(setting, this.#testValue(validationData('localhost', badPort), ''));
            TestHelpers.verify(!result.isValid, `Expected known bad port to be invalid, but was marked valid.`);
            TestHelpers.verify(result.invalidMessage, `Expected an invalid message, found nothing.`);
        }
    }

    /**
     * Validate log level strings. */
    async testLogLevel() {
        const setting = ServerSettings.LogLevel;

        // Test all valid combinations (2 * 2 * 7 = 28)
        for (const trace of ['', 'Trace']) {
            for (const dark of ['', 'Dark']) {
                // Test case-(in)sensitivity while we're at it
                for (const level of ['extreme', 'TmI', 'VERbOse', 'Info', 'WaRN', 'Error', 'Critical']) {
                    const logString = `${trace}${dark}${level}`;
                    const result = await this.#configValueTestResult(setting, this.#testValue(logString, 'Info'));
                    TestHelpers.verify(result.isValid, `Expected LogLevel "${logString}" to be valid, found invalid`);
                    TestHelpers.verify(!result.invalidMessage,
                        `Expected LogLevel "${logString}" to have no invalid message, found ${result.invalidMessage}`);
                }
            }
        }

        // Random assortment of invalid log levels
        for (const invalidLogLevel of [
            'TracedInfo',
            'TracingDarkInfo',
            'TraceDarkedVerbose',
            'DarkenVerbose',
            'LightVerbose',
            'Infos',
            'Verbosity',
            'KindaCritical',
            true,
            false,
            1,
            10000
        ]) {
            const result = await this.#configValueTestResult(setting, this.#testValue(invalidLogLevel, 'Info'));
            TestHelpers.verify(!result.isValid, `Expected LogLevel "${invalidLogLevel}" to be invalid, found valid`);
            TestHelpers.verify(result.invalidMessage, `Expected LogLevel "${invalidLogLevel}" to have an invalid message, found nothing`);
        }
    }

    /**
     * Test boolean AutoOpen setting validation. */
    async testAutoOpen() {
        await this.#testBooleanSetting(ServerSettings.AutoOpen);
    }

    /**
     * Test boolean ExtendedMarkerStats setting validation. */
    async testExtendedStats() {
        await this.#testBooleanSetting(ServerSettings.ExtendedStats);
    }

    /**
     * Test boolean PreviewThumbnails setting validation. */
    async testPreviewThumbnails() {
        await this.#testBooleanSetting(ServerSettings.PreviewThumbnails);
    }

    /**
     * Test boolean AutoSuspend setting validation. */
    async testAutoSuspend() {
        await this.#testBooleanSetting(ServerSettings.AutoSuspend);
    }

    /**
     * Validate auto-suspend timeout range checks. */
    async testAutoSuspendTimeout() {
        const setting = ServerSettings.AutoSuspendTimeout;
        for (const timeout of [60, 300, 2_147_483]) {
            const result = await this.#configValueTestResult(setting, this.#testValue(timeout, 300));
            TestHelpers.verify(result.isValid,
                `Expected autoSuspendTimeout ${timeout} to be valid, found invalid.`);
            TestHelpers.verify(!result.invalidMessage,
                `Expected autoSuspendTimeout ${timeout} to have no invalid message, found '${result.invalidMessage}'.`);
        }

        for (const timeout of [-1, 0, 59, 2_147_484, 'sixty']) {
            const result = await this.#configValueTestResult(setting, this.#testValue(timeout, 300));
            TestHelpers.verify(!result.isValid,
                `Expected autoSuspendTimeout ${timeout} to be invalid, found valid.`);
            TestHelpers.verify(result.invalidMessage,
                `Expected autoSuspendTimeout ${timeout} to have an invalid message, found nothing.`);
        }
    }

    /**
     * Validate path mapping structure and target-path checks. */
    async testPathMappings() {
        const setting = ServerSettings.PathMappings;

        let result = await this.#configValueTestResult(setting, this.#testValue([
            { from : '/plex/media', to : TestBase.root }
        ], []));
        TestHelpers.verify(result.isValid,
            `Expected valid pathMappings to pass, found ${JSON.stringify(result)}.`);
        TestHelpers.verify(!result.invalidMessage,
            `Expected valid pathMappings to have no invalid message, found '${result.invalidMessage}'.`);

        result = await this.#configValueTestResult(setting, this.#testValue([
            { from : 42, to : join(TestBase.root, 'missing-map-target') }
        ], []));
        TestHelpers.verify(!result.isValid,
            `Expected invalid pathMappings to fail, found ${JSON.stringify(result)}.`);

        const invalidRows = JSON.parse(result.invalidMessage);
        TestHelpers.verify(invalidRows.length === 1,
            `Expected one invalid pathMappings row, found ${invalidRows.length}.`);
        TestHelpers.verify(!!invalidRows[0].fromError,
            `Expected invalid pathMappings row to include fromError, found ${JSON.stringify(invalidRows[0])}.`);
        TestHelpers.verify(!!invalidRows[0].toError,
            `Expected invalid pathMappings row to include toError, found ${JSON.stringify(invalidRows[0])}.`);
    }

    /**
     * Validate SSL certType normalization and allowed values. */
    async testCertType() {
        const setting = ServerSettings.CertType;

        let result = await this.#configValueTestResult(setting, this.#testValue('PFX', 'pfx'));
        TestHelpers.verify(result.isValid, `Expected certType 'PFX' to be valid, found invalid.`);
        TestHelpers.verify(result.value === 'pfx', `Expected certType 'PFX' to normalize to 'pfx', found '${result.value}'.`);

        result = await this.#configValueTestResult(setting, this.#testValue('PeM', 'pfx'));
        TestHelpers.verify(result.isValid, `Expected certType 'PeM' to be valid, found invalid.`);
        TestHelpers.verify(result.value === 'pem', `Expected certType 'PeM' to normalize to 'pem', found '${result.value}'.`);

        result = await this.#configValueTestResult(setting, this.#testValue('der', 'pfx'));
        TestHelpers.verify(!result.isValid, `Expected certType 'der' to be invalid, found valid.`);
        TestHelpers.verify(result.invalidMessage,
            `Expected certType 'der' to have an invalid message, found nothing.`);
    }

    /**
     * Validate SSL path existence checks for PFX and PEM settings. */
    async testSslPathValidation() {
        const existingFile = TestBase.testConfig;
        const missingFile = join(TestBase.root, 'missing-cert-file.pem');

        for (const setting of [ServerSettings.PfxPath, ServerSettings.PemCert, ServerSettings.PemKey]) {
            let result = await this.#configValueTestResult(setting, this.#testValue(existingFile, ''));
            TestHelpers.verify(result.isValid,
                `Expected ${setting} existing-path validation to pass, found ${JSON.stringify(result)}.`);
            TestHelpers.verify(!result.invalidMessage,
                `Expected ${setting} existing-path validation to have no invalid message, found '${result.invalidMessage}'.`);

            result = await this.#configValueTestResult(setting, this.#testValue(missingFile, ''));
            TestHelpers.verify(!result.isValid,
                `Expected ${setting} missing-path validation to fail, found ${JSON.stringify(result)}.`);
            TestHelpers.verify(result.invalidMessage?.indexOf('does not exist') !== -1,
                `Expected ${setting} missing-path validation to mention missing path, found '${result.invalidMessage}'.`);
        }
    }

    /**
     * Generic boolean setting validation.
     * @param {string} setting The setting to test
     * @param {boolean} defaultValue The default value for the given setting */
    async #testBooleanSetting(setting, defaultValue=true) {
        // Only true/false are valid
        for (const validSetting of [true, false]) {
            const result = await this.#configValueTestResult(setting, this.#testValue(validSetting, defaultValue));
            TestHelpers.verify(result.isValid, `Expected '${validSetting}' to be a valid value for '${setting}', found invalid`);
            TestHelpers.verify(!result.invalidMessage,
                `[${setting}:${validSetting}] Expected an empty invalid message, found '${result.invalidMessage}'`);
        }

        // Everything else is invalid, including the strings 'true' and 'false'
        for (const invalid of ['true', 'false', 0, 1, 'yes', 'maybe', 'no', 127]) {
            const result = await this.#configValueTestResult(setting, this.#testValue(invalid, defaultValue));
            TestHelpers.verify(!result.isValid, `Expected '${invalid}' to be an invalid value for '${setting}', found valid`);
            TestHelpers.verify(result.invalidMessage, `[${setting}:${invalid}] Expected an invalid message, found nothing`);
        }
    }

    /**
     * @template T
     * @param {T} value
     * @param {T} defaultValue
     * @returns {TypedSetting<T>}*/
    #testValue(value, defaultValue=null) {
        return {
            value : value,
            defaultValue : defaultValue,
            isValid : true,
            invalidMessage : ''
        };
    }

    /**
     * @template T
     * @param {string} setting
     * @param {TypedSetting<T>} value
     * @returns {Promise<TypedSetting<T>>} */
    #configValueTestResult(setting, value) {
        return this.sendBody(PostCommands.ValidateConfigValue, this.#settingObj(setting, value));
    }

    /**
     * @template T
     * @param {string} setting
     * @param {TypedSetting<T>} value */
    #settingObj(setting, value) {
        return {
            setting : setting,
            value : JSON.stringify(value),
        };
    }

    /** @returns {Promise<SerializedConfig>} */
    #getConfig() {
        return this.send(PostCommands.GetConfig);
    }

    /**
     * @param {SerializedConfig} config */
    #setConfig(config) {
        return this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(config) });
    }

    /** @returns {{ [key: string]: any }} */
    #readRawConfig() {
        return JSON.parse(readFileSync(TestBase.testConfig, { encoding : 'utf-8' }));
    }

    /**
     * @param {{ success: boolean, message: string, config: SerializedConfig }} result
     * @param {number} expectedState
     * @param {string} scenario */
    #verifySetConfigResponse(result, expectedState, scenario) {
        TestHelpers.verify(result?.success === true,
            `Expected ${scenario} to succeed, found ${JSON.stringify(result)}.`);
        TestHelpers.verify(result.config?.state === expectedState,
            `Expected ${scenario} to return config.state=${expectedState}, found ${result.config?.state}.`);
        TestHelpers.verify(typeof result.message === 'string',
            `Expected ${scenario} to include a message string, found ${typeof result.message}.`);
    }

    /**
     * Wait for a full restart to settle before sending another request.
     * @param {number} [attempts=50]
     * @param {number} [delayMs=100] */
    async #waitForRunningState(attempts=50, delayMs=100) {
        for (let i = 0; i < attempts; ++i) {
            if (GetServerState() === ServerState.Running) {
                return;
            }

            await new Promise(resolve => {
                setTimeout(resolve, delayMs);
            });
        }

        throw new Error(`Timed out waiting for server to return to running state. Final state=${GetServerState()}.`);
    }

    /**
     * Non-JSON-parseable values sent to validate_config_value should be rejected with 400. */
    async validateConfigValueRejectsMalformedJsonTest() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.sendBody(PostCommands.ValidateConfigValue, {
            setting : ServerSettings.AutoOpen,
            value : 'this-is-not-json',
        }, true /*raw*/);

        await TestHelpers.verifyError(response, 400, 'validate_config_value with malformed JSON');
    }

    /**
     * validate_config_value with an unknown setting name should be rejected. */
    async validateConfigValueRejectsUnknownSettingTest() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.sendBody(PostCommands.ValidateConfigValue, {
            setting : 'notARealSettingName',
            value : JSON.stringify(this.#testValue(true, false)),
        }, true /*raw*/);

        await TestHelpers.verifyError(response, 400, 'validate_config_value with unknown setting');
    }

    /**
     * baseUrl values without a leading slash should be normalized to add one. */
    async baseUrlNormalizesMissingLeadingSlashTest() {
        const config = await this.#getConfig();
        config.baseUrl.value = 'myapp';

        const result = await this.#setConfig(config);
        TestHelpers.verify(result?.success !== false,
            `Expected baseUrl set to succeed with normalization, found ${JSON.stringify(result)}.`);

        await this.#waitForRunningState();
        const updated = await this.#getConfig();
        TestHelpers.verify(updated.baseUrl.value === '/myapp/',
            `Expected baseUrl='myapp' to normalize to '/myapp/', found '${updated.baseUrl.value}'.`);
    }

    /**
     * Empty baseUrl should normalize to '/'. */
    async baseUrlEmptyStringNormalizesToRootTest() {
        const config = await this.#getConfig();
        config.baseUrl.value = '';

        await this.#setConfig(config);
        await this.#waitForRunningState();

        const updated = await this.#getConfig();
        TestHelpers.verify(updated.baseUrl.value === '/' || updated.baseUrl.value === null,
            `Expected empty baseUrl to normalize to '/' (or null for default), found '${updated.baseUrl.value}'.`);
    }

    /**
     * Find an available localhost port for config validation scenarios.
     * @param {number} [start=3234] */
    #findAvailablePort(start=3234) {
        let port = start;
        while (port < 65536) {
            if (testHostPort('localhost', port)) {
                return port;
            }

            ++port;
        }

        throw new Error('Unable to find an available port for SSL config testing.');
    }
}
