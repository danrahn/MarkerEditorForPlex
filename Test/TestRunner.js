// Test dependencies
import TestBase from './TestBase.js';


// Server/Shared dependencies
import { ConsoleLog, ContextualLog } from '../Shared/ConsoleLog.js';
import { GetServerState, ServerState } from '../Server/ServerState.js';
import { getTestHarnessToken, TestHarnessHeader } from '../Server/CLIHandler.js';

import AuthTest from './TestClasses/AuthTest.js';
import BasicCRUD from './TestClasses/BasicCRUDTest.js';
import BulkAddTest from './TestClasses/BulkAddTest.js';
import BulkDeleteTest from './TestClasses/BulkDeleteTest.js';
import ChapterTest from './TestClasses/ChapterTest.js';
import ClientTests from './TestClasses/ClientTests.js';
import CLIHandlerTest from './TestClasses/CLIHandlerTest.js';
import ConfigBootstrapTest from './TestClasses/ConfigBootstrapTest.js';
import ConfigTest from './TestClasses/ConfigTest.js';
import DeleteAllTest from './TestClasses/DeleteAllTest.js';
import DetachedModeTest from './TestClasses/DetachedModeTest.js';
import ExtraDataTest from './TestClasses/ExtraDataTest.js';
import FileHelpersTest from './TestClasses/FileHelpersTest.js';
import ImageTest from './TestClasses/ImageTest.js';
import ImportExportTest from './TestClasses/ImportExportTest.js';
import LegacyStatsTest from './TestClasses/LegacyStatsTest.js';
import LifecycleTest from './TestClasses/LifecycleTest.js';
import MarkerCacheManagerTest from './TestClasses/MarkerCacheManagerTest.js';
import MarkerEditCacheTest from './TestClasses/MarkerEditCacheTest.js';
import MultipleMarkers from './TestClasses/MultipleMarkersTest.js';
import PurgeTest from './TestClasses/PurgeTest.js';
import QueryParseTest from './TestClasses/QueryParseTest.js';
import QueryTest from './TestClasses/QueryTest.js';
import ShiftTest from './TestClasses/ShiftTest.js';
import SingleMarkerResolveTest from './TestClasses/SingleMarkerResolveTest.js';
import SslConfigTest from './TestClasses/SslConfigTest.js';
import ThumbnailTest from './TestClasses/ThumbnailTest.js';
import TimeExpressionTest from './TestClasses/TimeExpressionTest.js';
import TransactionBuilderTest from './TestClasses/TransactionBuilderTest.js';


/**
 * This is a workaround for the global log level, since for tests
 * we want to suppress verbose/warning messages from the "real" log,
 * but give more information in tests. The real solution would be to
 * allow individual log level overrides.
 */
class CustomLogLevelLog extends ContextualLog {
    #logLevel;

    constructor(prefix) {
        super(prefix, true); // Force bypass create guard
        this.#logLevel = ConsoleLog.Level.Verbose;
    }

