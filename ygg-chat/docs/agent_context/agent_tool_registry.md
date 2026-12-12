---
paths:
  - "shared/builtinToolDefinitions.ts"
  - "client/ygg-chat-r/server/headlessServer/services/contextStatusTool.ts"
  - "client/ygg-chat-r/server/headlessServer/services/operationModeSwitchTool.ts"
  - "client/ygg-chat-r/server/builtinToolRegistry.ts"
  - "client/ygg-chat-r/server/headlessServer/index.ts"
  - "client/ygg-chat-r/src/features/chats/toolDefinitions.ts"
  - "client/ygg-chat-r/server/tools/customTool*.ts"
  - "client/ygg-chat-r/server/mcp/**"
  - "shared/claudeGravitonTools.ts"
---

# Agent Context: Tool Registry

Last reviewed: 2026-06-16

## Purpose

Documents how built-in, custom, and MCP tool definitions are exposed to the model/runtime and rendered in the app.

## When to Open This File

Use this when changing:
- tool schemas or visibility;
- model-visible tool lists;
- custom/MCP tool merging;
- built-in tool definitions shared between renderer and Electron.

## Key Files

- `client/ygg-chat-r/src/features/chats/toolDefinitions.ts`: merged frontend tool registry.
- `shared/builtinToolDefinitions.ts`: shared schemas for built-in tools.
- `shared/types.ts`: tool definition and call/result contracts.
- `docs/tool-permissions.md`: permission flow overview.
- `client/ygg-chat-r/server/tools/*`: built-in tool implementations.
- `client/ygg-chat-r/server/tools/customToolLoader.ts`: custom tool definition loading.
- `client/ygg-chat-r/server/mcp/*`: MCP tool discovery/management.

## Runtime Context

- The model sees tool schemas built from the active registry.
- `repl` is a branch-shared (parent and children) composite dispatcher, not a leaf job: invoke stores nested results via the caller's policy-aware executor; synchronous QuickJS exec processes stored values, while opt-in async exec can chain allowlisted read-only tools in an isolated script. Use show to reveal bounded output. See [REPL tool](../repl-tool.md) for scope, limits, direct-only exceptions and restart behavior.
- Built-in tools have shared schemas and server-owned implementations hosted by the local server. `multi_call` is a headless-server composite implementation rather than a `toolOrchestrator` leaf handler: it expands nested calls and sends each through normal policy-aware execution.
- `context_status` is an enabled, no-argument read-only built-in intercepted in-process by `server/headlessServer/services/contextStatusTool.ts`. `ToolLoopService` supplies a run-local meter callback; direct calls and nested `multi_call` use the invoking run's history/provider/model, never renderer navigation. It bypasses interactive permissions and is allowed in Chat mode. It calculates headroom against `totalContextLimit` (model/configured window, not credits) and returns only remaining tokens, rounded whole-number remaining percent, and a brief approximation note.
- `switch_mode` (`mode: chat|agent`, `reason`) is a main-chat built-in intercepted in-process by `server/headlessServer/services/operationModeSwitchTool.ts`. `ToolLoopService` supplies a run-local switcher only when the run has `modeControl`. It is allowed in Chat mode and bypasses ordinary permission prompts, because leaving Chat mode goes through the operation-mode upgrade dialog. See `agent_chat_pipeline.md` § Live operation-mode changes.
- Renderer-selected schemas exclude custom tools; discover/invoke them through `custom_tool_manager`. Server requests omitting `tools` also use built-in-only defaults. Installed custom descriptions/schemas are disclosed through manager search/get results only.
- MCP tools are discovered/invoked through the stable `mcp_manager` schema (`list`, `list_tools`, `invoke`). Individual MCP schemas appear only in discovery tool results, never in model tool definitions. Shared policy, request shaping and the loop strip direct MCP schemas, including legacy client inputs/refresh hooks. Settings/iframe registries and direct host handlers remain available separately.

## Important Invariants

- Tool schema names must match execution names exactly.
- Keep shared schemas in sync with server implementations and utility-runtime registrations.
- `mcp_manager`, `custom_tool_manager`, and `skill_manager` are available in Chat and Agent modes, including invocation actions. Manager availability does not bypass normal tool approval or unattended-subagent auto-approve gates. Direct MCP tools remain unavailable in Chat mode.
- Do not expose unsafe capabilities without permission and operation-mode gates.
- App/iframe permissions are separate from normal model tool visibility.

## Extension Points

- Add built-ins by updating shared definitions, server implementation/registration, headless built-in and OpenAI allowlists, applicable utility-runtime registration, and tests.
- `claude_bridge` is a server-owned built-in for resumable Claude CLI conversations. Default reviews are read-only. Explicit agent turns require desktop opt-in and the approved parent dispatcher, with native editing and delegation, not Graviton child tools. Global metadata discovery/name lookup finds existing sessions across directories; explicit resume/fork attaches history to the caller. Cross-workspace content and execution require trusted Full access. `models` exposes documented choices (not account entitlements); `model` persists across turns and allows between-turn switching while preserving history. It runs asynchronous jobs outside the utility process, is excluded from child tool sets, and shuts down with the server. Main-chat `wait` registers immediate, job-specific result delivery via watcher continuation instead of blocking/polling; non-chat callers wait for job completion or caller cancellation without a separate wait-duration argument. See [Claude bridge](../claude-bridge-tool.md) for storage limits, ownership, permissions and live validation.
- Add custom tool capabilities in custom tool loader/manager and docs.
- Add MCP visibility changes in MCP manager/routes and frontend merge logic.
- Claude chats get every switched-on built-in as `mcp__graviton__<tool>`, served in-process by `services/claudeGravitonTools.ts` through Graviton's own per-call wrapper. The Settings → Tools switches apply there live. A new built-in reaches Claude automatically; if it reads run context from `ToolExecutionContext`, supply it in `claudeSessionService.ts` too. See `../claude-provider-v1.md` § Graviton tools.

## Testing and Validation

- Built-in tool changes: `npm --prefix client/ygg-chat-r run test:tools`.
- Schema/type changes: `npm --prefix client/ygg-chat-r run build:electron`.
- Manual check that model-visible tool list contains expected definitions and excludes hidden tools.

## Related Docs

- `agent_local_tools_runtime.md`
- `agent_custom_tools.md`
- `agent_html_iframe_apps.md`
- `docs/tool-permissions.md`

## Search-first progressive disclosure

All three managers support `action: "search"`, required `query` (literal, case-insensitive, all words), `limit` (default 20, range 1–100) and `offset` (default 0). Results expose only matching entries, `totalCount` and optional `nextOffset`. Custom search returns summaries; use `get` for selected schemas. Skill search returns summaries; use `activate` for instructions. MCP search connects enabled servers on demand (optional server `name` scope), excludes app-only tools and returns matching tool schemas with `serverName`; `serverErrors` reports partial catalog coverage. No tool is invoked by search. MCP and custom schemas are not inserted into initial model tool definitions; existing UI registries/host execution remain separate.
