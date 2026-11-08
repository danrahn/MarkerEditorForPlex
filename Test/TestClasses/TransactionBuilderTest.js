import SqliteDatabase from '../../Server/SqliteDatabase.js';
import TestBase from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';
import TransactionBuilder from '../../Server/TransactionBuilder.js';

/** @typedef {{ id : number, label : String, value : number }} TestTableRow */

/**
 * Unit tests for TransactionBuilder against an in-memory SQLite database.
 */
export default class TransactionBuilderTest extends TestBase {
    /** @type {SqliteDatabase} */
    #db;

    constructor() {
        super();
        this.requiresServer = false;
        this.testMethods = [
            this.emptyBuilderIsNoOp,
            this.singleStatementCommits,
            this.multipleStatementsCommitTogether,
            this.rollbackOnMidTransactionError,
            this.parametersWithQuotesAndNullsBindCorrectly,
            this.toStringContainsBeginAndCommit,
            this.statementCountReflectsAddedCommands,
            this.resetClearsCommands,
            this.repeatedStatementsAreCached,
        ];
    }

    className() { return 'TransactionBuilderTest'; }

    testMethodSetup() {
        this.#db = SqliteDatabase.OpenDatabase(':memory:', true /*allowCreate*/);
        this.#db.exec(`CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT, value INTEGER);`);
    }

    async testMethodTeardown() {
        this.#db?.close();
        this.#db = null;
        await super.testMethodTeardown();
    }

