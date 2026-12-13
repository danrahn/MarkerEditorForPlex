import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { PassThrough, Writable } from 'stream';
import { inspect } from 'util';
import { join } from 'path';
import { tmpdir } from 'os';

import { BaseLog, ConsoleLog } from '../../Shared/ConsoleLog.js';
import { ServerConfigState, SslState } from '../../Shared/ServerConfig.js';
import { PostCommands } from '../../Shared/PostCommands.js';

import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { Config } from '../../Server/Config/MarkerEditorConfig.js';
import FirstRunConfig from '../../Server/Config/FirstRunConfig.js';
import SslConfig from '../../Server/Config/SslConfig.js';

/** @typedef {!import('/Shared/ServerConfig').SerializedConfig} SerializedConfig */

/** Passphrase for {@link TestPfx}. */
const TestPassphrase = 'throwaway-test-passphrase';

/** Self-signed certificate that was generated for (and is only used by) these tests. */
const TestPfx =
    'MIIELAIBAzCCA+IGCSqGSIb3DQEHAaCCA9MEggPPMIIDyzCCAnoGCSqGSIb3DQEHBqCCAmswggJnAgEAMIICYAYJKoZIhvcNAQcB' +
    'MF8GCSqGSIb3DQEFDTBSMDEGCSqGSIb3DQEFDDAkBBAUO0RyEwBozRfVlU3vus3lAgIIADAMBggqhkiG9w0CCQUAMB0GCWCGSAFl' +
    'AwQBKgQQ6OqBut+gvI1d6j5JnB1mL4CCAfDZY0Oy2jpP59GNhvBGH7uvIrWgTMmCHBRR+yaG4gM9VD5J1QeixG2PY39StP8zIiIC' +
    '8qDRgwL2H1J/xfqeG/ecexCsuIXMCaclpsCdOCF5wIwoeCpLL1ZV3PT+vdJJgJ9YQh5tYQcqe7B/3GlGZ1Fn2E8jTqfwIXOevyyV' +
    '2F1lZxF04t+Fyle+EDp73R67CtWUYTh/oRRsrTEKx60GoAWvtW8Re1PrVXhyDm8F/pfwO7TfvYR1nCDgRDyNVyWD0xjd/tN+4tjU' +
    'jbTB7eW0TFuU1eEO6qOltP9TFc4ht+2vNzPaXHecLSufI8fERp5KqeU5xQY259Te4S7X/dJaz5ioJiu+1PsoAM5JecoZets+6mPT' +
    'pEl+F0eJ50UghO8Hw++2ocKlJFLp+OLnnoXVQd1k1T3lOoDghV5/SQcutPgC65t9JHY72E8KO+qyV94Q48/rGGZA2p5WTVIBAtD0' +
    'gMMD5KWbt4BAy8aCqnWUhbYaF8D0pwKbpVlv9AJ04sKMua4Zj+P9+FJsAD92UUqvkotgFp/1EPLcDaOPIOoejT/d9mWIugrmt/+Z' +
    'roWgEAAicSgYDqsiQCExwa++5RMHVNmEiU8m3kpXm602yIxPJpHmUtgek8T0ujY5OwFdl8M66/JDsBkx2kZEvvbz5pDwOBxqMIIB' +
    'SQYJKoZIhvcNAQcBoIIBOgSCATYwggEyMIIBLgYLKoZIhvcNAQwKAQKggfcwgfQwXwYJKoZIhvcNAQUNMFIwMQYJKoZIhvcNAQUM' +
    'MCQEEIqEA+z5GGEQWtIaiboEG/0CAggAMAwGCCqGSIb3DQIJBQAwHQYJYIZIAWUDBAEqBBALGKh8Ajw3wqq8vhT6QqxMBIGQtKrI' +
    'y17gyWIZ5JgJ+7VDEc91LYtZLnTjtkjKR9c3En3mXNpPxOdGw+SzxRrw4AKzV/mjbyj3EBrqadTiQyLxzOpqFcHa3Uc5Gr/ggsVY' +
    'Qk+UnIRUA0PTf24z1p1eAZv18rHhR3haUoc6PHfPFE1pWdpZzafctk8PW0OahdnAXLHsaf3d+844v0ajR+XdHrDkMSUwIwYJKoZI' +
    'hvcNAQkVMRYEFGgLU4PriWAtn+S7iJd1aq/LgenTMEEwMTANBglghkgBZQMEAgEFAAQgPZPksMPVqfm6gPOkcA1Q8KzYgYGDQMRu' +
    'bhsKU+sgIEcECLdhhStC12DBAgIIAA==';

