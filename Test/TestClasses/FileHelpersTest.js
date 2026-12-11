import fs, {
    accessSync,
    chmodSync,
    constants,
    existsSync,
    linkSync,
    lstatSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { syncBuiltinESMExports } from 'module';
import { tmpdir } from 'os';

import TestBase from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { saveFile } from '../../Server/FileHelpers.js';

/** Contents of the file before it's saved. Longer than NewContents to verify that nothing's left over after overwriting it. */
const OldContents = JSON.stringify({ old : 'x'.repeat(200) });

/** Contents of the file after it's saved. */
const NewContents = JSON.stringify({ new : true });

/**
 * Tests that saving a file never loses what's already there. Everything is done in a temporary directory. */
export default class FileHelpersTest extends TestBase {
    /** @type {string} */
    #dir;

    /** @type {string} */
    #path;

    constructor() {
        super();
        this.requiresServer = false;
        this.testMethods = [
            this.saveNewFileTest,
            this.saveExistingFileTest,
            this.temporaryLockTest,
            this.diskErrorTest,
            this.renameNotPossibleTest,
            this.directoryNotWritableTest,
            this.failedOverwriteTest,
            this.staleTempFileTest,
            this.readOnlyFileTest,
            this.symlinkTest,
            this.brokenSymlinkTest,
            this.hardLinkTest,
            this.filePermissionsTest,
            this.fileOwnerTest,
            this.windowsPermissionsTest,
        ];
    }

    className() { return 'FileHelpersTest'; }

    testMethodSetup() {
        this.#dir = mkdtempSync(join(tmpdir(), 'MarkerEditorTest-'));
        this.#path = join(this.#dir, 'config.json');
        writeFileSync(this.#path, OldContents);
    }

    testMethodTeardown() {
        rmSync(this.#dir, { recursive : true });
    }

    saveNewFileTest() {
        rmSync(this.#path);
        const result = this.#save();
        this.#verifySaved(result);
        TestHelpers.verify(result.direct === 0, `Expected a new file to not be written to directly.`);
    }

    saveExistingFileTest() {
        const result = this.#save();
        this.#verifySaved(result);
        TestHelpers.verify(result.direct === 0 && result.renames === 1,
            `Expected the file to be replaced, found ${result.direct} direct writes and ${result.renames} renames.`);
    }

    /** Something else (e.g. antivirus) temporarily locking the file shouldn't prevent it from being saved. */
    temporaryLockTest() {
        for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
            writeFileSync(this.#path, OldContents);
            let failures = 2;
            const result = this.#save({
                renameSync : (original, ...args) => (failures-- > 0 ? this.#fail(code) : original(...args))
            });

            this.#verifySaved(result, code);
            TestHelpers.verify(result.renames === 3 && result.direct === 0,
                `Expected 3 attempts after ${code}, found ${result.renames} (and ${result.direct} direct writes).`);
        }
    }

    /** If the disk is full, the only thing that can be done is to leave the original file alone. */
    diskErrorTest() {
        for (const code of ['ENOSPC', 'EDQUOT', 'EIO']) {
            for (const method of ['openSync', 'writeFileSync', 'fsyncSync', 'renameSync']) {
                const result = this.#save({ [method] : (original, ...args) => {
                    if (method === 'writeFileSync') {
                        original(args[0], NewContents.substring(0, 5));
                    }

                    this.#fail(code);
                } });

                this.#verifyNotSaved(result, code, `${code} in ${method}`);
                TestHelpers.verify(result.waited === 0, `Expected ${code} in ${method} to not be retried.`);
            }
        }
    }

    /** Renaming might never work, e.g. EBUSY if only the config file is bind mounted in Docker. */
    renameNotPossibleTest() {
        for (const code of ['EBUSY', 'EPERM', 'EXDEV']) {
            writeFileSync(this.#path, OldContents);
            const result = this.#save({ renameSync : () => this.#fail(code) });
            this.#verifySaved(result, code);
            TestHelpers.verify(result.direct === 1, `Expected a single direct write after ${code}, found ${result.direct}.`);
            TestHelpers.verify(result.waited < 2000, `Expected a limited number of retries, waited ${result.waited}ms.`);
        }
    }

    /** The file can be writable even if the directory it's in is not. */
    directoryNotWritableTest() {
        for (const code of ['EACCES', 'EPERM', 'EROFS']) {
            writeFileSync(this.#path, OldContents);
            const result = this.#save({
                openSync : (original, path, ...args) => (path === this.#path ? original(path, ...args) : this.#fail(code))
            });

            this.#verifySaved(result, code);
        }
    }

    /** If we have no choice but to write to the file directly and that fails, we should put back what was there. */
    failedOverwriteTest() {
        let failed = false;
        const result = this.#save({
            renameSync : () => this.#fail('EXDEV'),
            writeFileSync : (original, file, contents) => {
                if (file === this.#path && !failed) {
                    failed = true;
                    original(file, contents.substring(0, 5));
                    this.#fail('ENOSPC');
                }

                original(file, contents);
            }
        });

        TestHelpers.verify(failed, `Expected the file to be written to directly.`);
        this.#verifyNotSaved(result, 'ENOSPC', 'a failed direct write', 2 /*direct*/);
    }

    /** A temporary file from a previous crash shouldn't affect saving, and similarly named files should be left alone. */
    staleTempFileTest() {
        let tempPath;
        this.#verifySaved(this.#save({ renameSync : (original, from, to) => {
            tempPath = from;
            original(from, to);
        } }));

        const otherFiles = ['config.json.tmp', 'config.json.bak', 'config.tmp'].map(file => join(this.#dir, file));
        for (const file of [tempPath, this.#path, ...otherFiles]) {
            writeFileSync(file, OldContents);
        }

        const result = this.#save();
        for (const file of otherFiles) {
            TestHelpers.verify(existsSync(file) && readFileSync(file).toString() === OldContents, `Expected ${file} to be left alone.`);
            rmSync(file, { force : true });
        }

        this.#verifySaved(result);
    }

    /** Files that couldn't be overwritten shouldn't be able to be replaced either. */
    readOnlyFileTest() {
        chmodSync(this.#path, 0o444);
        try {
            accessSync(this.#path, constants.W_OK);
            return; // E.g. running as root
        } catch { /* Expected */ }

        const result = this.#save();
        chmodSync(this.#path, 0o666);
        TestHelpers.verify(result.error, `Expected saving a read-only file to fail.`);
        this.#verifyNotSaved(result, result.error.code, 'saving a read-only file', 2 /*direct*/);
    }

    /** Symlinks should be preserved, and the file it points to should be updated. */
    symlinkTest() {
        const realPath = join(this.#dir, 'real.json');
        if (!this.#symlink(realPath)) {
            return;
        }

        writeFileSync(realPath, OldContents);
        const result = this.#save();
        TestHelpers.verify(lstatSync(this.#path).isSymbolicLink(), `Expected the symlink to not be replaced.`);
        this.#verifySaved(result, 'saving a symlink', ['config.json', 'real.json']);
        TestHelpers.verify(readFileSync(realPath).toString() === NewContents, `Expected the symlink's target to be updated.`);
        TestHelpers.verify(result.direct === 0, `Expected the symlink's target to not be written to directly.`);
    }

    /** A symlink that doesn't point to anything yet should be treated the same as one that does. */
    brokenSymlinkTest() {
        const realPath = join(this.#dir, 'real.json');
        if (!this.#symlink(realPath)) {
            return;
        }

        const result = this.#save();
        TestHelpers.verify(lstatSync(this.#path).isSymbolicLink(), `Expected the symlink to not be replaced.`);
        this.#verifySaved(result, 'saving a broken symlink', ['config.json', 'real.json']);
    }

    /** Hard links should continue to point to the same file. */
    hardLinkTest() {
        const linkPath = join(this.#dir, 'link.json');
        linkSync(this.#path, linkPath);
        this.#verifySaved(this.#save(), 'saving a hard link', ['config.json', 'link.json']);
        TestHelpers.verify(readFileSync(linkPath).toString() === NewContents, `Expected both links to be updated.`);
    }

    /** The temporary file can't be easier to access than the original, even before it replaces it. */
    filePermissionsTest() {
        if (process.platform === 'win32') {
            return;
        }

        for (const mode of [0o600, 0o640, 0o666]) {
            writeFileSync(this.#path, OldContents);
            chmodSync(this.#path, mode);
            let tempMode;
            const result = this.#save({ writeFileSync : (original, file, contents) => {
                tempMode = fs.fstatSync(file).mode & 0o777;
                original(file, contents);
            } });

            this.#verifySaved(result);
            const newMode = statSync(this.#path).mode & 0o777;
            TestHelpers.verify(tempMode === mode && newMode === mode,
                `Expected permissions to stay as ${mode.toString(8)}, found ${newMode.toString(8)} (temp file: ${tempMode.toString(8)}).`);
        }
    }

    /** If the file is owned by somebody else and we can't change the temporary file to match, it has to be written to directly. */
    fileOwnerTest() {
        for (const ignored of [false, true]) {
            writeFileSync(this.#path, OldContents);
            let attempts = 0;
            const result = this.#save({
                statSync : (original, ...args) => {
                    const stats = original(...args);
                    ++stats.uid;
                    return stats;
                },
                fchownSync : () => {
                    ++attempts;
                    return ignored || this.#fail('EPERM');
                },
            });

            this.#verifySaved(result);
            TestHelpers.verify(attempts === 1, `Expected an attempt to change the file's owner, found ${attempts}.`);
            TestHelpers.verify(result.renames === 0 && result.direct === 1, `Expected the file to be written to directly.`);
        }
    }

    /** Windows doesn't use file modes, so make sure we don't replace files that don't have the default permissions. */
    windowsPermissionsTest() {
        if (process.platform !== 'win32') {
            return;
        }

        const icacls = (...args) =>
            execFileSync(join(process.env.SystemRoot, 'System32', 'icacls.exe'), [this.#path, ...args]).toString();

        // Copy inherited permissions, so that it's the same set of permissions but none are inherited.
        TestHelpers.verify(icacls().includes('(I)'), 'Expected the file to have inherited permissions.');
        icacls('/inheritance:d');
        const before = icacls();
        TestHelpers.verify(!before.includes('(I)'), 'Expected the file to not have inherited permissions.');
        const result = this.#save();
        this.#verifySaved(result);
        TestHelpers.verify(icacls() === before, `Expected permissions to not change. Expected:\n${before}\nFound:\n${icacls()}`);
    }

    /**
     * Attempt to replace the file with a symlink.
     * @param {string} target
     * @returns {boolean} Whether a symlink was created. Creating them requires special permissions on Windows. */
    #symlink(target) {
        rmSync(this.#path);
        try {
            symlinkSync(target, this.#path, 'file');
            return true;
        } catch (err) {
            if (err.code !== 'EPERM') {
                throw err;
            }

            return false;
        }
    }

    /**
     * @param {string} code
     * @returns {never} */
    #fail(code) {
        throw Object.assign(new Error(`${code}: simulated failure`), { code });
    }

    /**
     * Save the test file, replacing the given fs methods.
     * @param {{ [method: string]: (original: Function, ...args: any[]) => any }} overrides */
    #save(overrides={}) {
        const result = { error : null, renames : 0, direct : 0, waited : 0 };
        const originals = {};

        // By default, do the normal thing but keep track of what we're doing.
        const methods = {
            renameSync : (original, ...args) => original(...args),
            writeFileSync : (original, ...args) => original(...args),
            ...overrides,
        };

        for (const [method, fn] of Object.entries(methods)) {
            const original = originals[method] = fs[method];
            fs[method] = (...args) => {
                result.renames += method === 'renameSync' ? 1 : 0;
                result.direct += method === 'writeFileSync' && typeof args[0] === 'string' ? 1 : 0;
                return fn(original, ...args);
            };
        }

        const { wait } = Atomics;
        Atomics.wait = (_array, _index, _value, timeout) => {
            result.waited += timeout;
            return 'timed-out';
        };

        // Update what saveFile sees when it imports these methods.
        syncBuiltinESMExports();
        try {
            saveFile(this.#path, NewContents);
        } catch (err) {
            result.error = err;
        } finally {
            Object.assign(fs, originals);
            syncBuiltinESMExports();
            Atomics.wait = wait;
        }

        return result;
    }

    /**
     * Verify that the file was saved, and that nothing was left behind.
     * @param {object} result
     * @param {string} context
     * @param {string[]} files */
    #verifySaved(result, context='saving', files=['config.json']) {
        TestHelpers.verify(!result.error, `Expected ${context} to succeed, found "${result.error?.message}".`);
        this.#verifyFiles(NewContents, context, files);
    }

    /**
     * Verify that the file wasn't saved, and still has its original contents.
     * @param {object} result
     * @param {string} code The expected error code
     * @param {string} context
     * @param {number} direct The expected number of direct writes. */
    #verifyNotSaved(result, code, context, direct=0) {
        TestHelpers.verify(result.error?.code === code, `Expected ${context} to fail with ${code}, found "${result.error?.message}".`);
        TestHelpers.verify(result.direct === direct, `Expected ${direct} direct writes after ${context}, found ${result.direct}.`);
        this.#verifyFiles(OldContents, context, ['config.json']);
    }

    /**
     * @param {string} contents
     * @param {string} context
     * @param {string[]} files */
    #verifyFiles(contents, context, files) {
        const found = readFileSync(this.#path).toString();
        TestHelpers.verify(found === contents, `Expected the file to contain '${contents}' after ${context}, found '${found}'.`);
        const foundFiles = readdirSync(this.#dir).sort();
        TestHelpers.verify(foundFiles.join() === files.join(), `Expected only [${files}] after ${context}, found [${foundFiles}].`);
    }
}
