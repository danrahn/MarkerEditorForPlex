import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { homedir } from 'os';
import { join } from 'path';

/*
 * Post-processing for macOS SEA binaries.
 *
 * pkg injects the SEA blob with postject, which uses LIEF to add a NODE_SEA segment. That needs
 * 152 bytes for a new load command. The arm64 Node binaries have plenty of room between the end
 * of the load commands and the first section, but the x64 binaries only have 112 bytes. When the
 * command doesn't fit, LIEF inserts 0x4000 bytes after the load commands and moves everything
 * that follows (all code and data) up by 0x4000. It patches most of what refers to the old
 * addresses, but not everything:
 *
 *  - __DATA,__thread_bss keeps its old address, so the thread-local template is no longer
 *    contiguous and dyld refuses to launch the binary ("unsupported thread-local, larger than 4GB").
 *  - __TEXT,__init_offsets (offsets of the static initializers from the start of the image) isn't
 *    adjusted, so dyld calls into the wrong code at startup and the process crashes.
 *  - __TEXT,__unwind_info (function offsets from the start of the image) isn't adjusted either.
 *  - Code that refers to the Mach-O header relative to itself (every __cxa_atexit registration
 *    passes &__dso_handle) can't be adjusted at all, since the header stays put while the code moves.
 *
 * The last one means the moved image can't be fully repaired after the fact, so we avoid the move
 * instead: if pkg's output is damaged, take the untouched Node binary pkg used, make room in its
 * header by dropping load commands nothing needs at runtime, and add the NODE_SEA segment ourselves
 * without moving any code or data. Binaries LIEF didn't have to rearrange (arm64) are left alone.
 *
 * In all cases the result is validated, and the build fails if it still isn't a layout that can run. */

const MH_MAGIC_64 = 0xfeedfacf;
const MACH_HEADER_64_SIZE = 32;
const SEGMENT_COMMAND_64_SIZE = 72;
const SECTION_64_SIZE = 80;
const LINKEDIT_DATA_COMMAND_SIZE = 16;

const LC_REQ_DYLD = 0x80000000;
const LC_SYMTAB = 0x2;
const LC_DYSYMTAB = 0xb;
const LC_LOAD_DYLIB = 0xc;
const LC_LOAD_DYLINKER = 0xe;
const LC_LOAD_WEAK_DYLIB = (0x18 | LC_REQ_DYLD) >>> 0;
const LC_SEGMENT_64 = 0x19;
const LC_UUID = 0x1b;
const LC_RPATH = (0x1c | LC_REQ_DYLD) >>> 0;
const LC_CODE_SIGNATURE = 0x1d;
const LC_DYLD_INFO = 0x22;
const LC_DYLD_INFO_ONLY = (0x22 | LC_REQ_DYLD) >>> 0;
const LC_VERSION_MIN_MACOSX = 0x24;
const LC_FUNCTION_STARTS = 0x26;
const LC_DYLD_ENVIRONMENT = 0x27;
const LC_MAIN = (0x28 | LC_REQ_DYLD) >>> 0;
const LC_DATA_IN_CODE = 0x29;
const LC_SOURCE_VERSION = 0x2a;
const LC_BUILD_VERSION = 0x32;
const LC_DYLD_EXPORTS_TRIE = (0x33 | LC_REQ_DYLD) >>> 0;
const LC_DYLD_CHAINED_FIXUPS = (0x34 | LC_REQ_DYLD) >>> 0;

/**
 * Load commands that point into __LINKEDIT, and where in the command those file offsets are.
 * @type {Map<number, number[]>} */
const LinkeditOffsetFields = new Map([
    [LC_SYMTAB, [8, 16]], // symoff, stroff
    [LC_DYSYMTAB, [32, 40, 48, 56, 64, 72]], // tocoff, modtaboff, extrefsymoff, indirectsymoff, extreloff, locreloff
    [LC_DYLD_INFO, [8, 16, 24, 32, 40]], // rebase_off, bind_off, weak_bind_off, lazy_bind_off, export_off
    [LC_DYLD_INFO_ONLY, [8, 16, 24, 32, 40]],
    [LC_CODE_SIGNATURE, [8]], // dataoff, here and below
    [LC_FUNCTION_STARTS, [8]],
    [LC_DATA_IN_CODE, [8]],
    [LC_DYLD_EXPORTS_TRIE, [8]],
    [LC_DYLD_CHAINED_FIXUPS, [8]],
]);