/** Where {@link TestPfx} is written to while a test is running. */
const TestPfxPath = join(tmpdir(), `MarkerEditorTest-${process.pid}.pfx`);

/** A PFX path that doesn't exist until a test "fixes" the certificate by writing {@link TestPfx} to it. */
const MissingPfxPath = join(tmpdir(), `MarkerEditorTest-${process.pid}-missing.pfx`);

/** Self-signed PEM certificate that was generated for (and is only used by) these tests. */
const TestPemCert = `-----BEGIN CERTIFICATE-----
MIIBkTCCATegAwIBAgIUEmvVC0FB8Os3j1WmnsPJbbSd76owCgYIKoZIzj0EAwIw
HTEbMBkGA1UEAwwSbWFya2VyLWVkaXRvci10ZXN0MCAXDTI2MTIxMTA1NDAxN1oY
DzIxMjYxMTE3MDU0MDE3WjAdMRswGQYDVQQDDBJtYXJrZXItZWRpdG9yLXRlc3Qw
WTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAS28rrs3PAgklh6XEAHLz/90VkjsKjD
/rybSORhRo0jeZm+fNsTQjBTMwokzESaAaGuaExMWZ5EGfHNwx1sDyOOo1MwUTAd
BgNVHQ4EFgQU+l0F68EZo8aN5jQIRpAcTC8szQMwHwYDVR0jBBgwFoAU+l0F68EZ
o8aN5jQIRpAcTC8szQMwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBF
AiEA5WUgtf6RtlYphjlzz1xG12pA++ATYmw+Abces8RgNx0CIBUHarirFUtM0PTX
OOaq+lIlyXboZe71xby458lu9c/J
-----END CERTIFICATE-----
`;

