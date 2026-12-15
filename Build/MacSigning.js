import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { crc32, deflateRawSync } from 'zlib';
import { join, relative, sep } from 'path';
import { fileURLToPath } from 'url';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';

/*
 * Developer ID signing and notarization for macOS builds.
 *
 * Signing is configured with environment variables, so no secrets live in the repo. They can be set in the shell, or
 * in Build/signing.env (ignored by git; see Build/signing.env.example), which is loaded if it exists. Variables already
 * set in the shell take precedence over the file. Two backends are supported:
 *
 * rcodesign (any build host, including Windows - https://github.com/indygreg/apple-platform-rs):
 *   MARKER_EDITOR_MAC_P12                - Path to the Developer ID Application certificate and key, exported as .p12.
 *   MARKER_EDITOR_MAC_P12_PASSWORD_FILE  - Path to a file whose first line is the .p12's password.
 *   MARKER_EDITOR_MAC_NOTARY_KEY         - Path to the App Store Connect API key JSON created by
 *                                          `rcodesign encode-app-store-connect-api-key`. Without it, builds are
 *                                          signed but not notarized.
 *   MARKER_EDITOR_RCODESIGN              - Optional path to rcodesign, if it isn't on the PATH.
 *
 * codesign/notarytool (macOS build hosts only):
 *   MARKER_EDITOR_MAC_SIGN_IDENTITY      - Keychain identity, e.g. "Developer ID Application: Name (TEAMID)".
 *   MARKER_EDITOR_MAC_NOTARY_PROFILE     - notarytool keychain profile created with `xcrun notarytool store-credentials`.
 *                                          Without it, builds are signed but not notarized.
 *
 * The binary is signed with the hardened runtime and the entitlements V8 needs, and the native addons are signed
 * with the same identity, which keeps library validation happy. Apple can't notarize or staple a bare Mach-O file,
 * so everything that was signed is zipped and the zip is submitted. Gatekeeper then finds the notarization ticket
 * online the first time the binary runs. */

/** The code signing identifier of the main binary. */
const BinaryIdentifier = 'com.danrahn.markereditor';

/**
 * Entitlements for the hardened runtime. V8 needs to create executable memory for its JIT compiler.
 * Library validation stays on: the addons are signed with the same team ID as the binary. */
const Entitlements = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>com.apple.security.cs.allow-jit</key>
    <true/>
    <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
    <true/>
</dict>
</plist>
`;

/**
 * @typedef {{
 *  backend: 'rcodesign'|'codesign',
 *  rcodesign?: string,
 *  p12?: string,
 *  p12PasswordFile?: string,
 *  notaryKey?: string,
 *  identity?: string,
 *  notaryProfile?: string,
 * }} MacSigningConfig
 *
 * @typedef {{ signed: boolean, notarized: boolean }} MacSigningResult
 */

/** Optional file with the signing environment variables, so they don't have to be set in the shell for every build. */
const SigningEnvFile = fileURLToPath(new URL('./signing.env', import.meta.url));

/**
 * Read the signing configuration from the environment, after loading Build/signing.env if it exists.
 * @returns {MacSigningConfig|null} null if signing isn't configured. */
export function getMacSigningConfig() {
    if (existsSync(SigningEnvFile)) {
        // Doesn't overwrite variables that are already set, so the shell can still override the file.
        process.loadEnvFile(SigningEnvFile);
        console.log(`Loaded macOS signing settings from ${SigningEnvFile}`);
    }

    const env = process.env;
    if (env.MARKER_EDITOR_MAC_P12) {
        if (!env.MARKER_EDITOR_MAC_P12_PASSWORD_FILE) {
            throw new Error('MARKER_EDITOR_MAC_P12 is set, but MARKER_EDITOR_MAC_P12_PASSWORD_FILE is not.');
        }

        for (const name of ['MARKER_EDITOR_MAC_P12', 'MARKER_EDITOR_MAC_P12_PASSWORD_FILE', 'MARKER_EDITOR_MAC_NOTARY_KEY']) {
            if (env[name] && !existsSync(env[name])) {
                throw new Error(`${name} points to a file that doesn't exist: ${env[name]}`);
            }
        }

        return {
            backend : 'rcodesign',
            rcodesign : env.MARKER_EDITOR_RCODESIGN || 'rcodesign',
            p12 : env.MARKER_EDITOR_MAC_P12,
            p12PasswordFile : env.MARKER_EDITOR_MAC_P12_PASSWORD_FILE,
            notaryKey : env.MARKER_EDITOR_MAC_NOTARY_KEY || undefined,
        };
    }

    if (env.MARKER_EDITOR_MAC_SIGN_IDENTITY) {
        if (process.platform !== 'darwin') {
            throw new Error('MARKER_EDITOR_MAC_SIGN_IDENTITY only works on macOS. Use MARKER_EDITOR_MAC_P12 on other hosts.');
        }

        return {
            backend : 'codesign',
            identity : env.MARKER_EDITOR_MAC_SIGN_IDENTITY,
            notaryProfile : env.MARKER_EDITOR_MAC_NOTARY_PROFILE || undefined,
        };
    }

    return null;
}