/** Load commands that are known not to hold any file offsets. */
const OffsetFreeCommands = new Set([
    LC_LOAD_DYLIB, LC_LOAD_DYLINKER, LC_LOAD_WEAK_DYLIB, LC_UUID, LC_RPATH, LC_VERSION_MIN_MACOSX,
    LC_DYLD_ENVIRONMENT, LC_MAIN, LC_SOURCE_VERSION, LC_BUILD_VERSION,
]);

const SECTION_TYPE_MASK = 0xff;
const S_ZEROFILL = 0x1;
const S_GB_ZEROFILL = 0xc;
const S_THREAD_LOCAL_REGULAR = 0x11;
const S_THREAD_LOCAL_ZEROFILL = 0x12;
const S_INIT_FUNC_OFFSETS = 0x16;
const S_ATTR_PURE_INSTRUCTIONS = 0x80000000;
const S_ATTR_SOME_INSTRUCTIONS = 0x00000400;

const VM_PROT_READ = 0x1;

const SeaSegmentName = 'NODE_SEA';
const SeaSectionName = '__NODE_SEA_BLOB';
const SeaFuse = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2:';

/** Segments are sized in multiples of this, which is the page size on arm64 and a multiple of it on x64. */
const SegmentAlignment = 0x4000;

/** Space to leave free after the load commands so that codesign can add LC_CODE_SIGNATURE when the binary is signed. */
const SignatureCommandReserve = LINKEDIT_DATA_COMMAND_SIZE;

/**
 * @typedef {{
 *  name: string,
 *  segment: string,
 *  addr: number,
 *  size: number,
 *  offset: number,
 *  align: number,
 *  type: number,
 *  flags: number,
 * }} MachOSection
 *
 * @typedef {{
 *  name: string,
 *  vmaddr: number,
 *  vmsize: number,
 *  fileoff: number,
 *  filesize: number,
 *  sections: MachOSection[],
 * }} MachOSegment
 *
 * @typedef {{ cmd: number, offset: number, size: number }} MachOCommand
 *
 * @typedef {{
 *  cputype: number,
 *  sizeofcmds: number,
 *  commands: MachOCommand[],
 *  segments: MachOSegment[],
 *  uuid: string|null,
 * }} MachOFile
 */

/**
 * Read a 64-bit value that has to fit in a JS number (addresses and offsets in a Node binary do).
 * @param {Buffer} buf
 * @param {number} offset */
function readU64(buf, offset) {
    const value = buf.readBigUInt64LE(offset);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`Mach-O value 0x${value.toString(16)} at offset ${offset} is out of range.`);
    }

    return Number(value);
}

/**
 * @param {Buffer} buf
 * @param {number} value
 * @param {number} offset */
function writeU64(buf, value, offset) {
    buf.writeBigUInt64LE(BigInt(value), offset);
}

/**
 * @param {Buffer} buf
 * @param {number} offset */
function readName(buf, offset) {
    const raw = buf.subarray(offset, offset + 16);
    const end = raw.indexOf(0);
    return raw.subarray(0, end === -1 ? 16 : end).toString('latin1');
}

/**
 * @param {number} value
 * @param {number} alignment A power of two. */
function alignUp(value, alignment) {
    return Math.ceil(value / alignment) * alignment;
}

/** @param {number} value */
function hex(value) {
    return '0x' + value.toString(16);
}

/**
 * Parse the header and load commands of a thin 64-bit little-endian Mach-O file.
 * `buf` only has to hold the header and load commands, not the whole file.
 * @param {Buffer} buf
 * @returns {MachOFile|null} null if this isn't a thin 64-bit Mach-O file. */
