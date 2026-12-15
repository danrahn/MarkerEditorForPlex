import {
    copyFileSync,
    cpSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    unlinkSync,
    writeFileSync } from 'fs';
import { exec, spawn } from 'child_process';
import { join, resolve } from 'path';
import { rollup } from 'rollup';
import semver from 'semver';
import webpack from 'webpack';

/** @typedef {!import('webpack').Stats} Stats */

import { getMacSigningConfig, signAndNotarizeMac } from './MacSigning.js';
import { applyWindowsResources } from './stampWindowsResources.js';
import { ensureValidMachOSea } from './MachOFixups.js';
import ReadMeGenerator from './ReadMeGenerator.cjs';
import { writeTarGz } from './TarWriter.js';

/**
 * @typedef {{
 *  version: string,
 *  date: string,
 *  files: string[],
 *  lts: string|false,
 *  security: boolean,
 *  npm?: string,
 *  v8?: string,
 *  uv?: string,
 *  zlib?: string,
 *  openssl?: string,
 *  modules?: string,
 * }} NodeVersionInfo
 * */

/** @typedef {'win32'|'linux'|'darwin'} SupportedPlatform */
/** @typedef {'x64'|'arm64'|'ia32'} SupportedArch */

const buildDir = import.meta.dirname;

const packageJson = JSON.parse(readFileSync(resolve(buildDir, '../package.json')).toString('utf-8'));
const { version, dependencies } = packageJson;
const binaryName = 'MarkerEditor';

const fallbackNodeVersion = '24.15.0'; // Latest v24 as of 2026/05
const nodeMajorMax = 24; // LTS as of 2026/05

const args = process.argv.map(a => a.toLowerCase());
const verbose = args.includes('verbose');
const isWin = process.platform === 'win32';
const debug = args.includes('debug');
const compress = args.includes('compress') || args.includes('brotli');

/**
 * Return whether we should print build help instead of running. */
function showHelp() {
    return args.includes('help') || args.includes('--help') || args.includes('-h') || args.includes('/?');
}

/**
 * Print command line usage/help text. */
function printHelp() {
    console.log(`
Marker Editor build script

Usage:
    node Build/build.js [options] [platform ...] [arch ...]

Options:
    help, --help, -h, /?    Show this help text and exit.
    pack, zip               Create packaged archives for each target.
    compress, brotli        Enable Brotli SEA compression.
    debug                   Pass --debug to pkg.
    version <x.y.z>         Override Node.js version used for pkg target.
    verbose                 Print additional build command output.
    sign                    Require macOS builds to be signed with a Developer ID (and notarized,
                            if notarization credentials are set). Without it, macOS builds are
                            still signed whenever signing is configured. See Build/MacSigning.js.

Platforms:
    win32, win, windows
    linux
    darwin, macos, mac, osx

Architectures:
    x64, amd64, x86_64
    arm64, aarch64
    x86, ia32

Examples:
    node Build/build.js
    node Build/build.js pack win arm64
    node Build/build.js compress win mac linux x64 arm64 pack
    npm run build -- help
`);
}

/**
 * Uses rollup to transpile app.js to common-js for packaging. */
async function transpile() {
    await rollup({
        input : resolve(buildDir, '../app.js'),
        onwarn : (warn, def) => {
            // Packaging handles runtime resolution for unresolved imports.
            if (warn.code === 'UNRESOLVED_IMPORT') {
                return;
            }

            def(warn);
        }
    }).then((bundle) => {
        bundle.write({
            file : resolve(buildDir, '../dist/built.cjs'),
            format : 'cjs',
        });
    });
}

import { IndexJS as IndexWebpack, LoginJS as LoginWebpack } from '../webpack.config.js';

/**
 * Minify client code and emit production HTML/JS assets. */
async function minifyClient() {
    await Promise.all([
        new Promise(r => { webpack(IndexWebpack).run(compileFn('index', r)); }),
        new Promise(r => { webpack(LoginWebpack).run(compileFn('login', r)); })
    ]);
}

/**
 * Returns a webpack compilation function for a given JS file.
 * @param {'index'|'login'} fileName The top-level JS file to compile
 * @param {(any) => void} resolveFn */
