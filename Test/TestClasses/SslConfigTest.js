import { ConsoleLog } from '../../Shared/ConsoleLog.js';
import { PostCommands } from '../../Shared/PostCommands.js';

import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { Config } from '../../Server/Config/MarkerEditorConfig.js';
import SslConfig from '../../Server/Config/SslConfig.js';

/**
 * Tests around how "Force HTTPS" (sslOnly) interacts with HTTPS itself being unavailable.
 * The server for these tests is started with HTTPS disabled, but sslOnly still set, which
 * is the state the config is left in after turning off HTTPS that used to be forced.
 */
class SslConfigTest extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.forceHttpsIgnoredWhenHttpsDisabled,
            this.disabledHttpsKeepsSubSettings,
            this.forceHttpsStillAppliesWithBrokenCertificate,
        ];
    }

    className() { return 'SslConfigTest'; }

    setupConfig() {
        this.createConfig({
            ssl : {
                enabled : false,
                sslOnly : true,
            }
        });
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

        TestHelpers.verify(ssl.enabled.value() === false, 'Expected HTTPS to be disabled when the certificate is missing.');
        TestHelpers.verify(ssl.enabledInConfig === true, 'Expected to remember that HTTPS was enabled in the config.');
        TestHelpers.verify(ssl.sslOnly.value() === true, 'Expected sslOnly to remain set.');

        const disabled = new SslConfig({ enabled : false, sslOnly : true });
        TestHelpers.verify(disabled.enabledInConfig === false, 'Expected enabledInConfig to be false when HTTPS is off.');
    }
}

export default SslConfigTest;