function parseMachO(buf) {
    if (buf.length < MACH_HEADER_64_SIZE || buf.readUInt32LE(0) !== MH_MAGIC_64) {
        return null;
    }

    const ncmds = buf.readUInt32LE(16);
    const sizeofcmds = buf.readUInt32LE(20);
    if (buf.length < MACH_HEADER_64_SIZE + sizeofcmds) {
        throw new Error('Mach-O load commands are truncated.');
    }

    /** @type {MachOFile} */
    const file = { cputype : buf.readUInt32LE(4), sizeofcmds : sizeofcmds, commands : [], segments : [], uuid : null };
    let offset = MACH_HEADER_64_SIZE;
    for (let i = 0; i < ncmds; ++i) {
        const cmd = buf.readUInt32LE(offset);
        const size = buf.readUInt32LE(offset + 4);
        if (size < 8 || offset + size > MACH_HEADER_64_SIZE + sizeofcmds) {
            throw new Error(`Mach-O load command ${i} has an invalid size.`);
        }

        file.commands.push({ cmd, offset, size });
        if (cmd === LC_UUID) {
            file.uuid = buf.subarray(offset + 8, offset + 24).toString('hex');
        } else if (cmd === LC_SEGMENT_64) {
            /** @type {MachOSegment} */
            const segment = {
                name : readName(buf, offset + 8),
                vmaddr : readU64(buf, offset + 24),
                vmsize : readU64(buf, offset + 32),
                fileoff : readU64(buf, offset + 40),
                filesize : readU64(buf, offset + 48),
                sections : [],
            };

            const nsects = buf.readUInt32LE(offset + 64);
            for (let s = 0; s < nsects; ++s) {
                const header = offset + SEGMENT_COMMAND_64_SIZE + (s * SECTION_64_SIZE);
                const flags = buf.readUInt32LE(header + 64);
                segment.sections.push({
                    name : readName(buf, header),
                    segment : segment.name,
                    addr : readU64(buf, header + 32),
                    size : readU64(buf, header + 40),
                    offset : buf.readUInt32LE(header + 48),
                    align : buf.readUInt32LE(header + 52),
                    type : flags & SECTION_TYPE_MASK,
                    flags : flags,
                });
            }

            file.segments.push(segment);
        }

        offset += size;
    }

    return file;
}

/** @param {MachOSection} section */
function isZerofill(section) {
    return section.type === S_ZEROFILL || section.type === S_GB_ZEROFILL || section.type === S_THREAD_LOCAL_ZEROFILL;
}

/** @param {MachOSection} section */
function describe(section) {
    return `${section.segment},${section.name}`;
}

/**
 * Check that sections are inside their segment, don't overlap, and that the thread-local template is contiguous.
 * @param {MachOFile} file
 * @returns {string[]} A description of each problem found. */
function findSectionProblems(file) {
    /** @type {string[]} */
    const problems = [];
    for (const segment of file.segments) {
        const sorted = segment.sections.filter(s => s.size > 0).sort((a, b) => a.addr - b.addr);
        for (const [i, section] of sorted.entries()) {
            if (section.addr < segment.vmaddr || section.addr + section.size > segment.vmaddr + segment.vmsize) {
                problems.push(`${describe(section)} is outside of its segment.`);
            } else if (!isZerofill(section) && section.offset - segment.fileoff !== section.addr - segment.vmaddr) {
                problems.push(`${describe(section)} has a file offset that doesn't match its address.`);
            }

            const next = sorted[i + 1];
            if (next && section.addr + section.size > next.addr) {
                problems.push(`${describe(section)} overlaps ${describe(next)}.`);
            }
        }
    }

    // dyld only accepts thread-locals if the zero-filled ones directly follow the initialized ones.
    const sections = file.segments.flatMap(segment => segment.sections);
    const threadData = sections.find(s => s.type === S_THREAD_LOCAL_REGULAR);
    const threadBss = sections.find(s => s.type === S_THREAD_LOCAL_ZEROFILL);
    if (threadData && threadBss) {
        const expected = alignUp(threadData.addr + threadData.size, 2 ** threadBss.align);
        if (threadBss.addr !== expected) {
            problems.push(`${describe(threadBss)} is at ${hex(threadBss.addr)}, but should follow ` +
                `${describe(threadData)} at ${hex(expected)}.`);
        }
    }

    return problems;
}

/**
 * Check the offsets from the start of the image that have to point at code.
 * @param {Buffer} buf
 * @param {MachOFile} file
 * @returns {string[]} A description of each problem found. */