function compileFn (fileName, resolveFn) {
    /**
     * @param {Error?} err
     * @param {Stats} stats */
    const fn = (err, stats) => {
        if (err) {
            console.error(err.stack || err);
            if (err.details) {
                console.error(err.details);
            }

            throw new Error(`Webpack error. Cannot continue.`);
        }

        const info = stats.toJson();

        if (stats.hasErrors()) {
            console.error(info.errors);
            throw new Error(`Webpack error. Cannot continue.`);
        }

        if (stats.hasWarnings()) {
            console.warn(info.warnings);
        }

        let foundBundle = false;
        for (const asset of info.assets) {
            if (new RegExp(`^${fileName}\\.[a-f0-9]+\\.js$`, 'i').test(asset.name)) {
                foundBundle = true;
                break;
            }
        }

        if (!foundBundle) {
            throw new Error(`Unable to find packed js name. Cannot continue.`);
        }

        resolveFn();
    };

    return fn;
}

/**
 * Get all target platforms requested by input arguments.
 * Defaults to the host platform if no explicit platform argument is provided. */
function getTargetPlatforms() {
    /** @type {('win32'|'darwin'|'linux')[]} */
    const targetPlatforms = [];
    if (args.includes('win32') || args.includes('windows') || args.includes('win')) {
        targetPlatforms.push('win32');
    }

    if (args.includes('darwin') || args.includes('macos') || args.includes('mac') || args.includes('osx')) {
        targetPlatforms.push('darwin');
    }

    if (args.includes('linux')) {
        targetPlatforms.push('linux');
    }

    if (targetPlatforms.length === 0) {
        targetPlatforms.push(process.platform);
    }

    return targetPlatforms;
}

/**
 * Get all target architectures requested by input arguments.
 * Defaults to the host architecture if no explicit architecture argument is provided. */
function getTargetArchitectures() {
    /** @type {(SupportedArch)[]} */
    const targetArchitectures = [];
    if (args.includes('x64') || args.includes('amd64') || args.includes('x86_64')) {
        targetArchitectures.push('x64');
    }

    if (args.includes('arm64') || args.includes('aarch64')) {
        targetArchitectures.push('arm64');
    }

    if (args.includes('x86') || args.includes('ia32')) {
        targetArchitectures.push('ia32');
    }

    if (targetArchitectures.length === 0) {
        const supportedArchitectures = new Set(['x64', 'arm64', 'ia32']);
        if (!supportedArchitectures.has(process.arch)) {
            throw new Error(`Unsupported build architecture "${process.arch}", exiting...`);
        }

        targetArchitectures.push(process.arch);
    }

    return targetArchitectures;
}

/**
 * Get the platform value expected by pkg SEA targets. */
function getPkgPlatform(platform=process.platform) {
    switch (platform) {
        case 'win32':
            return 'win';
        case 'linux':
            return 'linux';
        case 'darwin':
            return 'macos';
        default:
            throw new Error(`Unsupported build platform "${platform}", exiting...`);
    }
}

/**
 * Get the version of Node we should use when building Marker Editor. */
async function getNodeVersion() {
    if (args.includes('version')) {
        const idx = args.indexOf('version');
        if (idx < args.length - 1) {
            return args[idx + 1];
        }
    } else {
        // Find the latest LTS version
        try {
            /** @type {NodeVersionInfo[]} */
            const versions = await (await fetch('https://nodejs.org/download/release/index.json')).json();
            versions.sort((a, b) => (!!a.lts === !!b.lts) ? (semver.lt(a.version, b.version) ? 1 : -1) : (a.lts ? -1 : 1));

            let idx = 0;
            // Just let OOB fall into the catch.
            while (semver.major(versions[idx].version) > nodeMajorMax) {
                ++idx;
            }

            const nodeVersion = versions[idx].version.substring(1);
            console.log(`Found latest v${nodeMajorMax}: ${nodeVersion}`);
            return nodeVersion;
        } catch (_ex) {
            console.warn(`Unable to find latest v${nodeMajorMax} version of Node.js, falling back to ${fallbackNodeVersion}`);
        }
    }

    // Something went wrong.
    return fallbackNodeVersion;
}

/**
 * Build a stock-Node single executable with pkg's SEA mode. */
