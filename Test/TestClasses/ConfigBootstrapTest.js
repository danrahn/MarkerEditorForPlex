import { GetServerState, ServerState } from '../../Server/ServerState.js';
import { PostCommands } from '../../Shared/PostCommands.js';
import { ServerConfigState } from '../../Shared/ServerConfig.js';
import { writeFileSync } from 'fs';

import TestBase from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

class ConfigBootstrapTest extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.invalidConfigStartsRunningWithoutConfig,
            this.setConfigRecoversFromRunningWithoutConfig,
        ];
    }

    className() { return 'ConfigBootstrapTest'; }

    setupConfig() {
        writeFileSync(TestBase.testConfig, JSON.stringify({
            host : 'localhost',
            port : 3233,
            database : `${TestBase.root}/missing-plex-db.db`,
            logLevel : 'DarkError',
            features : {
                autoOpen : false,
                previewThumbnails : false,
                extendedMarkerStats : false,
            }
        }) + '\n', { encoding : 'utf-8' });
    }

    /**
     * Ensure an invalid startup config leaves the server running in config-only recovery mode. */
    async invalidConfigStartsRunningWithoutConfig() {
        TestHelpers.verify(GetServerState() === ServerState.RunningWithoutConfig,
            `Expected server state=${ServerState.RunningWithoutConfig}, found ${GetServerState()}.`);

        const config = await this.send(PostCommands.GetConfig);
        TestHelpers.verify(config.state === ServerConfigState.Invalid,
            `Expected get_config state=${ServerConfigState.Invalid}, found ${config.state}.`);
        TestHelpers.verify(config.database.isValid === false,
            `Expected invalid database setting, found ${JSON.stringify(config.database)}.`);
        TestHelpers.verify(config.database.invalidMessage === 'File does not exist',
            `Expected missing database message, found '${config.database.invalidMessage}'.`);
    }

    /**
     * Ensure set_config can recover a server that booted in RunningWithoutConfig. */
    async setConfigRecoversFromRunningWithoutConfig() {
        TestHelpers.verify(GetServerState() === ServerState.RunningWithoutConfig,
            `Expected server state=${ServerState.RunningWithoutConfig} before recovery, found ${GetServerState()}.`);

        const config = await this.send(PostCommands.GetConfig);
        config.database.value = TestBase.testDbPath;

        const result = await this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(config) });
        TestHelpers.verify(result?.success === true,
            `Expected set_config recovery to succeed, found ${JSON.stringify(result)}.`);
        TestHelpers.verify(result.config?.state === ServerConfigState.ReloadNeeded,
            `Expected set_config recovery state=${ServerConfigState.ReloadNeeded}, found ${result.config?.state}.`);

        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected server state=${ServerState.Running} after recovery, found ${GetServerState()}.`);

        const updated = await this.send(PostCommands.GetConfig);
        TestHelpers.verify(updated.state === ServerConfigState.Valid,
            `Expected recovered get_config state=${ServerConfigState.Valid}, found ${updated.state}.`);
        TestHelpers.verify(updated.database.value === TestBase.testDbPath,
            `Expected recovered database path='${TestBase.testDbPath}', found '${updated.database.value}'.`);

        const libraries = await this.send(PostCommands.GetLibraries);
        TestHelpers.verify(libraries instanceof Array && libraries.length === 2,
            `Expected get_sections to succeed after invalid-config recovery, found ${JSON.stringify(libraries)}.`);
    }
}

export default ConfigBootstrapTest;
