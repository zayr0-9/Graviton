# Desktop build performance

`npm run build:mac` still produces the ZIP used to test on another Mac. The
release targets, signing settings, updater metadata and native rebuild remain
unchanged. Windows/Linux/CI packaging use the same dependency filter.

## macOS builds in time-limited shells

The normal `npm run build:mac` is fine in an unrestricted terminal. In Graviton's 180-second shell, use the equivalent stages **from the start**, one command per tool call, in order, from `ygg-chat/client/ygg-chat-r`. Do not run competing builds or tests alongside them. Check the current `package.json` and `scripts/build-electron.mjs` if the script changes.

Before packaging, make sure both `ygg-chat/node_modules` and `client/ygg-chat-r/node_modules` are real directories in this worktree. Symlinking these directories to another checkout can make electron-builder omit hoisted native dependencies even on exit code 0. Normal workspace links inside those directories are expected.

```sh
NODE_OPTIONS=--max-old-space-size=6144 npm run build:electron
NODE_OPTIONS=--max-old-space-size=6144 npm run build:electron:main
NODE_OPTIONS=--max-old-space-size=6144 npm run build:browser-client
node_modules/.bin/electron-builder --mac dir --publish never
node scripts/test-packaged-browser.cjs
node_modules/.bin/electron-builder --mac zip --prepackaged release/mac-arm64/Graviton.app --publish never
unzip -tq "release/Graviton-$(node -p 'require("./package.json").version')-mac-arm64.zip"
```

These paths and the smoke script target Apple Silicon. Use the actual architecture and output paths on other Macs. Leave native rebuilding enabled unless the installed binaries have already been verified against the target Electron ABI and architecture; only then may the directory stage use `--config.npmRebuild=false`. Never use `--prepackaged` with a stale or unverified app. If a stage times out, confirm the process has stopped, check source freshness, then rerun the unfinished stage. Check the ZIP, version, signature and packaged native modules; an intact ZIP alone does not prove a usable app.

## Update feed (GitHub Releases)

`electron-builder.json` publishes with `provider: github` (`zayr0-9/Graviton`), which
electron-builder bakes into `resources/app-update.yml`. `electron/main.ts` does not call
`setFeedURL`. CI packages with `--publish never`; the `publish_release` job is the single
uploader and must attach every `latest*.yml`, `*.blockmap`, `*.zip`/`*.dmg` (macOS),
`*.deb` (Linux) and `*.exe` (Windows). The repo must be public. macOS builds are
unsigned, so on macOS the app only checks for updates and links to the release page.

## Build scheduling and checks

`build:electron:parallel` runs the renderer and Electron/main build branches
concurrently. Both must succeed before packaging. Electron and mobile typechecks
remain sequential within the main branch; their independent incremental caches
live in `node_modules/.tmp/`. The five esbuild jobs run with a two-job limit.
No typecheck is skipped. A failing task stops further scheduling, waits for active
writers, and returns a failure so packaging cannot consume partial outputs.

## Runtime dependency packaging

`runtime-packaging.mjs` is an electron-builder `beforePack` hook. It retains:

- `better-sqlite3`, `keytar`, `node-pty`: native bundle externals.
- `sqlite-vec`: loaded dynamically, with the installed target extension package.
- `electron-updater`: conservatively retained with its resources/dependencies.
- Their installed dependency/peer/optional dependency closure, including nested
  versions and native build helpers.

Everything else is already represented in renderer/main/utility bundles and is
excluded from the packaged **node_modules**, not removed from the development
installation. Existing app asset filters and unpacking rules still apply. This
avoids staging another copy of the dependency tree or changing the source npm
manifest/lockfile. Builder still discovers the full tree and rebuilds natives;
the optimisation reduces copying, ASAR creation, signing and ZIP compression.

When adding an external or dynamically required package, update `runtimePackages`
and validate the packaged app, not just development resolution. Custom tools
must carry their own dependencies. Cross-architecture packaging requires the
matching sqlite-vec package to be installed, as well as correct native binaries.

## Validation

From this directory's parent:

```sh
node --test scripts/build.test.mjs
npm run test:server -- server/__tests__/localAnalyticsWorkerPackaging.test.ts
npm run build:mac
```

The regression tests use electron-builder's installed file matcher to verify
runtime inclusion, renderer exclusions, nested dependencies, and that `.env`,
source trees and old release archives are not accidentally included. They also
verify bounded concurrency and error gating.

After packaging, smoke-test database access, vector search, analytics, terminal,
credential storage, updater, mobile UI, REPL and custom tools on the destination
Mac. Do not treat an isolated packaging run using old compiled bundles as a
validated build of the latest source.