async function toExe(targetPlatform, targetArch, nodeVersionOverride=null) {
    const nodeVersion = nodeVersionOverride ?? await getNodeVersion();
    const target = `node${semver.major(nodeVersion)}-${getPkgPlatform(targetPlatform)}-${targetArch}`;
    const outPath = resolve(buildDir, `../dist/${binaryName}` + (targetPlatform === 'win32' ? '.exe' : ''));
    const npxArgs = ['-y', '@yao-pkg/pkg', '.', '--sea', '--targets', target, '--output', outPath];
    if (compress) {
        npxArgs.push('--compress', 'Brotli');
    }

    if (debug) {
        npxArgs.push('--debug');
    }

    const childEnv = { ...process.env };
    delete childEnv.NODE_OPTIONS;
    delete childEnv.VSCODE_INSPECTOR_OPTIONS;

    console.log(`Attempting to build ${target} with yao-pkg`);
    await new Promise((resolveFn, rejectFn) => {
        const child = spawn('npx', npxArgs, {
            cwd : resolve(buildDir, '..'),
            env : childEnv,
            shell : isWin,
            stdio : 'inherit',
        });

        child.on('error', err => {
            rejectFn(new Error(`yao-pkg build failed: ${err.message}`));
        });

        child.on('close', code => {
            if (code !== 0) {
                rejectFn(new Error(`yao-pkg build failed with exit code ${code}.`));
                return;
            }

            resolveFn();
        });
    });

    return nodeVersion;
}

/**
 * Download a target-specific native module binary and cache it for future builds.
 * @param {string} moduleName
 * @param {string} moduleVersion
 * @param {string} moduleBinaryName
 * @param {string} targetPlatform
 * @param {string} targetArch
 * @param {string} nodeVersion
 * @param {string} cachePath */
async function populateNativeModuleCache(moduleName, moduleVersion, moduleBinaryName, targetPlatform, targetArch, nodeVersion, cachePath) {
    const nodeMajor = semver.major(nodeVersion);
    if (!Number.isFinite(nodeMajor)) {
        throw new Error(`Unable to determine Node major version from "${nodeVersion}".`);
    }

    const fetchRoot = resolve(buildDir, '../dist/.nativeFetch');
    const fetchDir = resolve(fetchRoot, `${moduleName}-${moduleVersion}-${targetPlatform}-${targetArch}-node${nodeMajor}`);
    const fetchBinary = resolve(fetchDir, `node_modules/${moduleName}/build/Release/${moduleBinaryName}`);
    const cachedBinary = join(cachePath, moduleBinaryName);

    rmSync(fetchDir, { recursive : true, force : true });
    mkdirSync(fetchDir, { recursive : true });

    writeFileSync(
        resolve(fetchDir, 'package.json'),
        JSON.stringify({
            name : 'marker-editor-native-fetch',
            version : '1.0.0',
            private : true,
        }, null, 2),
        { encoding : 'utf-8' }
    );

    const npmArgs = [
        'install',
        `${moduleName}@${moduleVersion}`,
        '--no-save',
        '--no-package-lock',
    ];

    const childEnv = { ...process.env };
    delete childEnv.NODE_OPTIONS;
    delete childEnv.VSCODE_INSPECTOR_OPTIONS;
    childEnv.npm_config_platform = targetPlatform;
    childEnv.npm_config_arch = targetArch;
    childEnv.npm_config_target = nodeVersion;
    childEnv.npm_config_runtime = 'node';

    console.log(`Attempting to auto-fetch ${moduleName} for ${targetPlatform}-${targetArch} (Node ${nodeVersion})...`);
    try {
        await new Promise((resolveFn, rejectFn) => {
            const child = spawn('npm', npmArgs, {
                cwd : fetchDir,
                env : childEnv,
                shell : isWin,
                stdio : 'inherit',
            });

            child.on('error', err => {
                rejectFn(new Error(`Native module download failed: ${err.message}`));
            });

            child.on('close', code => {
                if (code !== 0) {
                    rejectFn(new Error(`Native module download failed with exit code ${code}.`));
                    return;
                }

                resolveFn();
            });
        });

        if (!existsSync(fetchBinary)) {
            throw new Error(`Downloaded package did not include "${moduleBinaryName}" at "${fetchBinary}".`);
        }

        mkdirSync(cachePath, { recursive : true });
        copyFileSync(fetchBinary, cachedBinary);
        if (verbose) {
            console.log(`Cached ${moduleName} native binary at "${cachedBinary}".`);
        }
    } finally {
        rmSync(fetchDir, { recursive : true, force : true });
    }
}