    /**
     * Calling exec() on an empty builder is a no-op (no BEGIN/COMMIT emitted). */
    emptyBuilderIsNoOp() {
        const txn = new TransactionBuilder(this.#db);
        TestHelpers.verify(txn.empty(), 'Expected newly constructed builder to be empty.');
        TestHelpers.verify(txn.statementCount() === 0, `Expected statementCount=0, found ${txn.statementCount()}.`);

        // Should not throw even when there is no active transaction.
        txn.exec();

        const rows = this.#db.all(`SELECT * FROM items;`);
        TestHelpers.verify(rows.length === 0, `Expected no rows after empty exec, found ${rows.length}.`);
    }

    /**
     * A single statement gets persisted after exec(). */
    singleStatementCommits() {
        const txn = new TransactionBuilder(this.#db);
        txn.addStatement(`INSERT INTO items (label, value) VALUES (?, ?)`, ['alpha', 1]);
        TestHelpers.verify(!txn.empty(), 'Expected builder to be non-empty after addStatement.');

        txn.exec();

        /** @type {TestTableRow[]} */
        const rows = this.#db.all(`SELECT label, value FROM items ORDER BY id;`);
        TestHelpers.verify(rows.length === 1, `Expected 1 row, found ${rows.length}.`);
        TestHelpers.verify(rows[0].label === 'alpha' && rows[0].value === 1,
            `Expected ['alpha', 1], found ${JSON.stringify(rows[0])}.`);
    }

    /**
     * Multiple statements in one transaction all commit together. */
    multipleStatementsCommitTogether() {
        const txn = new TransactionBuilder(this.#db);
        txn.addStatement(`INSERT INTO items (label, value) VALUES (?, ?)`, ['a', 10]);
        txn.addStatement(`INSERT INTO items (label, value) VALUES (?, ?)`, ['b', 20]);
        txn.addStatement(`INSERT INTO items (label, value) VALUES (?, ?)`, ['c', 30]);
        TestHelpers.verify(txn.statementCount() === 3,
            `Expected statementCount=3, found ${txn.statementCount()}.`);

        txn.exec();

        /** @type {TestTableRow[]} */
        const rows = this.#db.all(`SELECT label, value FROM items ORDER BY id;`);
        TestHelpers.verify(rows.length === 3, `Expected 3 rows, found ${rows.length}.`);
        TestHelpers.verify(rows[0].label === 'a' && rows[1].label === 'b' && rows[2].label === 'c',
            `Unexpected row order: ${JSON.stringify(rows)}.`);
    }

    /**
     * If a statement mid-transaction fails, prior statements in the same transaction are rolled back. */
    rollbackOnMidTransactionError() {
        // Pre-seed a row so we can verify it remains unchanged after a failed transaction.
        this.#db.run(`INSERT INTO items (id, label, value) VALUES (?, ?, ?);`, [1, 'seed', 0]);

        const txn = new TransactionBuilder(this.#db);
        txn.addStatement(`INSERT INTO items (label, value) VALUES (?, ?)`, ['will-rollback', 99]);
        // Second statement collides with the seed PK -> raises an error mid-transaction.
        txn.addStatement(`INSERT INTO items (id, label, value) VALUES (?, ?, ?)`, [1, 'collides', 99]);

        try {
            txn.exec();
            TestHelpers.verify(false, 'Expected exec() to throw on constraint violation, but it did not.');
        } catch (_err) { /* Expected error */ }

        /** @type {TestTableRow[]} */
        const rows = this.#db.all(`SELECT label, value FROM items ORDER BY id;`);
        TestHelpers.verify(rows.length === 1,
            `Expected only the seeded row after rollback, found ${rows.length}.`);
        TestHelpers.verify(rows[0].label === 'seed',
            `Expected seeded row to remain unchanged, found ${JSON.stringify(rows[0])}.`);
    }

    /**
     * Parameters with quotes/apostrophes and null bindings persist verbatim (no SQL injection/escaping bugs). */
    parametersWithQuotesAndNullsBindCorrectly() {
        const txn = new TransactionBuilder(this.#db);
        // Single quote in label - if naive escaping were used this would corrupt the SQL.
        txn.addStatement(`INSERT INTO items (label, value) VALUES (?, ?)`, [`it's a "test"`, 42]);
        // Null binding for the value column.
        txn.addStatement(`INSERT INTO items (label, value) VALUES (?, ?)`, ['nullValue', null]);

        txn.exec();

        /** @type {TestTableRow[]} */
        const rows = this.#db.all(`SELECT label, value FROM items ORDER BY id;`);
        TestHelpers.verify(rows.length === 2, `Expected 2 rows, found ${rows.length}.`);
        TestHelpers.verify(rows[0].label === `it's a "test"`,
            `Expected quoted label to round-trip, found ${JSON.stringify(rows[0].label)}.`);
        TestHelpers.verify(rows[0].value === 42, `Expected value=42, found ${rows[0].value}.`);
        TestHelpers.verify(rows[1].label === 'nullValue' && rows[1].value === null,
            `Expected null-value row, found ${JSON.stringify(rows[1])}.`);
    }

    /**
     * toString() emits BEGIN/COMMIT wrappers and each statement; parameter comments appear when parameters present. */
    toStringContainsBeginAndCommit() {
        const txn = new TransactionBuilder(this.#db);
        txn.addStatement(`UPDATE items SET value = 1`); // No parameters
        txn.addStatement(`UPDATE items SET label = ?`, ['x']); // With parameters

        const text = txn.toString();
        TestHelpers.verify(text.startsWith('BEGIN TRANSACTION;'),
            `Expected toString() to start with BEGIN TRANSACTION;, got: ${text.slice(0, 40)}...`);
        TestHelpers.verify(text.includes('COMMIT TRANSACTION;'),
            `Expected toString() to include COMMIT TRANSACTION; in: ${text}`);
        TestHelpers.verify(text.includes('UPDATE items SET value = 1;'),
            `Expected first statement to be present (with trailing semicolon) in: ${text}`);
        TestHelpers.verify(text.includes(`-- Parameters: ["x"]`),
            `Expected parameter comment for second statement in: ${text}`);

        // Re-invoking toString() returns the cached value (same string instance).
        const text2 = txn.toString();
        TestHelpers.verify(text === text2, 'Expected toString() to return cached value on second invocation.');
    }

    /**
     * statementCount() reflects each added command. */
    statementCountReflectsAddedCommands() {
        const txn = new TransactionBuilder(this.#db);
        TestHelpers.verify(txn.statementCount() === 0,
            `Expected statementCount=0 initially, found ${txn.statementCount()}.`);
        txn.addStatement(`SELECT 1`);
        txn.addStatement(`SELECT 2`);
        txn.addStatement(`SELECT 3`);
        TestHelpers.verify(txn.statementCount() === 3,
            `Expected statementCount=3 after 3 adds, found ${txn.statementCount()}.`);
    }

    /**
     * reset() clears commands and toString() cache. */
    resetClearsCommands() {
        const txn = new TransactionBuilder(this.#db);
        txn.addStatement(`INSERT INTO items (label, value) VALUES ('a', 1)`);
        // Prime the toString() cache.
        txn.toString();

        txn.reset();
        TestHelpers.verify(txn.empty(), 'Expected reset() to clear commands.');
        TestHelpers.verify(txn.statementCount() === 0,
            `Expected statementCount=0 after reset, found ${txn.statementCount()}.`);

        // toString() after reset should reflect the empty builder (BEGIN..COMMIT with no body).
        const text = txn.toString();
        TestHelpers.verify(text.startsWith('BEGIN TRANSACTION;') && text.includes('COMMIT TRANSACTION;'),
            `Expected wrapped empty transaction text after reset, got: ${text}`);
        TestHelpers.verify(!text.includes(`INSERT INTO items`),
            `Expected reset() to remove prior statements from toString(), got: ${text}`);
    }

    /**
     * Repeated identical statement strings reuse the prepared statement cache during exec(). Verifies behavior via
     * results (all rows present) rather than internals - the optimization should not change observable output. */
    repeatedStatementsAreCached() {
        const txn = new TransactionBuilder(this.#db);
        const stmt = `INSERT INTO items (label, value) VALUES (?, ?)`;
        for (let i = 0; i < 10; ++i) {
            txn.addStatement(stmt, [`row${i}`, i]);
        }

        txn.exec();

        /** @type {TestTableRow[]} */
        const rows = this.#db.all(`SELECT label, value FROM items ORDER BY value;`);
        TestHelpers.verify(rows.length === 10, `Expected 10 rows from cached-statement loop, found ${rows.length}.`);
        for (let i = 0; i < 10; ++i) {
            TestHelpers.verify(rows[i].label === `row${i}` && rows[i].value === i,
                `Row ${i} mismatch: ${JSON.stringify(rows[i])}.`);
        }
    }
}