function findCodeOffsetProblems(buf, file) {
    const imageBase = file.segments.find(segment => segment.fileoff === 0 && segment.filesize > 0)?.vmaddr;
    if (imageBase === undefined) {
        return ['No segment maps the Mach-O header.'];
    }

    /** @type {string[]} */
    const problems = [];
    const sections = file.segments.flatMap(segment => segment.sections);
    const codeSections = sections.filter(s => (s.flags & (S_ATTR_PURE_INSTRUCTIONS | S_ATTR_SOME_INSTRUCTIONS)) !== 0);
    const isCode = (/** @type {number} */ imageOffset) => codeSections.some(
        s => imageBase + imageOffset >= s.addr && imageBase + imageOffset < s.addr + s.size);

    /**
     * Count the offsets in a table that don't point at code.
     * @param {number} tableOffset File offset of the table.
     * @param {number} count Number of entries.
     * @param {number} entrySize Size of an entry, which starts with the offset. */
    const countBad = (tableOffset, count, entrySize) => {
        let bad = 0;
        for (let i = 0; i < count; ++i) {
            bad += isCode(buf.readUInt32LE(tableOffset + (i * entrySize))) ? 0 : 1;
        }

        return bad;
    };

    // The entry point
    const main = file.commands.find(command => command.cmd === LC_MAIN);
    if (main && !isCode(readU64(buf, main.offset + 8))) {
        problems.push('The entry point is outside of the code sections.');
    }

    // Static initializers, which dyld calls before main.
    for (const section of sections.filter(s => s.type === S_INIT_FUNC_OFFSETS)) {
        const count = Math.floor(section.size / 4);
        const bad = countBad(section.offset, count, 4);
        if (bad > 0) {
            problems.push(`${bad} of the ${count} initializers in ${describe(section)} are outside of the code sections.`);
        }
    }

    // The first-level index of the unwind info, which starts with the first function in the image.
    const unwind = sections.find(s => s.name === '__unwind_info' && s.size >= 28);
    if (unwind && buf.readUInt32LE(unwind.offset) === 1 /* UNWIND_SECTION_VERSION */) {
        // The last entry is a sentinel that marks the end of the last function.
        const count = Math.max(buf.readUInt32LE(unwind.offset + 24) - 1, 0);
        const bad = countBad(unwind.offset + buf.readUInt32LE(unwind.offset + 20), count, 12);
        if (bad > 0) {
            problems.push(`${bad} of the ${count} entries in ${describe(unwind)} are outside of the code sections.`);
        }
    }

    return problems;
}

/**
 * Check that a Mach-O executable has a layout dyld can run.
 * These are the things LIEF gets wrong when it has to make room for a load command.
 * @param {Buffer} buf
 * @param {MachOFile} file
 * @returns {string[]} A description of each problem found. */
function findLayoutProblems(buf, file) {
    return [...findSectionProblems(file), ...findCodeOffsetProblems(buf, file)];
}

/**
 * Check that everything the original Node binary loads is still at the same place in `file`.
 * @param {MachOFile} pristine
 * @param {MachOFile} file
 * @returns {string[]} A description of each problem found. */
function findMovedSections(pristine, file) {
    /** @type {string[]} */
    const problems = [];
    for (const segment of pristine.segments.filter(s => s.name !== '__LINKEDIT')) {
        const other = file.segments.find(s => s.name === segment.name);
        if (!other) {
            problems.push(`${segment.name} is missing.`);
            continue;
        }

        for (const section of segment.sections) {
            const moved = other.sections.find(s => s.name === section.name);
            if (!moved) {
                problems.push(`${segment.name},${section.name} is missing.`);
            } else if (moved.addr !== section.addr || moved.size !== section.size || moved.offset !== section.offset) {
                problems.push(`${segment.name},${section.name} moved from ${hex(section.addr)} to ${hex(moved.addr)}.`);
            }
        }
    }

    return problems;
}

/**
 * Find the Node binary that pkg made `file` from, which pkg keeps in its download cache.
 * It's matched by LC_UUID, so it's certain to be the exact binary no matter which version pkg picked.
 * @param {MachOFile} file
 * @param {string} cacheDir pkg's download cache for SEA builds.
 * @returns {string|null} */