/**
 * @param {string} moduleName */
function getNativeModuleVersion(moduleName) {
    let nativeModuleVersion = dependencies[moduleName];
    if (!nativeModuleVersion) {
        throw new Error(`Unable to determine ${moduleName} version from package.json dependencies.`);
    }

    if (/^[~^]/.test(nativeModuleVersion)) {
        // Always use the exact version listed
        nativeModuleVersion = nativeModuleVersion.substring(1);
    }

    return nativeModuleVersion;
}

/**
 * @param {string} path */
function isDirectory(path) {
    return existsSync(path) && statSync(path).isDirectory();
}

/**
 * Resolve the source binary for a native module, auto-fetching into archCache when needed.
 * @param {string} moduleName
 * @param {string} moduleVersion
 * @param {string} moduleBinaryName
 * @param {string} targetPlatform
 * @param {string} targetArch
 * @param {string} nodeVersion */
async function resolveNativeBinarySource(moduleName, moduleVersion, moduleBinaryName, targetPlatform, targetArch, nodeVersion) {
    const localBinary = resolve(buildDir, `../node_modules/${moduleName}/build/Release/${moduleBinaryName}`);
    if (process.arch === targetArch && process.platform === targetPlatform) {
        return localBinary;
    }

    const cacheDir = resolve(buildDir, '../dist/archCache');
    if (!existsSync(cacheDir)) {
        mkdirSync(cacheDir);
    }

    const nodeMajor = semver.major(nodeVersion);
    if (!Number.isFinite(nodeMajor)) {
        throw new Error(`Unable to determine Node major version from "${nodeVersion}" for native module cache.`);
    }

    const cacheVersion = join(cacheDir, `${moduleName}-${moduleVersion}-${targetPlatform}-${targetArch}-node${nodeMajor}`);
    if (!isDirectory(cacheVersion)) {
        try {
            await populateNativeModuleCache(
                moduleName,
                moduleVersion,
                moduleBinaryName,
                targetPlatform,
                targetArch,
                nodeVersion,
                cacheVersion);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            throw new Error(
                `Unable to auto-fetch native module ${moduleName} for ${targetPlatform}-${targetArch} (Node ${nodeVersion}). ` +
                `Populate "${cacheVersion}" manually if no prebuild exists. ${message}`, { cause : err });
        }
    }

    const sourceBinary = join(cacheVersion, moduleBinaryName);
    if (!existsSync(sourceBinary)) {
        throw new Error(`Unable to copy native module ${moduleName}, binary "${sourceBinary}" does not exist.`);
    }

    return sourceBinary;
}

/**
 * @param {{ name: string, sidecarPaths?: string[], sidecarDependencies?: string[] }} nativeModule */
function copyNativeSidecars(nativeModule) {
    const nativeModuleName = nativeModule.name;
    for (const sidecarPath of nativeModule.sidecarPaths ?? []) {
        const sidecarSource = resolve(buildDir, `../node_modules/${nativeModuleName}/${sidecarPath}`);
        if (!existsSync(sidecarSource)) {
            throw new Error(`Unable to copy sidecar path for ${nativeModuleName}, source "${sidecarSource}" does not exist.`);
        }

        cpSync(
            sidecarSource,
            resolve(buildDir, `../dist/node_modules/${nativeModuleName}/${sidecarPath}`),
            { force : true, recursive : true }
        );
    }

    for (const dependency of nativeModule.sidecarDependencies ?? []) {
        const depSource = resolve(buildDir, `../node_modules/${dependency}`);
        if (!existsSync(depSource)) {
            throw new Error(`Unable to copy sidecar dependency "${dependency}", source "${depSource}" does not exist.`);
        }

        cpSync(
            depSource,
            resolve(buildDir, `../dist/node_modules/${dependency}`),
            { force : true, recursive : true }
        );
    }
}

/**
 * @param {SupportedPlatform} targetPlatform */