/**
 * Run a command, failing the build if it fails. Arguments are passed directly, never through a shell.
 * @param {string} command
 * @param {string[]} args
 * @param {{ verbose?: boolean, allowFailure?: boolean }} [options]
 * @returns {{ status: number|null, output: string }} */
function run(command, args, { verbose=false, allowFailure=false }={}) {
    if (verbose) {
        console.log(`> ${command} ${args.join(' ')}`);
    }

    const result = spawnSync(command, args, { encoding : 'utf8', maxBuffer : 64 * 1024 * 1024 });
    if (result.error) {
        throw new Error(`Unable to run ${command}: ${result.error.message}`);
    }

    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    if (verbose && output) {
        console.log(output.trimEnd());
    }

    if (result.status !== 0 && !allowFailure) {
        throw new Error(`${command} ${args[0]} failed with exit code ${result.status}:\n${output.trimEnd()}`);
    }

    return { status : result.status, output : output };
}

/**
 * Find all native addons in a folder.
 * @param {string} dir */
function findAddons(dir) {
    /** @type {string[]} */
    const addons = [];
    if (!existsSync(dir)) {
        return addons;
    }

    for (const entry of readdirSync(dir, { withFileTypes : true, recursive : true })) {
        if (entry.isFile() && entry.name.endsWith('.node')) {
            addons.push(join(entry.parentPath, entry.name));
        }
    }

    return addons.sort();
}

/**
 * Write a zip file with the given files, keeping their paths relative to `root`.
 * Only what's needed for a notarization upload: no ZIP64, so every file must be under 4 GiB.
 * @param {string} zipPath
 * @param {string} root
 * @param {string[]} files */
function writeZip(zipPath, root, files) {
    /** @type {Buffer[]} */
    const parts = [];
    /** @type {Buffer[]} */
    const central = [];
    let offset = 0;
    for (const file of files) {
        const data = readFileSync(file);
        const compressed = deflateRawSync(data, { level : 6 });
        const name = Buffer.from(relative(root, file).split(sep).join('/'), 'utf8');
        const crc = crc32(data);
        const mode = statSync(file).mode & 0o777;

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0); // local file header signature
        local.writeUInt16LE(20, 4); // version needed to extract
        local.writeUInt16LE(0x0800, 6); // flags: UTF-8 names
        local.writeUInt16LE(8, 8); // deflate
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(compressed.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(name.length, 26);

        const header = Buffer.alloc(46);
        header.writeUInt32LE(0x02014b50, 0); // central directory header signature
        header.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, so the permissions below are used
        header.writeUInt16LE(20, 6);
        header.writeUInt16LE(0x0800, 8);
        header.writeUInt16LE(8, 10);
        header.writeUInt32LE(crc, 16);
        header.writeUInt32LE(compressed.length, 20);
        header.writeUInt32LE(data.length, 24);
        header.writeUInt16LE(name.length, 28);
        header.writeUInt32LE(((0o100000 | mode) << 16) >>> 0, 38); // regular file + permissions
        header.writeUInt32LE(offset, 42);

        parts.push(local, name, compressed);
        central.push(header, name);
        offset += local.length + name.length + compressed.length;
        if (offset > 0xffffffff) {
            throw new Error('The notarization zip is too large.');
        }
    }

    const centralDirectory = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); // end of central directory signature
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(centralDirectory.length, 12);
    end.writeUInt32LE(offset, 16);
    writeFileSync(zipPath, Buffer.concat([...parts, centralDirectory, end]));
}

/**
 * Sign the binary and its native addons.
 * @param {MacSigningConfig} config
 * @param {string} binaryPath
 * @param {string[]} addons
 * @param {string} entitlementsPath
 * @param {boolean} verbose */
function sign(config, binaryPath, addons, entitlementsPath, verbose) {
    if (config.backend === 'rcodesign') {
        const base = ['sign', '--p12-file', config.p12, '--p12-password-file', config.p12PasswordFile,
            '--code-signature-flags', 'runtime'];
        for (const addon of addons) {
            run(config.rcodesign, [...base, addon], { verbose });
        }

        // rcodesign treats everything before the first colon of these settings as a "scope", so a Windows path like
        // C:\...\entitlements.plist would be silently applied to a nonexistent "C" path instead of the binary. Scope
        // them explicitly to the main binary, so the value can contain colons.
        run(config.rcodesign, [...base, '--entitlements-xml-file', `@main:${entitlementsPath}`,
            '--binary-identifier', `@main:${BinaryIdentifier}`, binaryPath], { verbose });
        return;
    }

    const base = ['--force', '--sign', config.identity, '--options', 'runtime', '--timestamp'];
    for (const addon of addons) {
        run('codesign', [...base, addon], { verbose });
    }

    run('codesign', [...base, '--entitlements', entitlementsPath, '--identifier', BinaryIdentifier, binaryPath], { verbose });
}