    setLevelOverride(level) { this.#logLevel = level; }
    tmi(obj, description, freeze) { this.#log(obj, description, freeze, super.tmi); }
    verbose(obj, description, freeze) { this.#log(obj, description, freeze, super.verbose); }
    info(obj, description, freeze) { this.#log(obj, description, freeze, super.info); }
    warn(obj, description, freeze) { this.#log(obj, description, freeze, super.warn); }
    error(obj, description, freeze) { this.#log(obj, description, freeze, super.error); }
    critical(obj, description, freeze) { this.#log(obj, description, freeze, super.critical); }
    formattedText(level, text, ...format) { this.#saveRestore(super.formattedText, level, text, ...format); }
    assert(condition, text) { this.#saveRestore(super.assert, condition, text); }

    #log(obj, description, freeze, fn) {
        this.#saveRestore(fn, obj, description, freeze);
    }

    #saveRestore(fn, ...args) {
        const lvlSav = this.getLevel();
        this.setLevel(this.#logLevel);
        fn.bind(this)(...args);
        this.setLevel(lvlSav);
    }
}

// Separate log for testing, since we want to suppress
// most server messages, but have more test details
const TestLog = new CustomLogLevelLog('TestRunner');
TestLog.setLevelOverride(ConsoleLog.Level.Verbose);
TestLog.setDarkConsole(1);

/**
 * Responsible for running all test classes, and smoothly shutting down the test server.
 */
class TestRunner {
    /** @type {{[className : string]: TestBase}} */
    static TestClasses = {
        BasicCRUD,
        MultipleMarkers,
        ImageTest,
        QueryTest,
        ShiftTest,
        SingleMarkerResolveTest,
        BulkDeleteTest,
        BulkAddTest,
        AuthTest,
        DeleteAllTest,
        ClientTests,
        CLIHandlerTest,
        DetachedModeTest,
        ExtraDataTest,
        FileHelpersTest,
        ImportExportTest,
        LegacyStatsTest,
        LifecycleTest,
        ChapterTest,
        ConfigBootstrapTest,
        ConfigTest,
        MarkerCacheManagerTest,
        MarkerEditCacheTest,
        PurgeTest,
        QueryParseTest,
        SslConfigTest,
        ThumbnailTest,
        TimeExpressionTest,
        TransactionBuilderTest,
    };

    constructor() {
        this.#setTestLog();
    }

    /**
     * Run all available test classes.
     * @returns {Promise<boolean>} Whether all tests passed. */
    async runAll() {
        TestLog.info(`Running all tests`);
        let needsShutdown = false;
        const totals = { success : 0, fail : 0 };
        for (const classDef of Object.values(TestRunner.TestClasses)) {
            /** @type {TestBase} */
            const testClass = new classDef();
            needsShutdown ||= testClass.requiresServer;
            const result = await testClass.runTests();
            totals.success += result.success;
            totals.fail += result.fail;
        }

        this.printResults(totals);
        if (needsShutdown) {
            await this.#shutdown();
        }

        return this.#allPassed(totals);
    }

    /**
     * Run a specific test class or, if provided, a specific method of a specific class.
     * @param {string} className
     * @param {string?} testMethods
     * @returns {Promise<boolean>} Whether all tests passed. */
    async runSpecific(className, testMethods) {
        TestLog.info(`Running ${className}${testMethods ? '::' + testMethods : ''}`);
        // Could do some manipulation to ignore casing, but require exact casing for now
        if (!TestRunner.TestClasses[className]) {
            throw new Error(`Test class ${className} not found. Make sure casing is correct.`);
        }

        /** @type {TestBase} */
        const testClass = new TestRunner.TestClasses[className]();
        const result = await testClass.runTests(testMethods?.split(';'));
        this.printResults(result);
        if (testClass.requiresServer) {
            await this.#shutdown();
        }

        return this.#allPassed(result);
    }

    /**
     * Whether the given results indicate success. Running nothing (e.g. a misspelled test method) is a failure.
     * @param {{ success : number, fail : number}} totals */
    #allPassed(totals) {
        return totals.fail === 0 && totals.success > 0;
    }

    /**
     * Print overall test run stats.
     * @param {{ success : number, fail : number}} totals */
    printResults(totals) {
        const logMethod = totals.fail > 0 ? TestLog.error : TestLog.info;
        logMethod.bind(TestLog)(`Ran ${totals.success + totals.fail} tests, ${totals.success} passed, ${totals.fail} failed.`);
    }

    /**
     * Shut down the test server if necessary. */
    #shutdown() {
        if (GetServerState() !== ServerState.ShuttingDown) {
            return fetch(
                `http://localhost:3233/shutdown`,
                {
                    method : 'POST',
                    headers : { accept : 'application/json', [TestHarnessHeader] : getTestHarnessToken() }
                }
            ).then(d => d.json()).then(async _ => {
                TestLog.info('Finished running tests, cleaning up and exiting process.');
                await TestBase.Cleanup();
            }).catch(err => {
                TestLog.error(err.message, `Trouble shutting down test server`);
            });
        }
    }

    /**
     * Sets the test log's log level, if provided in the command line. */
    #setTestLog() {
        const logInfoIndex = process.argv.indexOf('--test_log_level');
        if (logInfoIndex === -1 || process.argv.length <= logInfoIndex) {
            return;
        }

        TestLog.setFromString(process.argv[logInfoIndex + 1]);
    }
}

export { TestRunner, TestLog };