function targetBinaryName(targetPlatform) {
    return `${binaryName}${targetPlatform === 'win32' ? '.exe' : ''}`;
}

function macLauncherName() {
    return 'start.command';
}

/**
 * @param {string} dist
 * @param {SupportedPlatform} targetPlatform
 * @param {string} zipName */
function getPackCommand(dist, targetPlatform, zipName) {
    const targetBinary = targetBinaryName(targetPlatform);
    const quote = isWin ? '"' : '\'';
    const q = value => `${quote}${value}${quote}`;
    if (targetPlatform === 'win32') {
        if (isWin) {
            return `powershell Compress-Archive "${dist}/node_modules", "${dist}/README.txt", ` +
                `"${dist}/${targetBinary}" "${dist}/${zipName}.zip" -Force`;
        }

        return `zip -r ${q(`${dist}/${zipName}.zip`)} ${q(`${dist}/node_modules`)} ` +
            `${q(`${dist}/README.txt`)} ${q(`${dist}/${targetBinary}`)}`;
    }

    throw new Error(`getPackCommand: ${targetPlatform} targets are packed with writeTarGz`);
}

/**
 * Pack a Linux or macOS target into a .tar.gz, marking the binary and its launch script as executable.
 * @param {string} dist
 * @param {SupportedPlatform} targetPlatform
 * @param {string} zipName */
function packTarGz(dist, targetPlatform, zipName) {
    const targetBinary = targetBinaryName(targetPlatform);
    const launcher = targetPlatform === 'darwin' ? macLauncherName() : 'start.sh';
    const entries = ['node_modules', launcher, 'README.txt', targetBinary];
    const outFile = join(dist, `${zipName}.tar.gz`);
    if (verbose) {
        console.log(`Writing "${outFile}" (${entries.join(', ')})`);
    }

    writeTarGz(outFile, dist, entries, new Set([launcher, targetBinary]));
}

/**
 * Write a small README to include in the package. On Windows/Mac, simply
 * direct users to the wiki. Add a bit more information about launching
 * on Linux, as it's not "double-clickable" on all variants.
 * @param {SupportedPlatform} targetPlatform
 * @param {boolean} notarized Whether the macOS binary is signed with a Developer ID and notarized. */
function writeReadme(targetPlatform, notarized=false) {
    const recipeHeader = `~\n!\n-:-MARKER EDITOR ${version}\n!\n~\n!\n`;

    const recipeFooter = `
!\n${targetPlatform === 'linux' ? '' : '-:-'}For complete usage instructions,
||visit the wiki at https://github.com/danrahn/MarkerEditorForPlex/wiki\n!\n~`;

    let recipe;
    switch (targetPlatform) {
        default:
            console.warn(`WARN: Unknown platform '${targetPlatform}'. How did we get here?`);
            // __fallthrough
        case 'win32':
            recipe = `-:-Welcome to Marker Editor for Plex!`;
            break;
        case 'darwin':
            if (notarized) {
                recipe = `-:-Welcome to Marker Editor for Plex!
!
${targetBinaryName(targetPlatform)} is signed and notarized by Apple, so it can be run directly. From Terminal:
!
   ~ $ cd /path/to/MarkerEditorForPlex
   MarkerEditorForPlex $ ./${targetBinaryName(targetPlatform)}
!
If macOS refuses to open it anyway, run ./${macLauncherName()} instead, which removes the download
||quarantine before starting ${targetBinaryName(targetPlatform)}.`;
                break;
            }

            recipe = `-:-Welcome to Marker Editor for Plex!
!
IMPORTANT: On macOS, always start Marker Editor with ${macLauncherName()}, not by running
||${targetBinaryName(targetPlatform)} directly. From Terminal:
!
   ~ $ cd /path/to/MarkerEditorForPlex
   MarkerEditorForPlex $ ./${macLauncherName()}
!
${targetBinaryName(targetPlatform)} isn't signed by a registered Apple developer, so macOS blocks it
||until ${macLauncherName()} removes the download quarantine and signs it for this Mac.
!
If you already ran ${targetBinaryName(targetPlatform)} directly and macOS said it couldn't be opened
||(or Terminal printed "Killed: 9"), run ${macLauncherName()} anyway. It recovers from that.
||If macOS still refuses, open System Settings > Privacy & Security and click "Open Anyway".`;
            break;
        case 'linux':
            recipe = `Welcome to Marker Editor for Plex! If double-clicking MarkerEditor doesn't start
||the program, there are a couple ways to launch the editor:
!
1. Via start.sh. Depending on your system, you may have to right-click the file and "Run as a Program",
||or choose to "Execute in Terminal."!!3
2. Open a new terminal window, navigate to the folder with MarkerEditor, and execute it from there:!!3
!
   ~ $ cd /path/to/MarkerEditorForPlex
   MarkerEditorForPlex $ ./MarkerEditor
!
If either fails with "Permission denied", mark them as executable first:
!
   MarkerEditorForPlex $ chmod +x ./MarkerEditor ./start.sh`;
            break;
    }

    writeFileSync(resolve(buildDir, '../dist/README.txt'), new ReadMeGenerator(80).parse(recipeHeader + recipe + recipeFooter));
}