function findPristineNode(file, cacheDir) {
    if (!file.uuid || !existsSync(cacheDir)) {
        return null;
    }

    for (const entry of readdirSync(cacheDir, { withFileTypes : true })) {
        const candidate = join(cacheDir, entry.name, 'bin', 'node');
        if (!entry.isDirectory() || !/^node-v[\d.]+-darwin-/.test(entry.name) || !existsSync(candidate)) {
            continue;
        }

        // The header and load commands are enough to identify the binary.
        const header = Buffer.alloc(0x8000);
        const fd = openSync(candidate, 'r');
        try {
            readSync(fd, header, 0, header.length, 0);
        } finally {
            closeSync(fd);
        }

        try {
            const parsed = parseMachO(header);
            if (parsed && parsed.cputype === file.cputype && parsed.uuid === file.uuid) {
                return candidate;
            }
        } catch (_ex) {
            // Not something we can read, so not what we're looking for.
        }
    }

    return null;
}

/**
 * Free up space in the header by removing load commands that nothing needs at runtime,
 * least useful first, until `needed` bytes fit.
 * @param {Buffer[]} commands
 * @param {number} needed
 * @param {number} available
 * @returns {Buffer[]} */
function trimLoadCommands(commands, needed, available) {
    const total = () => commands.reduce((sum, command) => sum + command.length, 0);
    const steps = [
        // Says which bytes in __TEXT aren't code, for disassemblers. Only removed when it's empty, as Node's is.
        () => {
            commands = commands.filter(c => c.readUInt32LE(0) !== LC_DATA_IN_CODE || c.readUInt32LE(12) !== 0);
            return 'empty LC_DATA_IN_CODE';
        },
        // The version of the sources the binary was built from. Informational, and Node leaves it at 0.0.
        () => {
            commands = commands.filter(c => c.readUInt32LE(0) !== LC_SOURCE_VERSION);
            return 'LC_SOURCE_VERSION';
        },
        // The list of tools (the linker version) at the end of LC_BUILD_VERSION. Informational.
        () => {
            commands = commands.map(c => {
                if (c.readUInt32LE(0) !== LC_BUILD_VERSION || c.readUInt32LE(20) === 0) {
                    return c;
                }

                const trimmed = Buffer.from(c.subarray(0, 24));
                trimmed.writeUInt32LE(24, 4); // cmdsize
                trimmed.writeUInt32LE(0, 20); // ntools
                return trimmed;
            });

            return 'the tool list of LC_BUILD_VERSION';
        },
        // Function boundaries for debuggers and symbolication, which can also get them from the symbol table.
        () => {
            commands = commands.filter(c => c.readUInt32LE(0) !== LC_FUNCTION_STARTS);
            return 'LC_FUNCTION_STARTS';
        },
    ];

    for (const step of steps) {
        if (total() + needed <= available) {
            break;
        }

        const before = total();
        const removed = step();
        if (total() !== before) {
            console.log(`  Removed ${removed} to make room in the Mach-O header (${before - total()} bytes).`);
        }
    }

    if (total() + needed > available) {
        throw new Error(`There's no room for the ${SeaSegmentName} load command in the Mach-O header: ` +
            `it needs ${needed} bytes, but only ${available - total()} are free.`);
    }

    return commands;
}

/**
 * Add a SEA blob to an untouched Node binary without moving any of its code or data. The blob
 * goes in a new NODE_SEA segment between the last segment dyld maps and __LINKEDIT, which is
 * where postject puts it too. Only __LINKEDIT moves, and nothing but load commands refers to it.
 * @param {Buffer} pristine The original Node binary.
 * @param {Buffer} blob The SEA blob.
 * @returns {Buffer} The new binary, which isn't signed. */
