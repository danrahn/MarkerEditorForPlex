import {
    accessSync,
    closeSync,
    constants,
    fchmodSync,
    fchownSync,
    fstatSync,
    fsyncSync,
    lstatSync,
    openSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync } from 'fs';
import { basename, dirname, join } from 'path';
import { execFileSync } from 'child_process';

import { ContextualLog } from '../Shared/ConsoleLog.js';

/** @typedef {!import('fs').Stats} Stats */

const Log = ContextualLog.Create('FileHelpers');

/**
 * Error codes that can indicate something else (e.g. antivirus or a search indexer) temporarily locked a file we want to replace.
 * @readonly */
const FileLockedErrors = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * How long to wait before each attempt to replace a locked file, in milliseconds. This blocks the server, so keep the total short.
 * @readonly */
const FileLockedRetryDelays = [10, 25, 50, 100, 200, 400];

/**
 * Error codes that indicate the disk itself can't be written to, in which case overwriting a file directly
 * would probably just destroy what's already there.
 * @readonly */
const DiskErrors = new Set(['ENOSPC', 'EDQUOT', 'EIO']);

/**
 * Replace a file with the given temporary file, retrying for a short time if something else is using it. Intentionally
 * synchronous, since callers rely on nothing else being able to run between changing their state and saving it.
 * @param {string} tempPath
 * @param {string} path
 * @throws {Error} If the file couldn't be replaced. The existing file won't have been changed. */
export function replaceFile(tempPath, path) {
    for (const delay of FileLockedRetryDelays) {
        try {
            renameSync(tempPath, path);
            return;
        } catch (err) {
            if (!FileLockedErrors.has(err.code)) {
                throw err;
            }

            Log.verbose(`Failed to replace ${basename(path)} (${err.code}), trying again in ${delay}ms.`);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
        }
    }

    // Last attempt. If it's still locked, let the caller deal with it.
    renameSync(tempPath, path);
}

/**
 * Save a file that may have been set up by the user, without losing its existing contents if something goes wrong.
 * If the file can't be safely replaced (e.g. it's bind mounted in Docker), it's overwritten directly.
 * @param {string} path
 * @param {string} contents
 * @throws {Error} If the file couldn't be saved. */
export function saveFile(path, contents) {
    try {
        saveWithRename(path, contents);
    } catch (err) {
        if (DiskErrors.has(err.code)) {
            throw err;
        }

        Log.verbose(`Unable to replace ${basename(path)} (${err.message}), overwriting it directly.`);
        overwriteFile(path, contents);
    }
}

/**
 * Save a file by writing to a temporary file that then replaces the original.
 * @param {string} path
 * @param {string} contents
 * @throws {Error} If the file couldn't be saved. The existing file won't have been changed. */
function saveWithRename(path, contents) {
    // Replace what a symlink points to, not the symlink itself. Throws if the link is broken.
    const exists = lstatSync(path, { throwIfNoEntry : false });
    const target = exists ? realpathSync(path) : path;
    const original = exists ? statSync(target) : null;
    if (original) {
        if (!original.isFile() || original.nlink > 1) {
            throw new Error('not a regular file with a single link');
        }

        // Renaming only needs access to the directory, so make sure we don't replace a read-only file.
        accessSync(target, constants.W_OK);
    }

    // Use a fixed name, so that if we crash before deleting it, it's cleaned up the next time we save.
    const tempPath = `${target}.marker-editor.tmp`;
    rmSync(tempPath, { force : true });
    try {
        writeTempFile(tempPath, contents, target, original);
        replaceFile(tempPath, target);
    } catch (err) {
        try {
            rmSync(tempPath, { force : true });
        } catch (rmErr) {
            Log.warn(rmErr.message, `Unable to delete temporary file "${tempPath}"`);
        }

        throw err;
    }
}

/**
 * @param {string} tempPath
 * @param {string} contents
 * @param {string} target The path of the file that will be replaced.
 * @param {Stats|null} original Details of the file that will be replaced, if it exists. */
function writeTempFile(tempPath, contents, target, original) {
    // Only let ourselves access the file until it has the right permissions.
    const fd = openSync(tempPath, 'wx', original ? 0o600 : 0o666);
    try {
        if (original) {
            copyPermissions(fd, tempPath, target, original);
        }

        writeFileSync(fd, contents);
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
}

/**
 * Ensure the given temporary file has the same owner and permissions as the file it will replace.
 * @param {number} fd File descriptor for the temporary file.
 * @param {string} tempPath
 * @param {string} target The path of the file that will be replaced.
 * @param {Stats} original Details of the file that will be replaced.
 * @throws {Error} If the owner and permissions can't be copied. */
function copyPermissions(fd, tempPath, target, original) {
    const sameOwner = stats => stats.uid === original.uid && stats.gid === original.gid;
    if (!sameOwner(fstatSync(fd))) {
        fchownSync(fd, original.uid, original.gid);
    }

    if (fstatSync(fd).mode !== original.mode) {
        fchmodSync(fd, original.mode & 0o7777);
    }

    // Some file systems silently ignore the changes above.
    const stats = fstatSync(fd);
    if (!sameOwner(stats) || stats.mode !== original.mode) {
        throw new Error('unable to copy file permissions');
    }

    // The above doesn't mean much on Windows. There's no easy way to copy its permissions, but we can make sure they match.
    if (process.platform === 'win32' && windowsPermissions(tempPath) !== windowsPermissions(target)) {
        throw new Error('file has custom permissions');
    }
}

/**
 * Retrieve a string representation of a file's access control list.
 * @param {string} path */
function windowsPermissions(path) {
    const icacls = join(process.env.SystemRoot, 'System32', 'icacls.exe');
    const name = basename(path);
    const output = execFileSync(icacls, [name], {
        cwd : dirname(path),
        encoding : 'latin1',
        stdio : ['ignore', 'pipe', 'ignore'],
        timeout : 5000,
        windowsHide : true,
    });

    // The first line starts with the file name, and the indentation of the rest depends on how long that name is.
    return output.slice(name.length).split('\n').map(line => line.trim()).join('\n');
}

/**
 * Overwrite a file in-place, attempting to restore the original contents if that fails.
 * @param {string} path
 * @param {string} contents */
function overwriteFile(path, contents) {
    let original = null;
    try {
        original = readFileSync(path);
    } catch (err) {
        Log.verbose(err.message, `Unable to read existing contents of ${basename(path)}`);
    }

    try {
        writeFileSync(path, contents);
    } catch (err) {
        if (original) {
            try {
                writeFileSync(path, original);
            } catch (restoreErr) {
                Log.verbose(restoreErr.message, `Unable to restore original contents of ${basename(path)}`);
            }
        }

        throw err;
    }
}