/**
 * On Linux, launching MarkerEditor might not be as simple as double-clicking the binary.
 * Include a simple launch script in addition to the main binary. */
function writeStartSh() {
    const startSh =
`#!/usr/bin/env bash
cd "\`dirname "$0"\`"
./MarkerEditor
`;

    writeFileSync(resolve(buildDir, '../dist/start.sh'), startSh, { mode : 0o755 });
}

/**
 * On macOS, launching an unsigned binary may fail until quarantine attributes are removed
 * and ad-hoc signatures are applied. Include a helper launcher to do that first. */
function writeMacFirstRunCommand() {
    const targetBinary = targetBinaryName('darwin');
    const macLauncher =
`#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "$0")" && pwd)"
BIN="$SCRIPT_DIR/${targetBinary}"

if [[ ! -x "$BIN" ]]; then
    chmod +x "$BIN"
fi

if command -v xattr >/dev/null 2>&1; then
    xattr -dr com.apple.quarantine "$SCRIPT_DIR" 2>/dev/null || true
fi

# Release builds may be signed with a Developer ID. Re-signing those ad-hoc would break them (the hardened
# runtime only loads addons signed by the same team), so only sign builds that don't have a team ID.
TEAM_ID=""
if command -v codesign >/dev/null 2>&1; then
    TEAM_ID="$(codesign -dv "$BIN" 2>&1 | sed -n 's/^TeamIdentifier=//p' || true)"
fi

if [[ -z "$TEAM_ID" || "$TEAM_ID" == "not set" ]] && command -v codesign >/dev/null 2>&1; then
    # Signing the full binary takes a moment, so skip it if it's already signed.
    if ! codesign -d "$BIN" >/dev/null 2>&1; then
        codesign --force --sign - --timestamp=none "$BIN" 2>/dev/null || true
    fi

    if [[ -d "$SCRIPT_DIR/node_modules" ]]; then
        find "$SCRIPT_DIR/node_modules" -name '*.node' -print0 2>/dev/null | while IFS= read -r -d '' addon; do
            codesign --force --sign - --timestamp=none "$addon" 2>/dev/null || true
        done
    fi
fi

# If ${targetBinary} was run directly before this script, Gatekeeper blocked it, and it blocks the next
# launch as well even after the quarantine is removed and the binary is signed. Do a quick test run first,
# retrying if it's killed, so the real launch below isn't the one that gets blocked.
for _ in 1 2 3; do
    if ("$BIN" --version >/dev/null 2>&1) 2>/dev/null; then
        break
    fi

    sleep 1
done

exec "$BIN" "$@"
`;

    writeFileSync(resolve(buildDir, `../dist/${macLauncherName()}`), macLauncher, { mode : 0o755 });
}


/**
 * Remove per-target runtime output before building the next target in a matrix.
 * @param {string} dist */
function clearTargetRuntimeOutput(dist) {
    for (const outputName of ['node_modules', 'README.txt', 'start.sh', macLauncherName(), binaryName, `${binaryName}.exe`]) {
        const outputPath = resolve(dist, outputName);
        if (!existsSync(outputPath)) {
            continue;
        }

        if (statSync(outputPath).isDirectory()) {
            rmSync(outputPath, { recursive : true, force : true });
        } else {
            unlinkSync(outputPath);
        }
    }
}