/** Private key for {@link TestPemCert}. */
const TestPemKey = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgXr9GC1OuoDsYXVZT
buywza3vsF2z/7JV1mSq8q/uRMyhRANCAAS28rrs3PAgklh6XEAHLz/90VkjsKjD
/rybSORhRo0jeZm+fNsTQjBTMwokzESaAaGuaExMWZ5EGfHNwx1sDyOO
-----END PRIVATE KEY-----
`;

/** Where {@link TestPemCert} and {@link TestPemKey} are written to while a test is running. */
const TestPemCertPath = join(tmpdir(), `MarkerEditorTest-${process.pid}-cert.pem`);
const TestPemKeyPath = join(tmpdir(), `MarkerEditorTest-${process.pid}-key.pem`);

/**
 * Tests around how "Force HTTPS" (sslOnly) interacts with HTTPS itself being unavailable.
 * The server for these tests is started with HTTPS disabled, but sslOnly still set, which
 * is the state the config is left in after turning off HTTPS that used to be forced.
 *
 * Also tests that the PFX passphrase saved in the config file is used, but never sent to the client or logged.
 */
class SslConfigTest extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.forceHttpsIgnoredWhenHttpsDisabled,
            this.disabledHttpsKeepsSubSettings,
            this.forceHttpsStillAppliesWithBrokenCertificate,
            this.validateConfigHidesSavedPassphrase,
            this.rejectedConfigHidesSavedPassphrase,
            this.emptyPassphraseKeepsSavedPassphrase,
            this.newPassphraseIsValidatedAndSaved,
            this.wrongPassphraseIsRejected,
            this.validatedConfigCanBeSaved,
            this.passphraseIsNotLogged,
            this.certTypeDetectedWhenOmitted,
            this.explicitCertTypeIsNotOverridden,
            this.detectedCertTypeIsKeptWhenSaving,
            this.passphraseChangeRequiresRestart,
            this.brokenCertificateKeepsHttpsInConfig,
            this.cliSetupSavesHttpsHostAndPort,
            this.invalidHttpsPortDisablesHttps,
        ];
    }

    className() { return 'SslConfigTest'; }

    setupConfig() {
        this.createConfig({
            ssl : {
                enabled : false,
                sslOnly : true,
                pfxPath : TestPfxPath,
                pfxPassphrase : TestPassphrase,
            }
        });
    }

    testMethodSetup() {
        writeFileSync(TestPfxPath, Buffer.from(TestPfx, 'base64'));
        writeFileSync(TestPemCertPath, TestPemCert);
        writeFileSync(TestPemKeyPath, TestPemKey);
    }

    /** Remove the test certificates, and undo any changes made to the config file. */
    testMethodTeardown() {
        for (const path of [TestPfxPath, MissingPfxPath, TestPemCertPath, TestPemKeyPath]) {
            rmSync(path, { force : true });
        }

        this.setupConfig();
    }

    /**
     * If HTTPS is turned off, the HTTP server must still be launched, even if sslOnly is set.
     * Otherwise nothing is listening, and the process just exits. */
    async forceHttpsIgnoredWhenHttpsDisabled() {
        TestHelpers.verify(!Config.useSsl(), 'Expected HTTPS to be disabled.');
        TestHelpers.verify(!Config.sslOnly(), 'Expected sslOnly to be ignored when HTTPS is disabled.');

        // The fact that we get a response at all means the HTTP server is up.
        const libraries = await this.send(PostCommands.GetLibraries);
        TestHelpers.verify(libraries instanceof Array && libraries.length > 0,
            `Expected the HTTP server to respond, found ${JSON.stringify(libraries)}.`);
    }

    /**
     * The saved value of sslOnly shouldn't be lost just because it currently doesn't apply. */
    async disabledHttpsKeepsSubSettings() {
        const config = await this.send(PostCommands.GetConfig);
        TestHelpers.verify(config.sslEnabled.value === false, `Expected sslEnabled to be false, found ${config.sslEnabled.value}`);
        TestHelpers.verify(config.sslOnly.value === true, `Expected sslOnly to still be true, found ${config.sslOnly.value}`);
    }

    /**
     * If the user asked for HTTPS only, but the certificate can't be used, HTTPS is disabled, but we
     * should still know that HTTPS was requested so the server doesn't quietly fall back to HTTP. */
    forceHttpsStillAppliesWithBrokenCertificate() {
        using _expectWarning = new ExpectLog(ConsoleLog.Level.Warn);
        const ssl = new SslConfig({
            enabled : true,
            sslOnly : true,
            certType : 'pem',
            pemCert : '/path/that/does/not/exist/cert.pem',
            pemKey : '/path/that/does/not/exist/key.pem',
        });

        TestHelpers.verify(ssl.active === false, 'Expected HTTPS to be disabled when the certificate is missing.');
        TestHelpers.verify(ssl.enabled.value() === true, 'Expected to remember that HTTPS was enabled in the config.');
        TestHelpers.verify(!ssl.enabled.valid() && ssl.enabled.message(), 'Expected enabled to say why HTTPS is disabled.');
        TestHelpers.verify(ssl.sslOnly.value() === true, 'Expected sslOnly to remain set.');

        const disabled = new SslConfig({ enabled : false, sslOnly : true });
        TestHelpers.verify(disabled.active === false && disabled.enabled.value() === false, 'Expected HTTPS to be off.');
    }

    /**
     * Validating a config can use the saved passphrase, but it can't be part of the response. */
    async validateConfigHidesSavedPassphrase() {
        for (const [sslEnabled, certType] of [[true, 'pfx'], [true, 'pem'], [false, 'pfx']]) {
            const config = await this.#getSslConfig(sslEnabled, certType);
            this.#verifyPassphraseHidden(config, 'get_config');
            const result = await this.#validateConfig(config);
            this.#verifyPassphraseHidden(result, `validate_config (sslEnabled=${sslEnabled}, certType=${certType})`);
            TestHelpers.verify(result.pfxPassphrase.isValid,
                `Expected an empty passphrase to be valid when one is already saved (sslEnabled=${sslEnabled}, certType=${certType}).`);
        }
    }

    /**
     * A config that can't be saved is returned to the client, but without the saved passphrase. */
    async rejectedConfigHidesSavedPassphrase() {
        for (const [sslEnabled, certType] of [[true, 'pfx'], [true, 'pem'], [false, 'pfx']]) {
            const config = await this.#getSslConfig(sslEnabled, certType);
            config.logLevel.value = 'NotALogLevel';
            const result = await this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(config) });
            TestHelpers.verify(result.success === false && result.message.includes('logLevel'),
                `Expected set_config to reject a bad logLevel, found success=${result.success}, message='${result.message}'.`);
            this.#verifyPassphraseHidden(result, `set_config (sslEnabled=${sslEnabled}, certType=${certType})`);
        }
    }

    /**
     * An empty passphrase means "don't change it", regardless of whether HTTPS is enabled. */
    async emptyPassphraseKeepsSavedPassphrase() {
        for (const sslEnabled of [true, false]) {
            const result = await Config.trySetConfig(await this.#getSslConfig(sslEnabled));
            TestHelpers.verify(result.success, `Expected config to be saved (sslEnabled=${sslEnabled}), found '${result.message}'.`);
            this.#verifyPassphraseHidden(result, `trySetConfig (sslEnabled=${sslEnabled})`);
            this.#verifySavedSsl(sslEnabled);
        }
    }

    /**
     * A passphrase entered by the user takes precedence over the one that's already saved. */
    async newPassphraseIsValidatedAndSaved() {
        // Start with the wrong passphrase saved, which the user is now trying to fix.
        const wrongPassphrase = 'not-the-passphrase';
        this.createConfig({ ssl : { enabled : false, pfxPath : TestPfxPath, pfxPassphrase : wrongPassphrase } });
        await this.suspend();
        await this.resume();

        const config = await this.#getSslConfig(true);
        let validated = await this.#validateConfig(config);
        TestHelpers.verify(!validated.pfxPassphrase.isValid, 'Expected the wrong saved passphrase to be invalid.');
        this.#verifyPassphraseHidden(validated, 'validate_config with the wrong saved passphrase', wrongPassphrase);

        config.pfxPassphrase.value = TestPassphrase;
        validated = await this.#validateConfig(config);
        TestHelpers.verify(validated.pfxPassphrase.isValid, 'Expected the new passphrase to be valid.');

        // The client saves whatever validate_config returns, so the new value can't be lost in between.
        const result = await Config.trySetConfig(validated);
        TestHelpers.verify(result.success, `Expected the new passphrase to be saved, found '${result.message}'.`);
        this.#verifyPassphraseHidden(result, 'trySetConfig with a new passphrase');
        this.#verifySavedSsl(true);
    }

    /**
     * The wrong passphrase should be rejected, even if the right one is already saved. */
    async wrongPassphraseIsRejected() {
        const config = await this.#getSslConfig(true);
        config.pfxPassphrase.value = 'not-the-passphrase';
        const validated = await this.#validateConfig(config);
        TestHelpers.verify(!validated.pfxPassphrase.isValid, 'Expected the wrong passphrase to be invalid.');
        this.#verifyPassphraseHidden(validated, 'validate_config with the wrong passphrase');

        const result = await this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(config) });
        TestHelpers.verify(result.success === false && result.message.includes('pfxPassphrase'),
            `Expected set_config to reject the wrong passphrase, found success=${result.success}, message='${result.message}'.`);
        this.#verifyPassphraseHidden(result, 'set_config with the wrong passphrase');
    }

    /**
     * The client saves whatever validate_config returns, so hiding the saved passphrase can't overwrite it. */
    async validatedConfigCanBeSaved() {
        const result = await Config.trySetConfig(await this.#validateConfig(await this.#getSslConfig(true)));
        TestHelpers.verify(result.success, `Expected a validated config to be saved, found '${result.message}'.`);
        this.#verifySavedSsl(true);
    }

    /**
     * The passphrase shouldn't be logged when loading, validating, or saving the config, regardless of log level. */
    async passphraseIsNotLogged() {
        const config = await this.#getSslConfig(true);
        config.pfxPassphrase.value = TestPassphrase;

        const load = await this.#captureLogs(() => {
            new SslConfig({ pfxPassphrase : TestPassphrase });
            new SslConfig({ pfxPassphrase : 8675309 }); // Coerced
            new SslConfig({ pfxPassphrase : [TestPassphrase] }); // Can't be coerced
        });
        const validate = await this.#captureLogs(() => this.#validateConfig(config));
        const save = await this.#captureLogs(async () => {
            // With HTTPS off, the saved passphrase is kept
            config.sslEnabled.value = false;
            const result = await Config.trySetConfig(config);
            TestHelpers.verify(result.success, `Expected config to be saved, found '${result.message}'.`);
        });

        for (const [context, logs, marker] of [
            ['load', load, 'pfxPassphrase'],
            ['validate', validate, 'pfxPassphrase'],
            ['save', save, 'Setting new Config'],
        ]) {
            TestHelpers.verify(logs.includes(marker), `Expected to capture logs containing '${marker}' during ${context}.`);
            for (const secret of [TestPassphrase, '8675309']) {
                TestHelpers.verify(!logs.includes(secret), `Expected passphrase to be hidden from logs during ${context}.`);
            }
        }

        // Hiding the passphrase from logs shouldn't affect what's saved.
        this.#verifySavedSsl(false);
    }

    /**
     * If certType isn't in the config file, use whichever certificate is set, preferring PFX. */
    certTypeDetectedWhenOmitted() {
        const pfx = { pfxPath : TestPfxPath, pfxPassphrase : TestPassphrase };
        const pem = { pemCert : TestPemCertPath, pemKey : TestPemKeyPath };
        for (const [name, certs, expectedType] of [
            ['PEM only', pem, 'pem'],
            ['PFX only', pfx, 'pfx'],
            ['PEM and PFX', { ...pem, ...pfx }, 'pfx'],
            ['PEM and PFX without a passphrase', { ...pem, pfxPath : TestPfxPath }, 'pem'],
        ]) {
            const ssl = new SslConfig({ enabled : true, ...certs });
            this.#verifyCertType(ssl, true, expectedType, name);
            TestHelpers.verify(!!ssl.sslKeys().pfx === (expectedType === 'pfx'), `Expected sslKeys to use ${expectedType} with ${name}.`);

            // Should still be detected when HTTPS is off, since that's what the client shows (and saves).
            this.#verifyCertType(new SslConfig({ enabled : false, ...certs }), false, expectedType, `${name}, HTTPS off`);
        }

        using _expectWarning = new ExpectLog(ConsoleLog.Level.Warn);
        this.#verifyCertType(new SslConfig({ enabled : true }), false, 'pfx', 'no certificates');
    }

    /**
     * If certType is in the config file, use it, even if its certificate isn't set and the other one is. */
    explicitCertTypeIsNotOverridden() {
        const pfx = { pfxPath : TestPfxPath, pfxPassphrase : TestPassphrase };
        const pem = { pemCert : TestPemCertPath, pemKey : TestPemKeyPath };
        for (const certType of ['pfx', 'pem']) {
            const ssl = new SslConfig({ enabled : true, certType : certType, ...pfx, ...pem });
            this.#verifyCertType(ssl, true, certType, `PEM and PFX, certType=${certType}`);
        }

        using _expectWarning = new ExpectLog(ConsoleLog.Level.Warn);
        this.#verifyCertType(new SslConfig({ enabled : true, certType : 'pfx', ...pem }), false, 'pfx', 'PEM only, certType=pfx');
        this.#verifyCertType(new SslConfig({ enabled : true, certType : 'pem', ...pfx }), false, 'pem', 'PFX only, certType=pem');
    }

    /**
     * A detected certType is what the client sees, isn't seen as a change, and is what's used when saving other settings. */
    async detectedCertTypeIsKeptWhenSaving() {
        this.createConfig({ ssl : { enabled : false, pemCert : TestPemCertPath, pemKey : TestPemKeyPath } });
        await this.suspend();
        await this.resume();

        const config = await this.send(PostCommands.GetConfig);
        TestHelpers.verify(config.certType.value === 'pem', `Expected get_config certType='pem', found '${config.certType.value}'.`);

        config.sslEnabled.value = true;
        const validated = await this.#validateConfig(config);
        TestHelpers.verify(validated.certType.isValid && validated.certType.unchanged,
            `Expected certType to be valid and unchanged, found ${JSON.stringify(validated.certType)}.`);
        TestHelpers.verify(validated.pemCert.isValid && validated.pemKey.isValid, 'Expected PEM certificate to be valid.');

        config.sslEnabled.value = false;
        config.autoOpen.value = true;
        const result = await Config.trySetConfig(config);
        TestHelpers.verify(result.success, `Expected config to be saved, found '${result.message}'.`);
        const { ssl } = JSON.parse(readFileSync(TestBase.testConfig).toString());
        TestHelpers.verify(ssl.certType === 'pem', `Expected saved ssl.certType='pem', found '${ssl.certType}'.`);
    }

    /**
     * The running HTTPS server keeps using the passphrase it started with, so changing only the passphrase
     * requires a restart. Entering the saved passphrase again, or leaving it empty, isn't a change. */
    async passphraseChangeRequiresRestart() {
        const saveWithHttps = async passphrase => {
            // Pretend HTTPS is already running, so the passphrase is the only thing that can change.
            Config.useSsl = () => true;
            try {
                const config = await this.#getSslConfig(true);
                config.pfxPassphrase.value = passphrase;
                return await Config.trySetConfig(config);
            } finally {
                delete Config.useSsl;
            }
        };

        for (const passphrase of ['', TestPassphrase]) {
            const result = await saveWithHttps(passphrase);
            TestHelpers.verify(result.success, `Expected config to be saved, found '${result.message}'.`);
            TestHelpers.verify(result.config.state === ServerConfigState.Valid,
                `Expected passphrase '${passphrase}' to not require a restart, found state ${result.config.state}.`);
        }

        // Start with the wrong passphrase saved, which the user is now trying to fix.
        this.createConfig({ ssl : { enabled : false, pfxPath : TestPfxPath, pfxPassphrase : 'not-the-passphrase' } });
        await this.suspend();
        await this.resume();

        const result = await saveWithHttps(TestPassphrase);
        TestHelpers.verify(result.success, `Expected the new passphrase to be saved, found '${result.message}'.`);
        TestHelpers.verify(result.config.state === ServerConfigState.FullReloadNeeded,
            `Expected a new passphrase to require a restart, found state ${result.config.state}.`);
        this.#verifySavedSsl(true);
    }

    /**
     * A certificate problem at startup means HTTPS can't run, but that shouldn't be saved to config.json
     * when other settings are changed. Once the certificate is fixed, HTTPS should come back. */
    async brokenCertificateKeepsHttpsInConfig() {
        this.createConfig({ ssl : { enabled : true, pfxPath : MissingPfxPath, pfxPassphrase : TestPassphrase } });
        {
            using _expectWarning = new ExpectLog(ConsoleLog.Level.Warn);
            await this.suspend();
            await this.resume();
        }

        TestHelpers.verify(!Config.useSsl(), 'Expected HTTPS to not be running with a missing certificate.');
        TestHelpers.verify(Config.sslState() === SslState.Disabled, `Expected sslState to be Disabled, found ${Config.sslState()}.`);

        // Change an unrelated setting, sending back everything else as get_config returned it, like the client does.
        const config = await this.send(PostCommands.GetConfig);
        config.autoOpen.value = true;
        await Config.trySetConfig(config);
        let { ssl } = JSON.parse(readFileSync(TestBase.testConfig).toString());
        TestHelpers.verify(ssl.enabled === true, `Expected saved ssl.enabled to stay true, found ${ssl.enabled}.`);

        // The client should know that HTTPS is still enabled, and why it isn't running.
        TestHelpers.verify(config.sslEnabled.value === true, `Expected sslEnabled to be true, found ${config.sslEnabled.value}.`);
        TestHelpers.verify(config.sslEnabled.isValid === false && config.sslEnabled.invalidMessage,
            `Expected sslEnabled to be invalid with a message, found ${JSON.stringify(config.sslEnabled)}.`);

        // Once the certificate is fixed, saving works, and the restart it requires brings HTTPS back.
        writeFileSync(MissingPfxPath, Buffer.from(TestPfx, 'base64'));
        const result = await Config.trySetConfig(config);
        TestHelpers.verify(result.success, `Expected config to be saved with a fixed certificate, found '${result.message}'.`);
        TestHelpers.verify(result.config.state === ServerConfigState.FullReloadNeeded,
            `Expected a fixed certificate to require a restart, found state ${result.config.state}.`);
        ({ ssl } = JSON.parse(readFileSync(TestBase.testConfig).toString()));
        TestHelpers.verify(ssl.enabled === true, `Expected saved ssl.enabled=true, found ${ssl.enabled}.`);
        const restarted = new SslConfig(ssl);
        TestHelpers.verify(restarted.active && restarted.enabled.valid(), 'Expected HTTPS to be enabled after a restart.');
    }

    /**
     * The HTTPS host and port chosen during CLI setup should be saved where they'll be read. */
    async cliSetupSavesHttpsHostAndPort() {
        for (const [sslOnly, host, port] of [[false, 'localhost', 3241], [true, '127.0.0.1', 3240]]) {
            const config = await this.#runCliSetup({
                'Do you want to enable secure (HTTPS)' : 'y',
                'Force secure connections' : sslOnly ? 'y' : 'n',
                'Editor host' : '127.0.0.1',
                'Editor port' : '3240',
                'HTTPS host' : 'localhost',
                'HTTPS port' : '3241',
                'Path to PKCS#12 certificate file' : TestPfxPath,
                'Certificate passphrase' : TestPassphrase,
                'Do you want to view preview thumbnails' : 'n',
            });

            const ssl = new SslConfig(config.ssl);
            TestHelpers.verify(ssl.sslHost.value() === host && ssl.sslPort.value() === port,
                `Expected HTTPS on ${host}:${port} (sslOnly=${sslOnly}), found ${ssl.sslHost.value()}:${ssl.sslPort.value()}.`);
            TestHelpers.verify(ssl.sslOnly.value() === sslOnly, `Expected sslOnly=${sslOnly}, found ${ssl.sslOnly.value()}.`);
            TestHelpers.verify(ssl.active, `Expected HTTPS to be enabled after CLI setup (sslOnly=${sslOnly}).`);
        }
    }

    /**
     * An out-of-range HTTPS port in config.json shouldn't be passed to listen(), which would either throw
     * or pick a random port. HTTPS should stay off, and the port should be marked invalid with a reason. */
    invalidHttpsPortDisablesHttps() {
        for (const sslPort of [0, -1, 70000, 3241.5]) {
            using _expectWarning = new ExpectLog(ConsoleLog.Level.Warn);
            const ssl = new SslConfig({ enabled : true, sslPort : sslPort, pfxPath : TestPfxPath, pfxPassphrase : TestPassphrase });
            TestHelpers.verify(!ssl.active, `Expected HTTPS to be disabled with sslPort=${sslPort}.`);
            TestHelpers.verify(ssl.enabled.value() === true, `Expected to remember that HTTPS was enabled (sslPort=${sslPort}).`);
            TestHelpers.verify(!ssl.sslPort.valid() && ssl.sslPort.message(),
                `Expected sslPort=${sslPort} to be invalid with a message.`);
            TestHelpers.verify(!ssl.enabled.valid() && ssl.enabled.message(),
                `Expected enabled to say why HTTPS is disabled (sslPort=${sslPort}).`);
        }

        const valid = new SslConfig({ enabled : true, sslPort : 3241, pfxPath : TestPfxPath, pfxPassphrase : TestPassphrase });
        TestHelpers.verify(valid.active && valid.sslPort.valid(), 'Expected HTTPS to be enabled with a valid port.');

        // The port doesn't matter if HTTPS is off.
        const disabled = new SslConfig({ enabled : false, sslPort : 70000 });
        TestHelpers.verify(!disabled.active && disabled.enabled.valid(), 'Expected an unused HTTPS port to be ignored.');
    }

    /**
     * Run through CLI setup with a temporary data root.
     * @param {{ [prompt: string]: string }} answers Answers to prompts that start with the given text.
     *                                               Anything else uses the default value.
     * @returns {Promise<any>} The config that was written to disk. */
    async #runCliSetup(answers) {
        const dataRoot = mkdtempSync(join(tmpdir(), 'MarkerEditorTest-'));
        const stdin = Object.getOwnPropertyDescriptor(process, 'stdin');
        const stdout = Object.getOwnPropertyDescriptor(process, 'stdout');
        const isDocker = process.env.IS_DOCKER;
        const consoleLog = console.log;

        const input = new PassThrough();
        const output = new Writable({
            write(chunk, _encoding, callback) {
                callback();
                const prompt = chunk.toString().trim();
                if (/^\**$/.test(prompt)) {
                    return; // Not a prompt (e.g. masked input)
                }

                const answer = Object.entries(answers).find(([question]) => prompt.startsWith(question))?.[1] ?? '';
                setImmediate(() => input.write(answer + '\n'));
            }
        });

        try {
            Object.defineProperty(process, 'stdin', { configurable : true, value : input });
            Object.defineProperty(process, 'stdout', { configurable : true, value : output });
            process.env.IS_DOCKER = '1'; // Avoids having to answer questions about local paths.
            console.log = () => {};

            await FirstRunConfig(dataRoot, true /*forceCli*/);
            return JSON.parse(readFileSync(join(dataRoot, 'config.json')));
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

    /**
     * @param {SslConfig} ssl
     * @param {boolean} enabled Whether HTTPS is expected to be enabled.
     * @param {'pfx'|'pem'} certType
     * @param {string} context */
    #verifyCertType(ssl, enabled, certType, context) {
        TestHelpers.verify(ssl.active === enabled, `Expected HTTPS enabled=${enabled} with ${context}.`);
        TestHelpers.verify(ssl.certType.value() === certType,
            `Expected certType='${certType}' with ${context}, found '${ssl.certType.value()}'.`);
    }

    /**
     * Retrieve everything that's logged while running the given function, with all logging enabled.
     * @param {() => any} fn
     * @returns {Promise<string>} */
    async #captureLogs(fn) {
        // The log used by tests discards everything, so temporarily override its methods.
        const methods = ['tmi', 'verbose', 'info', 'warn', 'error', 'critical'];
        const logs = [];
        const capture = (obj, description) => { logs.push(`${description}: ${inspect(obj, { depth : null })}`); };

        try {
            BaseLog.getLevel = () => ConsoleLog.Level.TMI;
            for (const method of methods) {
                BaseLog[method] = capture;
            }

            await fn();
        } finally {
            for (const method of [...methods, 'getLevel']) {
                delete BaseLog[method];
            }
        }

        return logs.join('\n');
    }

    /**
     * Retrieve the current config as the client sees it, with the given HTTPS settings applied.
     * @param {boolean} sslEnabled
     * @param {'pfx'|'pem'} certType
     * @returns {Promise<SerializedConfig>} */
    async #getSslConfig(sslEnabled, certType='pfx') {
        const config = await this.send(PostCommands.GetConfig);
        config.sslEnabled.value = sslEnabled;
        config.sslOnly.value = false;
        config.certType.value = certType;
        return config;
    }

    /**
     * @param {SerializedConfig} config
     * @returns {Promise<SerializedConfig>} */
    #validateConfig(config) {
        return this.sendBody(PostCommands.ValidateConfig, { config : JSON.stringify(config) });
    }

    /**
     * Verify that the saved passphrase isn't anywhere in the given response.
     * @param {object} response
     * @param {string} context
     * @param {string} [passphrase] */
    #verifyPassphraseHidden(response, context, passphrase=TestPassphrase) {
        const config = response.config || response;
        TestHelpers.verify(config.pfxPassphrase, `Expected ${context} to return a config, found ${JSON.stringify(response)}.`);
        TestHelpers.verify(!JSON.stringify(response).includes(passphrase), `Expected ${context} to hide the saved PFX passphrase.`);
    }

    /**
     * Verify that the config file has the right HTTPS settings, including the right passphrase.
     * @param {boolean} enabled */
    #verifySavedSsl(enabled) {
        const ssl = JSON.parse(readFileSync(TestBase.testConfig).toString()).ssl;
        TestHelpers.verify(ssl.enabled === enabled, `Expected saved ssl.enabled=${enabled}, found ${ssl.enabled}.`);
        TestHelpers.verify(ssl.pfxPassphrase === TestPassphrase,
            `Expected saved ssl.pfxPassphrase='${TestPassphrase}', found '${ssl.pfxPassphrase}'.`);
    }
}

export default SslConfigTest;