function injectSeaBlob(pristine, blob) {
    const file = parseMachO(pristine);
    if (!file) {
        throw new Error('The original Node binary is not a thin 64-bit Mach-O file.');
    }

    const linkedit = file.segments[file.segments.length - 1];
    if (linkedit?.name !== '__LINKEDIT' || linkedit.fileoff + linkedit.filesize !== pristine.length) {
        throw new Error('Expected __LINKEDIT to be the last segment and to end at the end of the file.');
    }

    if (file.segments.some(segment => segment.name === SeaSegmentName)) {
        throw new Error(`The original Node binary already has a ${SeaSegmentName} segment.`);
    }

    // Everything between the load commands and the first section is free to use.
    const firstSectionOffset = Math.min(...file.segments.flatMap(s => s.sections).filter(s => s.offset > 0).map(s => s.offset));
    const available = firstSectionOffset - MACH_HEADER_64_SIZE;

    const seaSize = alignUp(blob.length, SegmentAlignment);
    let linkeditEnd = pristine.length;

    /** @type {Buffer[]} */
    let commands = [];
    let linkeditIndex = -1;
    for (const { cmd, offset, size } of file.commands) {
        const command = Buffer.from(pristine.subarray(offset, offset + size));
        if (cmd === LC_CODE_SIGNATURE) {
            // Changing the binary invalidates the signature, so remove it like postject does, instead of
            // leaving one that looks present but doesn't match. It's always the last thing in the file.
            const dataoff = command.readUInt32LE(8);
            if (dataoff + command.readUInt32LE(12) !== pristine.length) {
                throw new Error('Expected the code signature to be at the end of the file.');
            }

            linkeditEnd = dataoff;
            continue;
        }

        if (cmd === LC_SEGMENT_64) {
            // __LINKEDIT is the last segment, so this ends up as its index.
            linkeditIndex = commands.length;
        } else if (LinkeditOffsetFields.has(cmd)) {
            for (const field of LinkeditOffsetFields.get(cmd)) {
                const value = command.readUInt32LE(field);
                if (value === 0) {
                    continue;
                }

                if (value < linkedit.fileoff || value > pristine.length) {
                    throw new Error(`Load command ${hex(cmd)} has a file offset outside of __LINKEDIT.`);
                }

                command.writeUInt32LE(value + seaSize, field);
            }
        } else if (!OffsetFreeCommands.has(cmd)) {
            // Better to stop here than to guess whether this is something that has to move with __LINKEDIT.
            throw new Error(`Don't know how to handle load command ${hex(cmd)} when adding a segment.`);
        }

        commands.push(command);
    }

    const linkeditCommand = commands[linkeditIndex];
    const linkeditSize = linkeditEnd - linkedit.fileoff;
    writeU64(linkeditCommand, linkedit.vmaddr + seaSize, 24);
    writeU64(linkeditCommand, alignUp(linkeditSize, SegmentAlignment), 32);
    writeU64(linkeditCommand, linkedit.fileoff + seaSize, 40);
    writeU64(linkeditCommand, linkeditSize, 48);

    // A read-only segment with a single section that holds the blob, placed where __LINKEDIT used to start.
    const seaCommand = Buffer.alloc(SEGMENT_COMMAND_64_SIZE + SECTION_64_SIZE);
    seaCommand.writeUInt32LE(LC_SEGMENT_64, 0);
    seaCommand.writeUInt32LE(seaCommand.length, 4);
    seaCommand.write(SeaSegmentName, 8, 16, 'latin1');
    writeU64(seaCommand, linkedit.vmaddr, 24);
    writeU64(seaCommand, seaSize, 32);
    writeU64(seaCommand, linkedit.fileoff, 40);
    writeU64(seaCommand, seaSize, 48);
    seaCommand.writeUInt32LE(VM_PROT_READ, 56); // maxprot
    seaCommand.writeUInt32LE(VM_PROT_READ, 60); // initprot
    seaCommand.writeUInt32LE(1, 64); // nsects
    seaCommand.write(SeaSectionName, SEGMENT_COMMAND_64_SIZE, 16, 'latin1');
    seaCommand.write(SeaSegmentName, SEGMENT_COMMAND_64_SIZE + 16, 16, 'latin1');
    writeU64(seaCommand, linkedit.vmaddr, SEGMENT_COMMAND_64_SIZE + 32); // addr
    writeU64(seaCommand, blob.length, SEGMENT_COMMAND_64_SIZE + 40); // size
    seaCommand.writeUInt32LE(linkedit.fileoff, SEGMENT_COMMAND_64_SIZE + 48); // offset

    commands = trimLoadCommands(commands, seaCommand.length + SignatureCommandReserve, available);
    commands.splice(commands.indexOf(linkeditCommand), 0, seaCommand);

    const out = Buffer.alloc(linkedit.fileoff + seaSize + linkeditSize);
    pristine.copy(out, 0, 0, linkedit.fileoff);
    blob.copy(out, linkedit.fileoff);
    pristine.copy(out, linkedit.fileoff + seaSize, linkedit.fileoff, linkeditEnd);

    const loadCommands = Buffer.concat(commands);
    out.fill(0, MACH_HEADER_64_SIZE, firstSectionOffset);
    loadCommands.copy(out, MACH_HEADER_64_SIZE);
    out.writeUInt32LE(commands.length, 16); // ncmds
    out.writeUInt32LE(loadCommands.length, 20); // sizeofcmds

    // Flip the fuse that tells Node to look for a blob. Only look in Node itself, not in the blob.
    const node = out.subarray(0, linkedit.fileoff);
    const fuse = node.indexOf(SeaFuse);
    if (fuse === -1 || node.indexOf(SeaFuse, fuse + 1) !== -1 || node[fuse + SeaFuse.length] !== 0x30 /* 0 */) {
        throw new Error('Expected to find exactly one unset SEA fuse in the original Node binary.');
    }

    node[fuse + SeaFuse.length] = 0x31; /* 1 */
    return out;
}