/**
 * Make sure the binary was signed with the JIT entitlements. Without them, V8 can't reserve memory for its code
 * under the hardened runtime, and the binary crashes on launch ("Failed to reserve virtual memory for CodeRange").
 * @param {MacSigningConfig} config
 * @param {string} binaryPath
 * @param {boolean} verbose */
function verifyEntitlements(config, binaryPath, verbose) {
    const command = config.backend === 'rcodesign' ?
        [config.rcodesign, 'print-signature-info', binaryPath] :
        ['codesign', '-d', '--entitlements', '-', '--xml', binaryPath];
    const { output } = run(command[0], command.slice(1), { verbose });
    for (const entitlement of ['com.apple.security.cs.allow-jit', 'com.apple.security.cs.allow-unsigned-executable-memory']) {
        if (!output.includes(entitlement)) {
            throw new Error(`The signed binary is missing the ${entitlement} entitlement, so it would crash on launch.`);
        }
    }
}

/**
 * Submit a zip for notarization and wait for Apple's verdict, failing the build if it isn't accepted.
 * @param {MacSigningConfig} config
 * @param {string} zipPath
 * @param {boolean} verbose */
function notarize(config, zipPath, verbose) {
    /**
     * @param {string} output The submission output.
     * @param {string[]|null} logCommand The command (and arguments) that prints the notarization log, if there's a submission ID. */
    const fail = (output, logCommand) => {
        const log = logCommand ? run(logCommand[0], logCommand.slice(1), { allowFailure : true }).output.trimEnd() : '';
        throw new Error(`Notarization was not accepted:\n${output.trimEnd()}` + (log ? `\n\nNotarization log:\n${log}` : ''));
    };

    if (config.backend === 'rcodesign') {
        const result = run(config.rcodesign, ['notary-submit', '--api-key-file', config.notaryKey, '--wait', zipPath],
            { verbose : verbose, allowFailure : true });

        // rcodesign doesn't document how a rejected submission is reported, so look for the verdict as well.
        const output = result.output;
        if (result.status !== 0 || !/\bAccepted\b/.test(output) || /\b(?:Invalid|Rejected)\b/.test(output)) {
            const id = /\b(?<id>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(output)?.groups.id;
            fail(output, id ? [config.rcodesign, 'notary-log', '--api-key-file', config.notaryKey, id] : null);
        }

        return;
    }

    const result = run('xcrun', ['notarytool', 'submit', zipPath, '--keychain-profile', config.notaryProfile, '--wait',
        '--output-format', 'json'], { verbose : verbose, allowFailure : true });

    /** @type {{ id?: string, status?: string, message?: string }} */
    let submission = {};
    try {
        submission = JSON.parse(result.output.slice(result.output.indexOf('{')));
    } catch (_ex) {
        // Handled below, since there's no status.
    }

    if (submission.status !== 'Accepted') {
        const logCommand = ['xcrun', 'notarytool', 'log', submission.id, '--keychain-profile', config.notaryProfile];
        fail(result.output, submission.id ? logCommand : null);
    }
}

/**
 * Sign the macOS binary and its native addons with a Developer ID, then notarize them if a notary key is configured.
 * @param {string} dist The folder holding the binary and its node_modules.
 * @param {string} binaryName
 * @param {MacSigningConfig} config From getMacSigningConfig.
 * @param {{ verbose?: boolean }} [options]
 * @returns {MacSigningResult} */
export function signAndNotarizeMac(dist, binaryName, config, { verbose=false }={}) {
    const binaryPath = join(dist, binaryName);
    const addons = findAddons(join(dist, 'node_modules'));
    const workDir = mkdtempSync(join(tmpdir(), 'marker-editor-sign-'));
    try {
        const entitlementsPath = join(workDir, 'entitlements.plist');
        writeFileSync(entitlementsPath, Entitlements);

        console.log(`Signing ${binaryName} and ${addons.length} native addon(s) with ${config.backend}`);
        sign(config, binaryPath, addons, entitlementsPath, verbose);
        verifyEntitlements(config, binaryPath, verbose);
        chmodSync(binaryPath, 0o755);

        if (process.platform === 'darwin') {
            for (const file of [...addons, binaryPath]) {
                run('codesign', ['--verify', '--strict', file], { verbose });
            }
        }

        const canNotarize = config.backend === 'rcodesign' ? !!config.notaryKey : !!config.notaryProfile;
        if (!canNotarize) {
            console.warn('WARN: No notarization credentials are configured, so this build is signed but not notarized.');
            return { signed : true, notarized : false };
        }

        const zipPath = join(workDir, `${binaryName}.zip`);
        writeZip(zipPath, dist, [binaryPath, ...addons]);
        console.log('Submitting to Apple for notarization. This usually takes a few minutes...');
        notarize(config, zipPath, verbose);
        console.log('Notarization accepted.');
        return { signed : true, notarized : true };
    } finally {
        rmSync(workDir, { recursive : true, force : true });
    }
}
