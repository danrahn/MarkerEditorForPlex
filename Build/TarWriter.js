import { readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { gzipSync } from 'zlib';
import { join } from 'path';

const BlockSize = 512;

/**
 * Write a number into a tar header field as zero-padded octal, followed by a NUL.
 * @param {Buffer} header
 * @param {number} offset
 * @param {number} length
 * @param {number} value */
function writeOctal(header, offset, length, value) {
    const octal = value.toString(8);
    if (octal.length > length - 1) {
        throw new Error(`Value ${value} does not fit in a ${length}-byte tar header field`);
    }

    header.write(octal.padStart(length - 1, '0') + '\0', offset, length, 'ascii');
}

/**
 * Split a path into ustar's name (100 bytes) and prefix (155 bytes) fields.
 * @param {string} path
 * @returns {{ name: string, prefix: string }} */
function splitPath(path) {
    if (Buffer.byteLength(path) <= 100) {
        return { name : path, prefix : '' };
    }

    // The prefix must end at a path separator, which is dropped from both fields.
    for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
        const prefix = path.substring(0, i);
        const name = path.substring(i + 1);
        if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) {
            return { name, prefix };
        }
    }

    throw new Error(`Path is too long for a ustar archive: ${path}`);
}

/**
 * Create a ustar header block.
 * @param {string} path The path inside the archive, '/'-separated. Directories end with '/'.
 * @param {number} mode
 * @param {number} size
 * @param {number} mtime Seconds since the epoch.
 * @param {boolean} isDirectory */
function createHeader(path, mode, size, mtime, isDirectory) {
    const header = Buffer.alloc(BlockSize);
    const { name, prefix } = splitPath(path);
    header.write(name, 0, 100, 'utf8');
    writeOctal(header, 100, 8, mode);
    writeOctal(header, 108, 8, 0); // uid
    writeOctal(header, 116, 8, 0); // gid
    writeOctal(header, 124, 12, size);
    writeOctal(header, 136, 12, mtime);
    header.write(' '.repeat(8), 148, 8, 'ascii'); // Checksum is computed with this field set to spaces.
    header.write(isDirectory ? '5' : '0', 156, 1, 'ascii');
    header.write('ustar\u000000', 257, 8, 'ascii');
    header.write(prefix, 345, 155, 'utf8');

    let checksum = 0;
    for (const byte of header) {
        checksum += byte;
    }

    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    return header;
}

/**
 * Write a gzipped tar archive with explicit file modes, independent of the host's file system.
 * Packing on Windows with the system tar marks every file as 0666, so a Linux or macOS
 * binary extracted from that archive can't be executed until the user runs chmod +x.
 * @param {string} outFile The archive to write.
 * @param {string} root The directory that entries are relative to.
 * @param {string[]} entries Files and directories (added recursively) to include, relative to root.
 * @param {Set<string>} executables Entries (relative to root, '/'-separated) to mark as 0755 instead of 0644. */
export function writeTarGz(outFile, root, entries, executables) {
    /** @type {Buffer[]} */
    const blocks = [];

    /** @param {string} relativePath */
    const addEntry = (relativePath) => {
        const fullPath = join(root, relativePath);
        const stats = statSync(fullPath);
        const mtime = Math.floor(stats.mtimeMs / 1000);
        if (stats.isDirectory()) {
            blocks.push(createHeader(relativePath + '/', 0o755, 0, mtime, true /*isDirectory*/));
            for (const child of readdirSync(fullPath).sort()) {
                addEntry(`${relativePath}/${child}`);
            }

            return;
        }

        if (!stats.isFile()) {
            throw new Error(`Unable to add "${fullPath}" to archive, it's not a regular file or directory`);
        }

        const data = readFileSync(fullPath);
        const mode = executables.has(relativePath) ? 0o755 : 0o644;
        blocks.push(createHeader(relativePath, mode, data.length, mtime, false /*isDirectory*/));
        blocks.push(data);
        const padding = (BlockSize - (data.length % BlockSize)) % BlockSize;
        if (padding > 0) {
            blocks.push(Buffer.alloc(padding));
        }
    };

    for (const entry of entries) {
        addEntry(entry);
    }

    // An archive ends with two zeroed blocks.
    blocks.push(Buffer.alloc(BlockSize * 2));
    writeFileSync(outFile, gzipSync(Buffer.concat(blocks)));
}
