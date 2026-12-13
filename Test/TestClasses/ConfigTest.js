import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';
import { TestLog } from '../TestRunner.js';

import { BaseLog, ConsoleLog } from '../../Shared/ConsoleLog.js';

import { GetServerState, ServerState } from '../../Server/ServerState.js';
import { ServerConfigState, ServerSettings, SslState } from '../../Shared/ServerConfig.js';
import AuthenticationConfig from '../../Server/Config/AuthenticationConfig.js';
import { Config } from '../../Server/Config/MarkerEditorConfig.js';
import { PlexQueryManager } from '../../Server/PlexQueryManager.js';
import { PostCommands } from '../../Shared/PostCommands.js';
import SqliteDatabase from '../../Server/SqliteDatabase.js';
import { testHostPort } from '../../Server/ServerHelpers.js';

import fs, { readFileSync } from 'fs';
import { createServer } from 'http';
import { join } from 'path';
import { syncBuiltinESMExports } from 'module';

/** @typedef {!import('/Shared/ServerConfig').SerializedConfig} SerializedConfig */
/** @template T @typedef {!import('/Shared/ServerConfig').TypedSetting<T>} TypedSetting<T> */

export default class ConfigTest extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.validateEmptyConfig,
            this.getConfigReflectsCurrentSettings,
            this.setConfigAppliesAutoOpenWithoutRestart,
            this.setConfigResetsFalsySettingToDefault,
            this.setConfigResetsInPlaceSettingToDefault,
            this.setConfigReloadsForExtendedStats,
            this.testPort,
            this.testHostPort,
            this.testHostPortSslCombinations,
            this.testHostPortSslInvalidPort,
            this.testHostPortUnbindable,
            this.testHostPortOverlapping,
            this.testLogLevel,
            this.testAutoOpen,
            this.testExtendedStats,
            this.testPreviewThumbnails,
            this.testAutoSuspend,
            this.testAutoSuspendTimeout,
            this.testSessionTimeout,
            this.sessionTimeoutBelowMinimumIsClampedTest,
            this.testPathMappings,
            this.testCertType,
            this.testSslPathValidation,
            this.setConfigRejectsInvalidSslEnable,
            this.setConfigFailedSaveKeepsExistingConfigTest,
            this.validateConfigValueRejectsMalformedJsonTest,
            this.validateConfigValueRejectsUnknownSettingTest,
            this.baseUrlNormalizesMissingLeadingSlashTest,
            this.baseUrlPostRequestsIgnoreCaseTest,
            this.baseUrlEmptyStringNormalizesToRootTest,
            this.pathMappingsRejectsNonObjectRowsTest,
            this.validateConfigIgnoresClientUnchangedTest,
            this.badDataPathAtStartupIsInvalidTest,
            this.badDataPathAtStartupCanBeIgnoredTest,
            this.validatingBadDataPathKeepsConfigValidTest,
            this.savedUsernameIsRemovedFromConfigTest,
            this.setConfigRestartsForTrustProxyTest,
            this.failedDatabaseValidationClosesDatabaseTest,
            // Must run last - this enables auth which persists for remaining tests.
            this.setConfigRestartsForAuthenticationToggle,
        ];
    }

    className() { return 'ConfigTest'; }

    /**
     * Ensure that an empty configuration is considered valid. The default data path comes from the request, so use
     * a fake Plex data directory built from the test database, never the real Plex data directory on this machine. */
    async validateEmptyConfig() {
        const dataPath = join(TestBase.root, 'FakePlexData');
        const databaseDir = join(dataPath, 'Plug-in Support', 'Databases');
        const databasePath = join(databaseDir, 'com.plexapp.plugins.library.db');
        fs.rmSync(dataPath, { recursive : true, force : true });
        fs.mkdirSync(databaseDir, { recursive : true });
        fs.copyFileSync(TestBase.testDbPath, databasePath);

        /** @type {SerializedConfig} */
        const defaultConfig = {
            dataPath : this.#testValue(null, dataPath),
            database : this.#testValue(null, databasePath),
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

        try {
            /** @type {SerializedConfig} */
            const newConfig = await this.sendBody(PostCommands.ValidateConfig, { config : JSON.stringify(defaultConfig) });
            TestHelpers.verify(newConfig.dataPath?.value === null && newConfig.dataPath?.defaultValue === dataPath,
                `Expected the default data path to be kept, found ${JSON.stringify(newConfig.dataPath)}.`);
            TestHelpers.verify(newConfig.dataPath.isValid && newConfig.database?.isValid,
                `Expected the default data and database paths to be valid, found ` +
                `${JSON.stringify(newConfig.dataPath)} and ${JSON.stringify(newConfig.database)}.`);
            for (const setting of Object.keys(defaultConfig)) {
                TestHelpers.verify(newConfig[setting]?.isValid === true,
                    `Expected default ${setting} to be valid, found ${JSON.stringify(newConfig[setting])}.`);
            }
        } finally {
            fs.rmSync(dataPath, { recursive : true, force : true });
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
     * Ensure resetting a setting to its default is saved and applied even if the old value is falsy. */
    async setConfigResetsFalsySettingToDefault() {
        // Load the explicit false value from disk, since that's what the reset is compared against.
        const rawConfig = this.#readRawConfig();
        rawConfig.features = { ...rawConfig.features, autoOpen : false };
        fs.writeFileSync(TestBase.testConfig, JSON.stringify(rawConfig));
        await this.suspend();
        await this.resume();

        const config = await this.#getConfig();
        TestHelpers.verify(config.autoOpen.value === false && config.autoOpen.defaultValue === true,
            `Expected autoOpen.value=false with a default of true, found ${JSON.stringify(config.autoOpen)}.`);

        config.autoOpen.value = null;
        const result = await this.#setConfig(config);
        this.#verifySetConfigResponse(result, ServerConfigState.Valid, 'autoOpen reset to default');
        TestHelpers.verify(Config.autoOpen() === true,
            `Expected autoOpen to be reset to its default of true, found ${Config.autoOpen()}.`);

        const raw = this.#readRawConfig();
        TestHelpers.verify(raw.features?.autoOpen === true,
            `Expected config file features.autoOpen=true after resetting to default, found ${raw.features?.autoOpen}.`);

        const updated = await this.#getConfig();
        TestHelpers.verify(updated.autoOpen.value === true,
            `Expected autoOpen.value=true after resetting to default, found ${updated.autoOpen.value}.`);
    }

    /**
     * Ensure a setting saved in place (without a reload) can be reset to its default by a later save. */
    async setConfigResetsInPlaceSettingToDefault() {
        // Start without autoOpen in the config file, so only the in-place save below adds it.
        const rawConfig = this.#readRawConfig();
        delete rawConfig.features?.autoOpen;
        fs.writeFileSync(TestBase.testConfig, JSON.stringify(rawConfig));
        await this.suspend();
        await this.resume();

        const config = await this.#getConfig();
        TestHelpers.verify(config.autoOpen.value === null && config.autoOpen.defaultValue === true,
            `Expected autoOpen to use its default of true, found ${JSON.stringify(config.autoOpen)}.`);

        config.autoOpen.value = false;
        let result = await this.#setConfig(config);
        this.#verifySetConfigResponse(result, ServerConfigState.Valid, 'autoOpen in-place update');
        TestHelpers.verify(Config.autoOpen() === false, `Expected autoOpen to be false, found ${Config.autoOpen()}.`);

        // No reload between saves, so the reset must be compared against what the last save wrote.
        const updated = await this.#getConfig();
        updated.autoOpen.value = null;
        result = await this.#setConfig(updated);
        this.#verifySetConfigResponse(result, ServerConfigState.Valid, 'autoOpen reset to default');
        TestHelpers.verify(Config.autoOpen() === true,
            `Expected autoOpen to be reset to its default of true, found ${Config.autoOpen()}.`);

        const raw = this.#readRawConfig();
        TestHelpers.verify(raw.features?.autoOpen === undefined || raw.features.autoOpen === true,
            `Expected config file features.autoOpen to be unset or true after resetting to default, found ${raw.features?.autoOpen}.`);

        const final = await this.#getConfig();
        TestHelpers.verify(final.autoOpen.value !== false,
            `Expected autoOpen.value to not be false after resetting to default, found ${final.autoOpen.value}.`);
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
        config.sslPort.value = await this.#findAvailablePort(3234);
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
     * If we run into problems partway through saving the config file, we shouldn't lose what's already there. */
    async setConfigFailedSaveKeepsExistingConfigTest() {
        const config = await this.#getConfig();
        config.autoOpen.value = !config.autoOpen.value;
        const before = JSON.stringify(this.#readRawConfig());

        let error = null;
        const { writeFileSync } = fs;
        fs.writeFileSync = (file, contents) => {
            writeFileSync(file, contents.substring(0, contents.length / 2));
            throw Object.assign(new Error('ENOSPC: simulated write failure'), { code : 'ENOSPC' });
        };

        // Update what the config sees when it imports writeFileSync.
        syncBuiltinESMExports();
        try {
            await Config.trySetConfig(config);
        } catch (err) {
            error = err;
        } finally {
            fs.writeFileSync = writeFileSync; // eslint-disable-line require-atomic-updates
            syncBuiltinESMExports();
        }

        TestHelpers.verify(error?.code === 'ENOSPC', `Expected saving the config to fail, found "${error?.message}".`);
        const after = readFileSync(TestBase.testConfig).toString();
        TestHelpers.verify(this.#isJson(after) && JSON.stringify(JSON.parse(after)) === before,
            `Expected the existing config file to be untouched, found '${after}'.`);

        // Once whatever caused the problem is fixed, trying again should work.
        const result = await Config.trySetConfig(config);
        TestHelpers.verify(result.success, `Expected the config to be saved, found '${result.message}'.`);
        const raw = this.#readRawConfig();
        TestHelpers.verify(raw.features.autoOpen === config.autoOpen.value,
            `Expected config file features.autoOpen=${config.autoOpen.value}, found ${raw.features.autoOpen}.`);
    }

    /**
     * @param {string} value */
    #isJson(value) {
        try {
            JSON.parse(value);
            return true;
        } catch {
            return false;
        }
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
            if ((await testHostPort('localhost', goodPort)).valid) {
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
     * Verify that ports we're currently listening on can be moved between HTTP and HTTPS,
     * and that everything else that's in use is rejected. */
    async testHostPortSslCombinations() {
        const { Disabled, Enabled, Forced } = SslState;
        await this.#withTestPorts(async ({ http, https, used, free }) => {
            // [current state, new state, new HTTP port, new HTTPS port, expected to be valid]
            const cases = [
                // HTTP only. The HTTPS port isn't ours, so it's "in use" by something else.
                [Disabled, Disabled, http, https, true],
                [Disabled, Disabled, free, https, true],
                [Disabled, Disabled, used, https, false],
                [Disabled, Enabled, http, free, true],
                [Disabled, Enabled, http, used, false],
                [Disabled, Enabled, http, http, false],
                [Disabled, Enabled, free, http, true],
                [Disabled, Enabled, used, http, false],
                [Disabled, Enabled, free, https, false],
                [Disabled, Forced, http, http, true],
                [Disabled, Forced, http, free, true],
                [Disabled, Forced, http, used, false],
                // HTTP + HTTPS
                [Enabled, Enabled, http, https, true],
                [Enabled, Enabled, https, http, true],
                [Enabled, Enabled, free, http, true],
                [Enabled, Enabled, https, free, true],
                [Enabled, Enabled, used, http, false],
                [Enabled, Enabled, https, used, false],
                [Enabled, Enabled, http, http, false],
                [Enabled, Enabled, https, https, false],
                [Enabled, Disabled, http, https, true],
                [Enabled, Disabled, https, https, true],
                [Enabled, Disabled, used, https, false],
                [Enabled, Forced, http, https, true],
                [Enabled, Forced, http, http, true],
                [Enabled, Forced, http, free, true],
                [Enabled, Forced, http, used, false],
                // HTTPS only. The HTTP port isn't ours, so it's "in use" by something else.
                [Forced, Forced, http, https, true],
                [Forced, Forced, http, free, true],
                [Forced, Forced, http, http, false],
                [Forced, Disabled, https, https, true],
                [Forced, Disabled, free, https, true],
                [Forced, Disabled, used, https, false],
                [Forced, Enabled, free, https, true],
                [Forced, Enabled, https, free, true],
                [Forced, Enabled, https, http, false],
                [Forced, Enabled, used, https, false],
            ];

            const portNames = { [http] : 'http', [https] : 'https', [used] : 'used', [free] : 'free' };
            const failures = [];
            for (const [oldState, newState, newHttp, newHttps, valid] of cases) {
                Config.sslState = () => oldState;
                const result = await this.#validateHostPortSsl(newHttp, newHttps, newState);
                if (result.isValid !== valid) {
                    failures.push(`[state ${oldState}->${newState}, HTTP=${portNames[newHttp]}, HTTPS=${portNames[newHttps]}] ` +
                        `expected isValid=${valid}, found ${result.isValid} (${result.invalidMessage})`);
                }
            }

            TestHelpers.verify(failures.length === 0, `Unexpected host/port validation results:\n${failures.join('\n')}`);
        });
    }

    /**
     * Verify that the HTTPS port is range-checked, and that an unused HTTP port isn't. */
    async testHostPortSslInvalidPort() {
        await this.#withTestPorts(async ({ http, free }) => {
            Config.sslState = () => SslState.Disabled;
            for (const badPort of [-1, 0, 65536, 70000, 'abc']) {
                for (const sslState of [SslState.Enabled, SslState.Forced]) {
                    const result = await this.#validateHostPortSsl(http, badPort, sslState);
                    TestHelpers.verify(!result.isValid, `Expected HTTPS port ${badPort} to be invalid, but was marked valid.`);
                    TestHelpers.verify(result.invalidMessage?.includes('between 1 and 65535'),
                        `Expected a port range message for HTTPS port ${badPort}, found "${result.invalidMessage}".`);
                }
            }

            const result = await this.#validateHostPortSsl(70000, free, SslState.Forced);
            TestHelpers.verify(result.isValid,
                `Expected the HTTP port to be ignored when HTTPS is forced, found "${result.invalidMessage}".`);
        });
    }

    /**
     * Verify that a host/port that can't even be passed to listen() is reported as
     * invalid, and doesn't break subsequent host/port validation. */
    async testHostPortUnbindable() {
        await this.#withTestPorts(async ({ http, free }) => {
            const verifyFree = async () => {
                const result = await testHostPort('127.0.0.1', free);
                TestHelpers.verify(result.valid, `Expected free port to be valid after a failed test, found "${result.errorCode}".`);
            };

            let direct = await testHostPort('127.0.0.1', 70000);
            TestHelpers.verify(!direct.valid, 'Expected out-of-range port to be invalid.');
            await verifyFree();

            // Make sure we don't hold on to the valid port either.
            direct = await testHostPort('127.0.0.1', free, '127.0.0.1', 70000);
            TestHelpers.verify(!direct.valid, 'Expected out-of-range second port to be invalid.');
            await verifyFree();

            direct = await testHostPort('local\0host', free);
            TestHelpers.verify(!direct.valid, 'Expected hostname with null character to be invalid.');
            await verifyFree();

            // Invalid SSL settings can be saved if HTTPS is disabled, and unchanged ports aren't
            // range-checked, so an invalid port can still make it to testHostPort.
            Config.sslState = () => SslState.Disabled;
            Config.sslPort = () => 70000;
            let result = await this.#validateHostPortSsl(free, 70000, SslState.Enabled);
            TestHelpers.verify(!result.isValid, 'Expected unchanged but invalid HTTPS port to be invalid when enabling HTTPS.');
            result = await this.#validateHostPortSsl(http, free, SslState.Enabled);
            TestHelpers.verify(result.isValid, `Expected valid ports to be valid, found "${result.invalidMessage}".`);
        });
    }

    /**
     * Verify that overlapping checks of the same free host/port are serialized, so the
     * second check doesn't fail because the first one is still bound to the port. */
    async testHostPortOverlapping() {
        await this.#withTestPorts(async ({ free }) => {
            const results = await Promise.all([
                testHostPort('127.0.0.1', free),
                testHostPort('127.0.0.1', free),
                testHostPort('127.0.0.1', 70000),
                testHostPort('127.0.0.1', free),
            ]);

            TestHelpers.verify(results[0].valid, `Expected first overlapping check to be valid, found "${results[0].errorCode}".`);
            TestHelpers.verify(results[1].valid, `Expected second overlapping check to be valid, found "${results[1].errorCode}".`);
            TestHelpers.verify(!results[2].valid, 'Expected out-of-range port to be invalid.');
            TestHelpers.verify(results[3].valid, `Expected check after a failed check to be valid, found "${results[3].errorCode}".`);
        });
    }

    /**
     * Validate an HTTP/HTTPS port combination.
     * @param {number} port
     * @param {number} sslPort
     * @param {number} sslState
     * @returns {Promise<TypedSetting<string>>} */
    #validateHostPortSsl(port, sslPort, sslState) {
        const host = '127.0.0.1';
        const value = JSON.stringify({ host : host, port : port, sslHost : host, sslPort : sslPort, sslState : sslState });
        return this.#configValueTestResult(ServerSettings.HostPort, this.#testValue(value, ''));
    }

    /**
     * Pretend that we're listening on two temporary HTTP/HTTPS ports. The caller should override Config.sslState.
     * @param {(ports: { http: number, https: number, used: number, free: number }) => Promise<void>} callback */
    async #withTestPorts(callback) {
        const servers = [];
        const closeServer = server => new Promise(resolve => { server.close(_ => resolve()); });
        try {
            for (let i = 0; i < 4; ++i) {
                servers.push(await new Promise((resolve, reject) => {
                    const server = createServer();
                    server.on('error', reject).listen(0, '127.0.0.1', () => resolve(server));
                }));
            }

            const [http, https, used, free] = servers.map(server => server.address().port);
            await closeServer(servers.pop());
            Config.host = Config.sslHost = () => '127.0.0.1';
            Config.port = () => http;
            Config.sslPort = () => https;
            await callback({ http, https, used, free });
        } finally {
            // Remove instance overrides, restoring the class methods.
            for (const method of ['host', 'port', 'sslHost', 'sslPort', 'sslState']) {
                delete Config[method];
            }

            await Promise.all(servers.map(closeServer));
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
     * Validate that the session timeout must be at least 300 seconds. */
    async testSessionTimeout() {
        const setting = ServerSettings.SessionTimeout;
        for (const timeout of [300, 3600, 86_400]) {
            const result = await this.#configValueTestResult(setting, this.#testValue(timeout, 86_400));
            TestHelpers.verify(result.isValid,
                `Expected sessionTimeout ${timeout} to be valid, found invalid.`);
        }

        for (const timeout of [-1, 0, 60, 299, 'sixty']) {
            const result = await this.#configValueTestResult(setting, this.#testValue(timeout, 86_400));
            TestHelpers.verify(!result.isValid,
                `Expected sessionTimeout ${timeout} to be invalid, found valid.`);
            TestHelpers.verify(result.invalidMessage?.includes('300'),
                `Expected sessionTimeout ${timeout} invalid message to mention 300, found '${result.invalidMessage}'.`);
        }
    }

    /**
     * Ensure a session timeout below the minimum in config.json is clamped to 300 seconds,
     * and that the setting remains a Setting. */
    sessionTimeoutBelowMinimumIsClampedTest() {
        for (const timeout of [-1, 0, 5, 299]) {
            using _expectWarn = new ExpectLog(ConsoleLog.Level.Warn);
            const auth = new AuthenticationConfig({ sessionTimeout : timeout });
            TestHelpers.verify(typeof auth.sessionTimeout?.value === 'function',
                `Expected sessionTimeout to still be a Setting after clamping ${timeout}.`);
            TestHelpers.verify(auth.sessionTimeout.value() === 300,
                `Expected sessionTimeout ${timeout} to be clamped to 300, found ${auth.sessionTimeout.value()}.`);
        }

        const auth = new AuthenticationConfig({ sessionTimeout : 300 });
        TestHelpers.verify(auth.sessionTimeout.value() === 300,
            `Expected sessionTimeout 300 to be kept, found ${auth.sessionTimeout.value()}.`);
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
     * POST requests should be found regardless of the casing of the configured or requested base URL. */
    async baseUrlPostRequestsIgnoreCaseTest() {
        for (const baseUrl of ['/markerEditor', '/markereditor/']) {
            const config = await this.#getConfig();
            config.baseUrl.value = baseUrl;
            await this.#setConfig(config);
            await this.#waitForRunningState();

            for (const prefix of ['markerEditor/', 'markereditor/', 'MARKEREDITOR/', '']) {
                for (const endpoint of ['get_sections', 'GET_SECTIONS', 'get_sections?a=/b/']) {
                    const url = prefix + endpoint;
                    const libraries = await this.send(url);
                    TestHelpers.verify(libraries instanceof Array && libraries.length === 2,
                        `Expected POST "${url}" to succeed with baseUrl "${baseUrl}", found ${JSON.stringify(libraries)}.`);
                }
            }

            for (const url of ['markerEditorOther/get_sections', 'markerEditor/get_sections/', 'markerEditor/markerEditor/get_sections']) {
                using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
                const response = await this.send(url, {}, true /*raw*/);
                await TestHelpers.verifyError(response, 404, `POST "${url}" with baseUrl "${baseUrl}"`);
            }

            // Make sure the suspended whitelist looks at the URL without the base.
            await this.send(`markerEditor/${PostCommands.ServerSuspend}`);
            TestHelpers.verify(GetServerState() === ServerState.Suspended,
                `Expected server state=${ServerState.Suspended} after suspending with baseUrl "${baseUrl}", found ${GetServerState()}.`);
            const response = await this.send('markerEditor/GET_SECTIONS', {}, true /*raw*/);
            await TestHelpers.verifyError(response, 503, `get_sections while suspended with baseUrl "${baseUrl}"`);
            await this.send(`markerEditor/${PostCommands.ServerResume}`);
            TestHelpers.verify(GetServerState() === ServerState.Running,
                `Expected server state=${ServerState.Running} after resuming with baseUrl "${baseUrl}", found ${GetServerState()}.`);
        }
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
     * Path mapping rows that aren't objects should be reported as invalid rows, not crash validation. */
    async pathMappingsRejectsNonObjectRowsTest() {
        const mappings = [null, 5, [], 'str', { from : {}, to : 7 }, { from : '/plex/media', to : TestBase.root }];
        const result = await this.#configValueTestResult(ServerSettings.PathMappings, this.#testValue(mappings, []));
        TestHelpers.verify(result?.isValid === false,
            `Expected non-object pathMappings rows to fail validation, found ${JSON.stringify(result)}.`);

        const invalidRows = JSON.parse(result.invalidMessage);
        TestHelpers.verify(invalidRows.length === 5,
            `Expected five invalid pathMappings rows, found ${JSON.stringify(invalidRows)}.`);
        for (let i = 0; i < 5; ++i) {
            const row = invalidRows[i];
            TestHelpers.verify(row.row === i && !!row.fromError && !!row.toError,
                `Expected invalid pathMappings row ${i} to include fromError and toError, found ${JSON.stringify(row)}.`);
        }
    }

    /**
     * The server decides whether a setting is unchanged. A stale or bogus 'unchanged' value
     * sent by the client shouldn't make an unchanged setting look changed. */
    async validateConfigIgnoresClientUnchangedTest() {
        const config = await this.#getConfig();
        config.pathMappings.unchanged = false;
        const validated = await this.sendBody(PostCommands.ValidateConfig, { config : JSON.stringify(config) });
        TestHelpers.verify(validated?.pathMappings?.unchanged === true,
            `Expected unchanged pathMappings to be marked unchanged, found ${JSON.stringify(validated?.pathMappings)}.`);
    }

    /**
     * Find an available localhost port for config validation scenarios.
     * @param {number} [start=3234] */
    async #findAvailablePort(start=3234) {
        let port = start;
        while (port < 65536) {
            if ((await testHostPort('localhost', port)).valid) {
                return port;
            }

            ++port;
        }

        throw new Error('Unable to find an available port for SSL config testing.');
    }

    /**
     * Plex-generated preview thumbnails need the data path, so a bad one should be flagged
     * at startup instead of thumbnails quietly failing later. */
    async badDataPathAtStartupIsInvalidTest() {
        const original = readFileSync(TestBase.testConfig, { encoding : 'utf-8' });
        const restart = async raw => {
            fs.writeFileSync(TestBase.testConfig, JSON.stringify(raw));
            await this.suspend();
            await this.resume();
        };

        try {
            for (const previewThumbnails of [true, false]) {
                const raw = JSON.parse(original);
                raw.dataPath = join(TestBase.root, 'missing-plex-data-path');
                raw.features = { ...raw.features, previewThumbnails : previewThumbnails, preciseThumbnails : false };
                await restart(raw);

                const expectedState = previewThumbnails ? ServerConfigState.Invalid : ServerConfigState.Valid;
                const config = await this.#getConfig();
                TestHelpers.verify(config.state === expectedState,
                    `Expected state=${expectedState} with previewThumbnails=${previewThumbnails}, found ${config.state}.`);
                TestHelpers.verify(config.dataPath.isValid === !previewThumbnails,
                    `Expected dataPath.isValid=${!previewThumbnails} with previewThumbnails=${previewThumbnails}, ` +
                    `found ${JSON.stringify(config.dataPath)}.`);
                if (previewThumbnails) {
                    TestHelpers.verify(GetServerState() === ServerState.RunningWithoutConfig,
                        `Expected server state=${ServerState.RunningWithoutConfig}, found ${GetServerState()}.`);
                }
            }
        } finally {
            await restart(JSON.parse(original));
        }
    }

    /**
     * With an explicit database path, a bad data path only matters for Plex-generated preview thumbnails,
     * so turning them off from the setup dialog should be enough to get past it, without fixing the path. */
    async badDataPathAtStartupCanBeIgnoredTest() {
        const original = readFileSync(TestBase.testConfig, { encoding : 'utf-8' });
        const badDataPath = join(TestBase.root, 'missing-plex-data-path');
        const restart = async raw => {
            fs.writeFileSync(TestBase.testConfig, JSON.stringify(raw));
            const warnsBefore = BaseLog.getHitCount(ConsoleLog.Level.Warn);
            await this.suspend();
            await this.resume();
            return BaseLog.getHitCount(ConsoleLog.Level.Warn) - warnsBefore;
        };

        try {
            const raw = JSON.parse(original);
            raw.dataPath = badDataPath;
            raw.features = { ...raw.features, previewThumbnails : false, preciseThumbnails : false };
            const baselineWarnings = await restart(raw);

            raw.features.previewThumbnails = true;
            const warnings = await restart(raw);
            TestHelpers.verify(warnings > baselineWarnings,
                `Expected a warning about the bad data path at startup, found ${warnings} (vs. ${baselineWarnings} without thumbnails).`);

            const config = await this.#getConfig();
            TestHelpers.verify(config.state === ServerConfigState.Invalid,
                `Expected state=${ServerConfigState.Invalid} with a bad data path, found ${config.state}.`);

            // Validating the setup values shouldn't throw, it should report the data path as invalid.
            const validated = await this.sendBody(PostCommands.ValidateConfig, { config : JSON.stringify(config) });
            TestHelpers.verify(validated?.dataPath?.isValid === false && !!validated.dataPath.invalidMessage,
                `Expected validate_config to flag the data path as invalid, found ${JSON.stringify(validated?.dataPath)}.`);

            // Plex-generated thumbnails still need the data path, so this shouldn't be saved.
            const rejected = await this.#setConfig(config);
            TestHelpers.verify(rejected?.success === false && rejected.message.indexOf(ServerSettings.DataPath) !== -1,
                `Expected set_config to reject the bad data path, found ${JSON.stringify(rejected)}.`);
            TestHelpers.verify(JSON.stringify(this.#readRawConfig()) === JSON.stringify(raw),
                'Expected the rejected config to leave the config file unchanged.');

            config.previewThumbnails.value = false;
            const result = await this.#setConfig(config);
            this.#verifySetConfigResponse(result, ServerConfigState.ReloadNeeded, 'disabling thumbnails with a bad data path');
            await this.#waitForRunningState();

            const updated = await this.#getConfig();
            TestHelpers.verify(updated.state === ServerConfigState.Valid,
                `Expected state=${ServerConfigState.Valid} after disabling thumbnails, found ${updated.state}.`);
            const saved = this.#readRawConfig();
            TestHelpers.verify(saved.features?.previewThumbnails === false && saved.dataPath === badDataPath,
                `Expected the config file to keep the data path and disable thumbnails, found ${JSON.stringify(saved)}.`);
        } finally {
            await restart(JSON.parse(original));
        }
    }

    /**
     * Validating a bad data path while the current config is fine shouldn't mark the config as invalid. */
    async validatingBadDataPathKeepsConfigValidTest() {
        const result = await this.#configValueTestResult(
            ServerSettings.DataPath, this.#testValue(join(TestBase.root, 'missing-plex-data-path'), join(TestBase.root, 'FakePlexData')));
        TestHelpers.verify(result?.isValid === false && !!result.invalidMessage,
            `Expected a missing data path to be invalid, found ${JSON.stringify(result)}.`);

        const config = await this.#getConfig();
        TestHelpers.verify(config.state === ServerConfigState.Valid,
            `Expected state=${ServerConfigState.Valid} after validating a bad data path, found ${config.state}.`);
    }

    /**
     * Trust proxy is only read when the HTTP server is created, so changing it needs a full restart. */
    async setConfigRestartsForTrustProxyTest() {
        const setTrustProxy = async (value, expectedState) => {
            const config = await this.#getConfig();
            config.trustProxy.value = value;
            const result = await this.#setConfig(config);
            this.#verifySetConfigResponse(result, expectedState, `trustProxy=${value}`);
            await this.#waitForRunningState();
        };

        const original = (await this.#getConfig()).trustProxy.value;
        try {
            await setTrustProxy(true, ServerConfigState.FullReloadNeeded);
            TestHelpers.verify(Config.trustProxy() === true,
                `Expected trustProxy=true after a restart, found ${Config.trustProxy()}.`);
            const raw = this.#readRawConfig();
            TestHelpers.verify(raw.authentication?.trustProxy === true,
                `Expected config file authentication.trustProxy=true, found ${raw.authentication?.trustProxy}.`);
        } finally {
            const config = await this.#getConfig();
            config.trustProxy.value = original;
            await this.#setConfig(config);
            await this.#waitForRunningState();
        }
    }

    /**
     * The username lives in auth.db, so it shouldn't be in config.json, even if an older config file has it. */
    async savedUsernameIsRemovedFromConfigTest() {
        const raw = this.#readRawConfig();
        raw.authentication = { ...raw.authentication, authUsername : 'StaleUser' };
        fs.writeFileSync(TestBase.testConfig, JSON.stringify(raw));
        await this.suspend();
        await this.resume();

        const config = await this.#getConfig();
        config.autoOpen.value = !config.autoOpen.value;
        const result = await this.#setConfig(config);
        this.#verifySetConfigResponse(result, ServerConfigState.Valid, 'autoOpen with a saved username');

        const saved = this.#readRawConfig();
        TestHelpers.verify(saved.features?.autoOpen === config.autoOpen.value,
            `Expected config file features.autoOpen=${config.autoOpen.value}, found ${saved.features?.autoOpen}.`);
        TestHelpers.verify(!Object.prototype.hasOwnProperty.call(saved.authentication ?? {}, 'authUsername')
            && !Object.prototype.hasOwnProperty.call(saved, 'authUsername'),
        `Expected the username to be removed from the config file, found ${JSON.stringify(saved)}.`);
    }

    /**
     * Neither checking whether a file looks like the Plex database nor failing to connect to it should leave it open. */
    async failedDatabaseValidationClosesDatabaseTest() {
        const databasePath = join(TestBase.root, 'notPlexDb.db');
        /** @type {{ [description: string]: () => void }} */
        const badDatabases = {
            'a file that is not a database' : () => fs.writeFileSync(databasePath, 'Not a database'),
            'a database without a tags table' : () => SqliteDatabase.OpenDatabase(databasePath, true /*allowCreate*/).close(),
            'a database without a marker tag' : () => {
                const db = SqliteDatabase.OpenDatabase(databasePath, true /*allowCreate*/);
                db.run('CREATE TABLE tags (id INTEGER PRIMARY KEY, tag_type INTEGER);');
                db.close();
            },
        };

        const openDatabase = SqliteDatabase.OpenDatabase;
        /** @type {{ closed: boolean }[]} */
        let opened = [];
        SqliteDatabase.OpenDatabase = (path, ...args) => {
            const db = openDatabase(path, ...args);
            if (path === databasePath) {
                const entry = { closed : false };
                opened.push(entry);
                const close = db.close.bind(db);
                db.close = () => { entry.closed = true; close(); };
            }

            return db;
        };

        const verifyClosed = context => {
            TestHelpers.verify(opened.length === 1, `Expected ${context} to open the database once, found ${opened.length}.`);
            TestHelpers.verify(opened[0].closed, `Expected ${context} to close the database.`);
            opened = [];
        };

        try {
            for (const [description, create] of Object.entries(badDatabases)) {
                fs.rmSync(databasePath, { force : true });
                create();
                opened = []; // Creating the database doesn't count.

                const result = await this.#configValueTestResult(ServerSettings.Database, this.#testValue(databasePath, null));
                TestHelpers.verify(result?.isValid === false, `Expected ${description} to be invalid, found ${JSON.stringify(result)}.`);
                verifyClosed(`validating ${description}`);

                await this.suspend();
                try {
                    using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
                    let threw = false;
                    try {
                        PlexQueryManager.CreateInstance(databasePath);
                    } catch {
                        threw = true;
                    }

                    TestHelpers.verify(threw, `Expected connecting to ${description} to fail.`);
                    verifyClosed(`connecting to ${description}`);
                } finally {
                    await this.resume();
                }
            }
        } finally {
            SqliteDatabase.OpenDatabase = openDatabase;
            fs.rmSync(databasePath, { force : true });
        }
    }
}