/**
 * Copy current output files into a target-specific folder for matrix builds without packing.
 * @param {string} dist
 * @param {SupportedPlatform} targetPlatform
 * @param {SupportedArch} targetArch */
function persistTargetOutput(dist, targetPlatform, targetArch) {
    const targetBinary = targetBinaryName(targetPlatform);
    const targetDir = resolve(dist, `targets/${targetPlatform}-${targetArch}`);
    rmSync(targetDir, { recursive : true, force : true });
    mkdirSync(targetDir, { recursive : true });

    cpSync(resolve(dist, 'node_modules'), resolve(targetDir, 'node_modules'), { recursive : true, force : true });
    copyFileSync(resolve(dist, 'README.txt'), resolve(targetDir, 'README.txt'));
    copyFileSync(resolve(dist, targetBinary), resolve(targetDir, targetBinary));

    for (const helperScript of ['start.sh', macLauncherName()]) {
        const helperPath = resolve(dist, helperScript);
        if (existsSync(helperPath)) {
            copyFileSync(helperPath, resolve(targetDir, helperScript));
        }
    }
}

/**
 * Run the package/archive command for a target and wait for completion.
 * @param {string} dist
 * @param {SupportedPlatform} targetPlatform
 * @param {SupportedArch} targetArch */
async function packTarget(dist, targetPlatform, targetArch) {
    const zipName = `${binaryName}.v${version}-${targetPlatform}-${targetArch}`;
    if (targetPlatform !== 'win32') {
        packTarGz(dist, targetPlatform, zipName);
        return;
    }

    const cmd = getPackCommand(dist, targetPlatform, zipName);

    if (verbose) {
        console.log(`Running "${cmd}"`);
    }

    await new Promise((resolveFn, rejectFn) => {
        exec(cmd, { maxBuffer : 100 * 1024 * 1024 }, (err) => {
            if (err) {
                rejectFn(err);
                return;
            }

            resolveFn();
        });
    });
}


/**
 * Build executable artifacts.
 * @param {(message: string) => void} msg
 * @param {SupportedPlatform} targetPlatform
 * @param {SupportedArch} targetArch
 * @param {string?} nodeVersionOverride
 * @param {import('./MacSigning.js').MacSigningConfig?} macSigning Developer ID signing configuration, if any.
 * @returns {Promise<import('./MacSigning.js').MacSigningResult|undefined>} */
async function buildExecutable(msg, targetPlatform, targetArch, nodeVersionOverride=null, macSigning=null) {
    msg('Building exe');
    const targetNodeVersion = await toExe(targetPlatform, targetArch, nodeVersionOverride);
    if (targetPlatform === 'darwin') {
        // postject can't add the SEA blob to every Node binary without breaking it. Fails the build if it can't be fixed.
        ensureValidMachOSea(resolve(buildDir, `../dist/${targetBinaryName(targetPlatform)}`), { verbose });
    }

    msg('Copying native modules');
    await copyNativeModules(targetArch, targetPlatform, targetNodeVersion);

    if (targetPlatform === 'darwin' && macSigning) {
        msg('Signing and notarizing macOS binary');
        return signAndNotarizeMac(resolve(buildDir, '../dist'), targetBinaryName(targetPlatform), macSigning, { verbose });
    }

    if (targetPlatform === 'win32') {
        msg('Applying Windows icon/version');
        if (isWin) {
            applyWindowsResources(resolve(buildDir, `../dist/${targetBinaryName(targetPlatform)}`), { verbose, });
        } else {
            console.warn('Skipping Windows resource stamping because host is not Windows.');
        }
    }
}

/**
 * Copy required native modules for the target platform/architecture.
 * @param {SupportedArch} arch
 * @param {SupportedPlatform} targetPlatform
 * @param {string} nodeVersion */