/**
 * Sign a binary the way pkg does when it builds on macOS. Elsewhere it's left unsigned, as pkg leaves it too.
 * @param {string} binaryPath */
function signIfPossible(binaryPath) {
    if (process.platform !== 'darwin') {
        return;
    }

    try {
        execFileSync('codesign', ['-f', '--sign', '-', binaryPath], { stdio : 'pipe' });
    } catch (ex) {
        console.warn(`WARN: Unable to sign ${binaryPath}: ${ex.message}`);
    }
}

/**
 * Make sure a macOS binary built by pkg can run, rebuilding it from the original Node binary
 * if postject/LIEF damaged it. Throws if the binary is damaged and can't be rebuilt.
 * @param {string} binaryPath
 * @param {{ verbose?: boolean }} [options]
 * @returns {boolean} Whether the binary was rebuilt. */
export function ensureValidMachOSea(binaryPath, { verbose=false }={}) {
    const buf = readFileSync(binaryPath);
    const file = parseMachO(buf);
    const seaSection = file?.segments.find(s => s.name === SeaSegmentName)?.sections.find(s => s.name === SeaSectionName);
    if (!file || !seaSection) {
        throw new Error(`${binaryPath} is not a 64-bit Mach-O file with a ${SeaSegmentName} segment.`);
    }

    const cacheDir = join(homedir(), '.pkg-cache', 'sea');
    const pristinePath = findPristineNode(file, cacheDir);
    const pristine = pristinePath ? readFileSync(pristinePath) : null;
    const pristineFile = pristine ? parseMachO(pristine) : null;

    const problems = findLayoutProblems(buf, file);
    if (pristineFile) {
        problems.push(...findMovedSections(pristineFile, file));
    }

    if (problems.length === 0) {
        if (verbose) {
            console.log(`The Mach-O layout of ${binaryPath} is intact` + (pristinePath ? ` (compared to ${pristinePath}).` : '.'));
        }

        return false;
    }

    const shown = verbose ? problems.length : 4;
    console.log(`postject damaged the Mach-O layout of ${binaryPath}:`);
    console.log(problems.slice(0, shown).map(problem => `  ${problem}`).join('\n'));
    if (problems.length > shown) {
        console.log(`  ...and ${problems.length - shown} more.`);
    }

    if (!pristine || !pristineFile) {
        throw new Error(`${binaryPath} won't run, and it can't be rebuilt because the Node binary ` +
            `it was made from wasn't found in ${cacheDir}.`);
    }

    console.log(`Rebuilding it from ${pristinePath}`);
    const rebuilt = injectSeaBlob(pristine, buf.subarray(seaSection.offset, seaSection.offset + seaSection.size));
    const rebuiltFile = parseMachO(rebuilt);
    const remaining = [...findLayoutProblems(rebuilt, rebuiltFile), ...findMovedSections(pristineFile, rebuiltFile)];
    if (remaining.length !== 0) {
        throw new Error(`Unable to rebuild ${binaryPath}:\n  ${remaining.join('\n  ')}`);
    }

    writeFileSync(binaryPath, rebuilt);
    signIfPossible(binaryPath);
    return true;
}
