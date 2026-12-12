import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { checkArgs } from '../../Server/CLIHandler.js';
import { ConsoleLog } from '../../Shared/ConsoleLog.js';

/** Thrown by the process.exit stub so checkArgs stops where it would have exited. */
class ExitCalled extends Error {
    /** @type {number} */
    exitCode;
    constructor(exitCode) {
        super(`process.exit(${exitCode})`);
        this.exitCode = exitCode;
    }
}

/**
 * Unit tests for command line argument parsing. These replace process.argv and process.exit
 * while parsing, so no server is needed. */
export default class CLIHandlerTest extends TestBase {
    constructor() {
        super();
        this.requiresServer = false;
        this.testMethods = [
            this.configOverrideUsesNextArgumentTest,
            this.trailingConfigOverrideAbortsTest,
            this.configOverrideFollowedByFlagAbortsTest,
        ];
    }

    className() { return 'CLIHandlerTest'; }

    /**
     * --config-override should use the argument that follows it. */
    configOverrideUsesNextArgumentTest() {
        const args = this.#parse(['--test', '--config-override', 'custom.json']);
        TestHelpers.verify(args.configOverride === 'custom.json',
            `Expected configOverride to be 'custom.json', found '${args.configOverride}'.`);
    }

    /**
     * --config-override without a value should abort instead of clearing the test config default. */
    trailingConfigOverrideAbortsTest() {
        this.#verifyAborts(['--test', '--config-override']);
    }

    /**
     * --config-override followed by another flag should abort instead of treating the flag as a file. */
    configOverrideFollowedByFlagAbortsTest() {
        this.#verifyAborts(['--config-override', '--test']);
    }

    /**
     * Verify that parsing the given arguments logs a critical error and exits with code 1.
     * @param {string[]} extraArgs */
    #verifyAborts(extraArgs) {
        let exitCode;
        let args;
        {
            using _expectCritical = new ExpectLog(ConsoleLog.Level.Critical, 1);
            try {
                args = this.#parse(extraArgs);
            } catch (err) {
                if (!(err instanceof ExitCalled)) {
                    throw err;
                }

                exitCode = err.exitCode;
            }
        }

        TestHelpers.verify(exitCode === 1,
            `Expected [${extraArgs.join(' ')}] to exit with code 1, but parsing returned configOverride='${args?.configOverride}'.`);
    }

    /**
     * Run checkArgs with the given arguments after the node executable and script path.
     * @param {string[]} extraArgs
     * @returns {import('../../Server/CLIHandler.js').CLIArguments} */
    #parse(extraArgs) {
        const { argv, exit } = process;
        process.argv = [argv[0], argv[1], ...extraArgs];
        process.exit = code => { throw new ExitCalled(code); };

        try {
            return checkArgs();
        } finally {
            process.argv = argv;
            process.exit = exit;
        }
    }
}
