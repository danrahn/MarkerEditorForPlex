# Building the Marker Editor Package

> **NOTE**: Building isn't necessary outside of preparing packages for release. Consumers should only need to download the latest pre-built [release](https://github.com/danrahn/MarkerEditorForPlex/releases), and even if a binary isn't available for a specific platform, the ["From Source"](https://github.com/danrahn/MarkerEditorForPlex/releases) instructions should allow this program to run without any manual building.

The build process uses [@yao-pkg/pkg](https://www.npmjs.com/package/@yao-pkg/pkg) (SEA mode) to create binaries for various platforms. The simplest way to start a build is to run

```bash
npm run build
```

Which will attempt to create a package based on the current system architecture and latest LTS version of Node.js. Other options are outlined below.

## Usage

```
npm run build -- [platform] [arch] [compress] [pack] [version [VERSION]] [verbose] [debug]

    platform           Target platform. Defaults to host platform.
                       You can provide multiple values to build for multiple platforms.
                       Valid options are
                         Windows: win32, win, windows
                         Linux:   linux
                         macOS:   darwin, macos, mac, osx

    arch               The architecture to build for. Defaults to system architecture.
                       You can provide multiple values to build multiple architectures.
                       Valid options are
                         Intel 64-bit: x64, amd64, x86_64
                         Intel 32-bit: x86, ia32 (only tested on Windows)
                         ARM 64-bit:   arm64, aarch64

    pack               Create a zip/tgz of the required files for distribution.

    version [VERSION]  Override the baseline version of Node.js to build. Defaults to
                       latest LTS version.
    
    verbose            Print more verbose output during the build process.

    debug              Pass --debug through to pkg when building the executable.
```

## Packaging Notes

On Windows, icon/version resource edits are applied automatically during build using `resedit` (resedit-js).

One thing that can't be packaged directly into the binary are native packages like `better-sqlite3`. Because of that, a minimal node_modules folder is packaged alongside the main binary, containing native addons that will be loaded by the OS.

Webpack emits cache-busted browser bundles (`dist/index.<hash>.js` / `dist/login.<hash>.js`) and generated HTML (`dist/index.html` / `dist/login.html`). The pkg asset list includes these `dist/*` outputs (plus hashed CSS/SVG assets under `dist/Client/Style` and `dist/SVG`) so packaged binaries can serve them from the bundled snapshot.

Direct flag usage is also supported:

```bash
node Build/build.js [platform] [arch] [compress] [debug]
```

- `compress` enables Brotli compression for SEA content.
- `debug` passes `--debug` to pkg for executable generation.
- Cross-platform targets are supported via platform arguments.

Because the binaries aren't signed, macOS probably won't allow the binary to run out-of-the-box, so an extra script, `start.command`, is bundled. It's a first-run helper that:

1. Removes quarantine attributes from the extracted folder.
2. Applies ad-hoc signatures to `MarkerEditor` (if it isn't already signed) and bundled `.node` files.
3. Runs `MarkerEditor --version` as a quick test, retrying up to three times. If the user ran `MarkerEditor` directly before `start.command`, Gatekeeper blocked it, and it also blocks the first launch after the quarantine is removed and the binary signed. The second launch succeeds, so the throwaway test run absorbs that block.
4. Launches `MarkerEditor`.

The packaged README tells macOS users to always start with `start.command`. Without a Developer ID signature and notarization, there's no way to make a downloaded `MarkerEditor` launch cleanly on its own.

### Developer ID signing and notarization

macOS builds are signed with a Developer ID (hardened runtime, plus the JIT entitlements V8 needs) and notarized whenever signing is configured through environment variables. Pass `sign` to make it mandatory, so a release build fails instead of silently producing an unsigned binary. A notarized build gets a README that tells users to run `MarkerEditor` directly, and `start.command` leaves Developer ID signatures alone.

Set the variables below in the shell, or copy `Build/signing.env.example` to `Build/signing.env` (ignored by git) and fill it in. The build loads that file automatically, and variables already set in the shell take precedence. The variables only hold paths: keep the certificate, its password file and the notary key outside the repo.

On any build host (including Windows), with [rcodesign](https://github.com/indygreg/apple-platform-rs/releases):

| Variable | Value |
|---|---|
| `MARKER_EDITOR_MAC_P12` | Path to the Developer ID Application certificate and key, exported as `.p12` |
| `MARKER_EDITOR_MAC_P12_PASSWORD_FILE` | Path to a file whose first line is the `.p12` password |
| `MARKER_EDITOR_MAC_NOTARY_KEY` | Path to the JSON from `rcodesign encode-app-store-connect-api-key -o key.json <issuer-id> <key-id> AuthKey_<key-id>.p8`. Without it, builds are signed but not notarized. |
| `MARKER_EDITOR_RCODESIGN` | Optional path to `rcodesign`, if it isn't on the `PATH` |

On a macOS build host, with the keychain and Apple's tools instead:

| Variable | Value |
|---|---|
| `MARKER_EDITOR_MAC_SIGN_IDENTITY` | Keychain identity, e.g. `Developer ID Application: Name (TEAMID)` |
| `MARKER_EDITOR_MAC_NOTARY_PROFILE` | Profile created with `xcrun notarytool store-credentials`. Without it, builds are signed but not notarized. |

Apple can't notarize a bare executable, so the build zips the signed binary and its native addons, submits the zip, and waits for Apple's verdict. A rejected submission fails the build and prints Apple's notarization log. The ticket can't be stapled to a bare binary, so Gatekeeper looks it up online the first time the binary runs.

All-in-one release matrix example (build + pack for win/mac/linux x64+arm64):

```bash
node Build/build.js compress win mac linux x64 arm64 pack
```

or,

```bash
npm run build-all
```

## Cross-Compiling

Cross-compiling (e.g. building an ARM64 package from an AMD64 machine) is supported, including native module sidecars used by this project (`better-sqlite3`).

When the build target differs from the host target, the build script attempts to auto-fetch matching prebuilt native modules (currently only `better_sqlite3.node`) and caches it in:

`dist/archCache/{module}-{version}-{platform}-{arch}-node{major}/{module_binary}.node`

For example:

`dist/archCache/better-sqlite3-12.10.0-win32-arm64-node24/better_sqlite3.node`

If no upstream prebuild exists for a target, manually place the compiled `*.node` file in that cache folder and rerun the build.