async function copyNativeModules(arch, targetPlatform, nodeVersion) {
    const nativeModules = [{
        name : 'better-sqlite3',
        binary : 'better_sqlite3.node',
        sidecarPaths : ['lib'],
        sidecarDependencies : ['bindings', 'file-uri-to-path'],
    }];

    for (const nativeModule of nativeModules) {
        const nativeModuleName = nativeModule.name;
        const nativeBinaryName = nativeModule.binary;
        const nativeModuleVersion = getNativeModuleVersion(nativeModuleName);
        const sourceBinary = await resolveNativeBinarySource(
            nativeModuleName,
            nativeModuleVersion,
            nativeBinaryName,
            targetPlatform,
            arch,
            nodeVersion);

        mkdirSync(resolve(buildDir, `../dist/node_modules/${nativeModuleName}/build/Release`), { recursive : true });
        copyFileSync(
            sourceBinary,
            resolve(buildDir, `../dist/node_modules/${nativeModuleName}/build/Release/${nativeBinaryName}`)
        );

        copyFileSync(
            resolve(buildDir, `../node_modules/${nativeModuleName}/package.json`),
            resolve(buildDir, `../dist/node_modules/${nativeModuleName}/package.json`)
        );

        copyNativeSidecars(nativeModule);
    }
}

/**
 * Full pipeline to create MarkerEditor. */
/**
 * Read the macOS signing configuration before the long build steps, so a bad configuration fails fast.
 * @param {SupportedPlatform[]} targetPlatforms */
function readMacSigningConfig(targetPlatforms) {
    if (!targetPlatforms.includes('darwin')) {
        return null;
    }

    const config = getMacSigningConfig();
    if (args.includes('sign') && !config) {
        throw new Error('"sign" was passed, but macOS signing isn\'t configured. See Build/MacSigning.js for the environment variables.');
    }

    return config;
}

async function build() {
    if (showHelp()) {
        printHelp();
        return;
    }

    const msg = (m) => console.log(`\n${m}...`);
    const targetPlatforms = getTargetPlatforms();
    const targetArchitectures = getTargetArchitectures();
    const packRequested = args.includes('zip') || args.includes('pack');
    const macSigning = readMacSigningConfig(targetPlatforms);

    /** @type {{ targetPlatform: SupportedPlatform, targetArch: SupportedArch }[]} */
    const buildTargets = [];
    for (const targetPlatform of targetPlatforms) {
        for (const targetArch of targetArchitectures) {
            buildTargets.push({ targetPlatform, targetArch });
        }
    }

    msg('Removing Previous build output');
    const dist = resolve(buildDir, '../dist');
    if (!existsSync(dist)) {
        mkdirSync(dist);
    }

    for (const file of readdirSync(dist)) {
        // Don't remove previously packaged archives.
        if (file.endsWith('.zip') || file.endsWith('.tar.gz')) {
            continue;
        }

        const fullPath = join(dist, file);
        if (statSync(fullPath).isDirectory()) {
            if (file !== 'archCache') {
                rmSync(fullPath, { recursive : true, force : true });
            }
        } else {
            unlinkSync(fullPath);
        }
    }

    msg('Transpiling to cjs');
    await transpile();

    msg('Minifying client code with webpack');
    await minifyClient();

    const nodeVersion = await getNodeVersion();
    for (const [index, buildTarget] of buildTargets.entries()) {
        const { targetPlatform, targetArch } = buildTarget;
        if (buildTargets.length > 1) {
            msg(`Building target ${index + 1}/${buildTargets.length}: ${targetPlatform}-${targetArch}`);
        }

        clearTargetRuntimeOutput(dist);
        const signing = await buildExecutable(msg, targetPlatform, targetArch, nodeVersion, macSigning);

        msg('Writing README');
        writeReadme(targetPlatform, !!signing?.notarized);

        if (targetPlatform === 'linux') {
            msg('Writing Linux Start script');
            writeStartSh();
        } else if (targetPlatform === 'darwin') {
            msg('Writing macOS first-run launcher');
            writeMacFirstRunCommand();
        }

        if (packRequested) {
            msg(`Packing ${targetPlatform}-${targetArch}`);
            await packTarget(dist, targetPlatform, targetArch);
        } else if (buildTargets.length > 1) {
            msg(`Saving ${targetPlatform}-${targetArch} output`);
            persistTargetOutput(dist, targetPlatform, targetArch);
        }
    }

    msg('Removing transpiled output');
    unlinkSync(resolve(buildDir, '../dist/built.cjs'));
    console.log('Done!');
}

build();
