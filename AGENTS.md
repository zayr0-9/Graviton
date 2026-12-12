# Graviton agent instructions

## macOS builds in time-limited shells

For a local `npm run build:mac` request under the Graviton harness's 180-second command limit, **start with the staged equivalent** in [the desktop build guide](ygg-chat/client/ygg-chat-r/scripts/BUILDING.md#macos-builds-in-time-limited-shells). Run each stage in a separate, sequential shell call with its own timeout. Do not try the combined command first or chain the stages in one shell. Stop on failure; resume only from verified, current outputs.

Build in the requested worktree with real workspace and app `node_modules` directories. Cross-worktree directory symlinks can silently omit native modules from the package. Validate the packaged app and ZIP before reporting success. Never publish, replace the installed app, or bump the version unless requested.
