---
paths:
  - "shared/claudeProvider.ts"
  - "shared/claudeTransfer.ts"
  - "shared/claudeNativeMcp.ts"
  - "shared/claudeGravitonTools.ts"
  - "client/ygg-chat-r/server/headlessServer/routes/claudeMcpRoutes.ts"
  - "client/ygg-chat-r/src/components/SettingsPane/ClaudeMcpSettings.tsx"
  - "client/ygg-chat-r/server/headlessServer/services/claude*.ts"
  - "client/ygg-chat-r/server/headlessServer/persistence/claudeSessionRepo.ts"
---

# Claude Code provider v1

Claude Code is a separate main-chat execution backend. The Agent SDK drives the installed host CLI; Claude owns model execution, tools, native transcript and compaction. Graviton stores a display projection in the existing message/lineage tree and serves its existing streaming/Heimdall interface. Other providers still use ToolLoopService. Graviton's built-in tools reach Claude through an in-process MCP server (see Graviton tools below); Graviton's context loader is not injected. Configured Graviton Stop hooks run host-side after successful response persistence; they are not injected as native SDK hooks.

## Start and continue

Install Claude Code on the host and complete its login in a terminal. Select **Claude Code**, select Haiku/Sonnet/Opus 5.5, and choose a workspace folder before the first send. An explicit `CLAUDE_BRIDGE_BINARY` can select the installed executable. No Graviton token collection or OAuth-token extraction is used. The CLI's authentication/provider environment determines billing; an inherited `ANTHROPIC_API_KEY` may select API billing. Account eligibility and third-party usage terms still apply.

After the first accepted user row, the provider is fixed on inherited ancestry; forks retaining that history inherit it. The provider control is disabled and server admission validates persisted ancestry. The Claude model is not part of the lock: it may change between turns (behind the normal model-switch confirmation), and the native session resumes or forks under the newly selected Claude model. Switching to a smaller-context model on a long transcript leaves overflow handling to Claude. **Branch on the first real user prompt** is a clean-start exception: the editor may choose Claude or another provider/model in either direction, creating an independent execution branch inside the same conversation. Only known launch context/settings notices may precede that prompt; hidden tool activity, compaction and earlier conversation are not clean starts. The new branch drops the source launch scaffolding, starts a fresh Claude session or generates fresh Graviton context for the selected provider, and preserves the original messages/session. Editor choices are discarded on cancel/navigation. Existing raw mid-conversation provider history cannot be imported into Claude. A committed compaction summary is a second explicit handoff boundary: **Branch from summary** accepts a new request/provider/model, creates an independent execution lineage/session, and transfers only summary text with fresh target-provider setup. The normal composer also permits crossing the Claude boundary immediately after a summary in either direction (Claude after a non-Claude summary, or another provider after a Claude summary), including through restored context/settings notices; its next send uses the same explicit summary-branch route. Staying in the same provider family continues ordinarily (a Claude summary keeps its native session). Any subsequent real user/assistant activity closes that composer handoff window. Editing/retrying the first prompt after a summary preserves that handoff. Source messages/sessions are unchanged. Workspace remains fixed per native branch.

SDK `forkSession(session, { upToMessageId })` creates an independent historical session. Shared ancestors remain shared Graviton nodes, with source session/message checkpoint mappings. Only successful completed-turn response checkpoints are resumable/forkable in v1. Root user edit starts a fresh native session with the editor's selected identity; repeat retains inherited identity. Arbitrary tool-block or partial-output cuts are refused instead of silently importing a different context. Native forks do not undo workspace side effects.

Session data is required for continuation; deleting it leaves the Graviton display copy readable but cannot silently start a replacement. Failed/interrupted native execution is marked uncertain; fork from a completed ancestor to recover. Startup-lost `running` state is also treated as uncertain. No external terminal sessions are attached automatically.

## Reasoning slider

The composer reasoning slider applies on each new turn, including continuation and forks. Low, Medium, High and X-High pass the matching SDK `effort` with adaptive thinking; Off explicitly disables extended thinking. Effort, like the model, is not part of the branch's locked provider identity and can change between turns, not during a running turn. Callers omitting both reasoning settings retain Claude's native default. Model/account support and any native effort downgrades remain Claude-owned.

## Tools and permissions

Claude uses its native tools, not Graviton's tool registry or subagent engine. SDK permission requests are routed through DecisionBroker and the existing stream-specific approval UI. Claude permission mode is `default`, or `auto` when the composer approval control is set to Auto (Claude only: Ask → Auto → Allow all; Auto is sent only while Allow all is off, so calls the classifier cannot decide still prompt, and a `claude_auto_unavailable` notice is emitted if the CLI falls back). Chat mode is not native plan mode: Claude can converse and use read/shell tools under the normal approval gate, while an SDK `PreToolUse` hook denies Edit/Write/MultiEdit/NotebookEdit/EnterPlanMode. Both modes send the same tool list. `disallowedTools` (or a bare deny rule) would remove tools from the request, and since tools lead the cached prefix, every mode switch would re-bill the whole transcript. The hook decision outranks Claude's own allow rules, `acceptEdits` and the auto classifier, and applies to child agents. Chat-mode messages end with a one-line note (`CHAT_MODE_NOTE`) that file edits, including through Bash, are disabled; it sits in the new user message, after the cached prefix, and is left off native commands. Bash writes are discouraged by that note, not blocked. A Claude run never persists a mode-notification row after its final response (one would displace the resumable checkpoint): the turn's mode is `meta.operationMode` on its user row and on each response row, and `Chat.tsx` derives the usual Chat/Agent notice below the first Claude user row of a branch and wherever the mode changes (`claudeModeNotices.ts`). The mode can also change during a run; see Live mode switches below. No SDK permission-bypass mode is enabled. Graviton's Ask / Allow all setting is captured at run start: `toolAutoApprove: false` prompts for native permission requests; otherwise the broker auto-approves them. On a Claude run the permission dialog also offers **Auto** (`allow_auto`): it approves that call and returns `setMode: 'auto'`, so the rest of the run goes through Claude's auto classifier, and sets `planControl.auto`, so response rows record `claudePermissionMode: 'auto'` and the branch's next send and a queued successor stay in auto mode. In native plan mode the session switch waits for the approved plan. Allow all outranks it. Allow all on a pending permission persists the originating branch's approval policy before releasing current/future permission waits. Later messages on that branch retain it, including after reload/restart; other branches are not promoted. The composer Ask / Allow all control is branch-scoped. Historical forks inherit only at their cut; fresh summary/clean-start execution handoffs use the host default unless explicitly selected. Admission honors this policy instead of forcing Claude back to Ask on each run. Tools Claude considers safe may execute without prompting. AskUserQuestion is a question, not a permission: in every mode, and even with Allow all, it goes through the broker's clarify channel to the existing clarification panel (`clarify_required`, `claudeQuestionsForClarify`). The question text is the id; the panel's "Write my own answer" stands in for Claude's "Other", and a multi-select question asks for several in the written answer, since the panel picks one option. The answers return to Claude as `updatedInput.answers` (question → chosen label or written text, `claudeAnswersFromClarify`); dismissing the panel denies the call so Claude carries on or asks in prose. In Chat mode, ExitPlanMode asks the user to switch to Agent mode; accepting switches the run's shared mode control, so the edit block lifts for the rest of the run and a queued successor run also starts in Agent mode. The host permission callback also denies the file-edit tools in Chat mode as a backstop, even with Allow all; everything else follows the approval gate.

Claude Code's settings layers still load (`settingSources: ['user', 'project', 'local']`): skills, plugins, CLAUDE.md and permission rules apply, so a tool its `permissions.allow` covers can run without a Graviton prompt. By default Graviton sets `disableAllHooks: true` before launch, including resume and fork, to block unmanaged native hooks without removing Graviton's SDK callbacks. This also disables Claude's configured status line. MCP is off unless Settings turns on Claude Code's own servers (see below). Admin-managed policy/hooks remain Claude-owned and may still run. Native tools get a filtered environment, not Graviton's unrelated app credentials. This is not OS sandbox isolation.

**Settings → Hooks → Claude Code hooks** passively lists declarations in `.claude/settings.json`, `.claude/settings.local.json`, and the active user settings file. It shows only metadata, not commands or credentials. The inventory is not an effective hook list: plugin, skill/agent and managed definitions are not enumerated. Individual approvals are unavailable; the installed CLI and pinned SDK have no verified selective allowlist. **Allow Claude Code hooks** defaults off. Enabling it removes Graviton's block for all workspaces and lets Claude apply its normal hook rules, including for hooks added later. Only the main desktop window can change this host-wide preference. Saving closes parked processes; active runs (including messages already queued into them) retain their launch policy, so stop them if the change needs to take effect before a follow-up. Graviton's `.ygg` hooks and standalone Claude Code are unchanged. Fully restart Graviton after updating to close any older Claude processes. `node scripts/test-claude-hooks-live.mjs` exercises this policy with the installed CLI, a temporary profile, and a loopback model stub (no provider usage).

Native hooks stream as `hook_started` / `hook_progress` / `hook_response` (`includeHookEvents`) and are stored as hook runs with `sourceFile: 'Claude Code'`: tool events on the row of the latest call to that tool, the rest on the current head (the user row for SessionStart/UserPromptSubmit). Exit 2 is recorded as a successful `blocked` outcome. A Skill call's instructions, which Claude adds as a synthetic user message, are kept as a `context_injection` block (`origin: 'claude'`) beside the call; Graviton never re-sends such blocks to Claude. Instruction files Claude loads itself (CLAUDE.md chain, `.claude/rules` including `paths:` matches, `@` imports) arrive through an SDK `InstructionsLoaded` callback and render through the same `ContextInjectionCard`: a load with a `trigger_file_path` sits beside the result of the Read/Edit/Write call on that path ("After step N"), other loads on the next assistant row, unclaimed loads on the final row. The text is read from disk without frontmatter or HTML comments, so it shows the current file, not a byte copy of the model's input. Each file shows once per run. Resumed/forked sessions skip untriggered startup loads, which the session showed when it started. Child-agent loads stay in Claude's transcript. Only the `Read`/`Edit` tools trigger path rules; Bash file access does not.

## Scope limits

- Text and selected-file context only; pasted image attachments are rejected.
- Queued user input and live Chat/Agent switches are supported (see Queued input and Live mode switches below). A manual `/compact` run holds queued input until its summary and accepts a mode switch.
- `/compact` while idle resumes the selected native Claude session and invokes Claude’s own `/compact`. Graviton’s summarizer provider/model/prompt settings are not applied. Active-run manual compaction remains refused; native auto-compaction continues normally. A `/name` Graviton cannot expand is looked up in Claude's command list (a hook-less CLI that gets no prompt): user, project and plugin skills and custom commands lead the prompt for Claude to expand, and the user row records the command and its description (Claude does not stream the expanded body). Claude's built-ins are rejected. As in the CLI, input is a command only when the first word after `/` is a command name (`^[a-zA-Z0-9_][a-zA-Z0-9:_-]*$`, `parseClaudeSlashCommand`); a message that starts with a path such as `/Users/me/plan.md` is an ordinary prompt.
- Graviton's built-in tools reach Claude as described in Graviton tools below; its custom tools and MCP servers are reachable through `custom_tool_manager` and `mcp_manager` (Claude Code's own MCP servers can be enabled; see above). Graviton Stop side-effect hooks run after a successful persisted response (sync/async commands and local API callbacks supported); other Graviton hook lifecycles and Stop-driven model continuation/context injection are not bridged. Failed/aborted runs and manual compaction skip Stop. Host-owned SDK compaction callbacks run beside Claude's own native hooks. Graviton runs recorded before their row exists (UserPromptSubmit, SessionStart, PreCompact) are attached to the user row or compaction summary once it is persisted.
- Native child details remain in Claude's own transcript; parent tool activity/results are projected.
- Direct content edits are rejected; use an edit branch. Notes remain editable. Deletion works like Claude Code's rewind: it cascades, so it cuts the branch back, and `planMessageDeletion` (`persistence/claudeMessageDeletion.ts`) allows the cut only where Claude can continue — at a resumable response checkpoint, at the conversation root, or beside a surviving sibling (for example a regenerated response). Launch scaffolding owned only by a deleted first prompt goes with it. Other cuts (a mid-turn queued message, the only response of a turn, the first prompt after a compaction summary) return 409 `claude_delete_refused`. The next send forks the native session at the checkpoint; an emptied branch loses its `claude_branch_sessions` row and starts fresh. Chat shows Delete on Claude user messages; Heimdall accepts any selection and the server validates it. Claude's native session files are never deleted, and workspace files are not restored.
- The displayed model list is a configured catalog, not verified account entitlement.
- Uses installed CLI plus version-pinned SDK `0.3.309`; no bundled CLI resolution relative to esbuild output.
- A branch's CLI stays open between sends at its head (see Warm sessions); every other run starts its own.

## Graviton tools

When Graviton tools are present the Claude preset receives the shared delegation priorities and REPL handoff guidance, not the full Chat/Agent prompt. Claude subagent exclusions do not block the main Claude model. They block opaque native Agent, Task and Workflow launches through the existing live tool guard. Allowed explicit Claude IDs remain available through the [bridge](claude-bridge-tool.md) unless the entire provider is blocked.

Claude chats can use Graviton's built-in tools. Claude Code accepts host tools only as MCP tools, so Graviton serves them from an in-process MCP server named `graviton` (`type: 'sdk'`: no child process, no port). Claude sees `mcp__graviton__<tool>`. Rows, tool cards, approval prompts and Graviton hooks use the plain Graviton name.

- **Which tools.** Every built-in this host runs (`resolveDefaultInferenceTools`), filtered only by Settings → Tools; unswitched tools keep their default. Nothing is held back because Claude has its own version: the user decides, as for any provider. A tool this host cannot run (for example `browse_web` without a browser engine) is never offered.
- **Live list.** The list is read live (`ChatOrchestrator` dep `claudeGravitonToolStates`, the host `tools` preference domain):
  - Claude reads the list when its CLI starts.
  - A save in Settings → Tools sends `notifications/tools/list_changed` to every running Claude (`onHostExecutionPreferencesSaved` → `ChatOrchestrator.gravitonToolsChanged`). The CLI lists again before its next model call; CLI 2.1.323 did so in about 50–70 ms.
  - A parked warm CLI catches up when the next send claims it. The server records the list it last returned, so the claiming send knows whether Claude is current. If not, it announces the change and waits up to 3 s for Claude to list again (`GravitonMcpServer.sync`); a CLI that does not is closed and the send relaunches.
  - Claude cannot reconnect an in-process server: CLI 2.1.323 answers `reconnectMcpServer` with "SDK servers should be handled in print.ts". Do not use it for this server.
  - A change to the list changes Claude's tool definitions, so the next call re-reads the cached transcript once.
- **Same wrapper as Graviton's loop.** A call runs through the run's `createChatPausingExecutor` around the chat tool executor (`index.ts` `chatToolExecutor`). It applies the same rules as other providers:
  - The usual Ask / Allow all approval; `skill_manager` and manager discovery actions never ask.
  - `plan_md` clarify questions.
  - Graviton's PreToolUse / PostToolUse / PostToolUseFailure hooks, under the plain name. The SDK hook bridge skips Graviton tools so hooks do not run twice. Hook context goes back to Claude with the tool result.
  - Nested `multi_call` / `repl` calls, which re-enter the same wrapper.
  - Claude's own permission callback lets Graviton tools through to this wrapper, so Claude's Auto mode does not apply to them.
- **Modes.** In Chat mode, a tool that needs Agent mode (`requiresAgentMode`) asks to switch through the usual upgrade dialog, as in Graviton's loop. Accepting moves the run to Agent mode; declining returns an error to Claude. Native plan mode is the user's read-only planning, so those tools are refused until the plan is approved.
- **Switched-off tools.** The PreToolUse guard (which outranks Claude's own allow rules and auto mode), `canUseTool` and the server itself each refuse a tool that is switched off, without waiting for the list to refresh.
- **Run context.** A call gets the run's conversation, stream, lineage, workspace, extra roots, mode, signal, tool and bash timeouts, subagent defaults, prompt and effort, and context directories. Run-scoped tools work as follows:
  - `switch_mode` changes the run's mode control. Agent goes through the upgrade dialog; Claude reads the outcome in the result, so no extra notice is sent.
  - `context_status` reads Claude's last main-agent call against the window Claude reported, else the request's context length, else 200K.
  - `subagent` runs a Graviton child agent. Choose a Graviton provider in Settings or use Model managed routing. Claude Code itself is not a Graviton child provider; use the [Claude bridge](claude-bridge-tool.md) for separate native jobs.
- **Rows.** The call's message is the row of Claude's `tool_use`: the CLI tags every `tools/call` with `_meta["claudecode/toolUseId"]`. Claude reads the model channel of the result (`modelContent`, else the persisted copy). The row stores the persisted copy, the text Graviton's own tool cards read, so cards render as for other providers.
- **Cancellation.** A call Claude cancels (`notifications/cancelled`) aborts and gets no response. Stop aborts every call.
- **Warm sessions.** Whether a CLI serves Graviton tools is part of its launch key. Its server is created with the process, and calls go to the run that owns it. While parked, a call is refused.
- **Deferred loading.** Claude Code defers MCP tools behind ToolSearch by default. In a live Haiku turn, Claude found `theme_manager` through ToolSearch, then called it.

Observed on CLI 2.1.323 / SDK 0.3.309 with Haiku: a turn listed a stub tool, called `mcp__graviton__theme_manager` with `_meta` carrying the same id as its `tool_use` block, asked `canUseTool` under the prefixed name, and answered from the result ($0.004). Tool-list probes with no prompt confirmed `list_changed` refreshes and the failing `reconnectMcpServer`. Tests: `claudeGravitonTools.test.ts` (protocol, selection, wrapper, modes, run context, projection, live notice) and the warm sync / relaunch case in `claudeWarmSessions.test.ts`.

## Claude Code MCP servers

Settings → MCP Servers → **Claude Code MCP servers** lets Claude chats use the MCP servers set up in Claude Code itself: `claude mcp add` (user/local scope), a workspace's `.mcp.json`, plugins and the account's claude.ai connectors. Graviton's own MCP servers (the list above it) are not passed to Claude; that is v2. The setting is the host execution-preference domain `claudeMcp` (`shared/claudeNativeMcp.ts`): `enabled` (default off), `claudeAiConnectors` (default on) and `disabledServers`. `ClaudeSessionService` reads it at each run start through the `nativeMcp` dep (`index.ts` → `ChatOrchestrator` → service). Tests and other callers get no reader, so MCP stays off for them.

- **Off:** `strictMcpConfig: true, mcpServers: {}`, as before.
- **On:** `strictMcpConfig: false` and no `mcpServers`, so Claude loads its own configuration. Connectors off adds the flag setting `disableClaudeAiConnectors: true`. A server unchecked in Settings becomes a `disallowedTools` rule `mcp__<server>`, with the server name normalized like the CLI does (`claudeMcpToolServerName`: invalid characters become `_`; for `claude.ai …` names, repeats collapse and edge `_` drop). The CLI still connects a hidden server; only its tools are removed. Changing the list changes the tool prefix, so the next turn re-reads the cached transcript once. Mode switches are unaffected.
- **Calls** to MCP tools reach `canUseTool` like any native tool, so Graviton's Ask / Auto / Allow all and the approval UI apply.
- **Resume guard (CLI #78820):** a resume that first delivers a pending background-task notification can boot without any MCP servers. When a resumed run's fresh `init` lists no servers but an earlier run in this host process listed some, the run emits a `claude_mcp_unavailable` notice. `init` lists only servers known when it is sent: claude.ai connectors are fetched later, so a connector-only setup never trips the guard.

The panel's status, sign-in, reconnect and sign-out go through `ClaudeMcpControlService` (`services/claudeMcpControl.ts`) and `routes/claudeMcpRoutes.ts`:

| Route | Does |
|---|---|
| `GET /api/headless/claude/mcp/status?cwd=` | `mcpServerStatus()` once no server is `pending` (12 s cap). Returns name, status, source, transport, error and tool names. Never returns config (headers, env). |
| `POST /api/headless/claude/mcp/sign-in` `{ name, cwd? }` | `mcpAuthenticate(name)`; returns `{ authUrl, callbackExpected }` for the renderer to open. |
| `POST /api/headless/claude/mcp/sign-in/callback` `{ name, callbackUrl }` | `mcpSubmitOAuthCallbackUrl`, for a redirect that could not reach Claude's listener. |
| `POST /api/headless/claude/mcp/reconnect` `{ name, cwd? }` | `reconnectMcpServer`, then that server's status. |
| `POST /api/headless/claude/mcp/sign-out` `{ name, cwd? }` | `mcpClearAuth` (as `claude mcp logout`). |

Each call starts a short-lived CLI that never gets a prompt (hooks off, nothing persisted), like `nativeCommand()`. `cwd` defaults to the home folder, so the panel shows user, home-local, plugin and claude.ai servers; a project's servers appear in its own chats. `mcpAuthenticate`, `mcpSubmitOAuthCallbackUrl` and `mcpClearAuth` exist in the 0.3.309 runtime (CLI 2.1.318) but not in its `.d.ts`. The service checks for them, and without them the panel shows `claude mcp login "<name>"`. A sign-in keeps its CLI, which holds the OAuth flow and callback listener, until the server reports `connected` or 5 minutes pass. For claude.ai connectors (`callbackExpected: false`), authorization happens on claude.ai, so the service calls `reconnectMcpServer` on each poll. Credentials stay in Claude Code's store and Graviton never sees a token. Host shutdown closes waiting sign-ins (`stopHeadlessSessions`). Only `http(s)` sign-in and callback addresses are accepted.

Limits:
- **Toggling:** Graviton never calls `toggleMcpServer`. In CLI 2.1.318 it writes `disabledMcpServers` / `enabledMcpServers` to Claude's config, which would also change the terminal CLI. A server disabled in Claude Code shows as `disabled` and must be enabled with `/mcp`.
- **Project servers:** a project `.mcp.json` server needs approval in Claude Code first.
- **Environment:** stdio servers get the filtered `claudeProcessEnvironment()`, so a server relying on other inherited variables fails. Put them in its `env` config.
- **Reconnects:** servers connect when a CLI starts: once per warm session (see Warm sessions), or each turn when it relaunches. A failed HTTP server is not retried inside a CLI (CLI #105752), so a reused CLI with a failed visible server is relaunched; Reconnect, sign-in and sign-out in Settings also make the next send relaunch.

Observed on CLI 2.1.318 / SDK 0.3.309:
- Status listed 47 servers (4 connected) without config.
- A Haiku turn with one connector hidden found tools from the other connectors through ToolSearch and none from the hidden one.
- `disableClaudeAiConnectors` left only a plugin server.
- `mcpAuthenticate` on a claude.ai connector returned a `claude.ai/api/organizations/…/mcp/start-auth/…` address.

No completed sign-in and no non-connector OAuth sign-in were exercised.

## Warm sessions

A branch's Claude CLI stays open between runs, so the next send at the head of that branch is pushed into the same process instead of launching a new one: no CLI boot, no MCP reconnects, no reload of skills, plugins and CLAUDE.md. Observed on CLI 2.1.318 with Haiku: first token about 0.8 s on a reused CLI against about 1.8 s on a new one.

`claudeWarmProcess.ts` holds the process (`ClaudeWarmProcess`) and the parked set (`ClaudeWarmRegistry`). `claudeWarmChannel.ts` holds its prompt channel and the shared event reader. `index.ts` passes `claudeWarmConfigFromEnv()` to the orchestrator: `GRAVITON_CLAUDE_WARM_IDLE_MS` (default 10 min, `0` turns warm sessions off), `GRAVITON_CLAUDE_WARM_MAX` (parked CLIs, default 3, longest-unused closed first) and `GRAVITON_CLAUDE_WARM_MAX_AGE_MS` (default 60 min; an older CLI is not parked again, so it relaunches with fresh configuration). Without a config (tests, direct callers) every run starts its own CLI, as before.

**Reuse** needs every one of these:
- The send continues at the row the CLI parked at (`sourceMessageId === headMessageId`): not a fork, edit, retry, summary branch or deletion cut.
- The branch is `ready` with the same native session.
- The launch key is equal. That covers cwd, extra directories, the thinking mode (adaptive or not), MCP options, the plans directory, the executable (realpath and mtime), the hook shape (with or without Graviton hooks), a config epoch, and the mtime and size of `settings.json` / `settings.local.json` under the Claude config dir and the workspace, and of the workspace `.mcp.json`. The epoch is bumped by sign-in, reconnect and sign-out in the Claude MCP panel.

Anything else closes the kept CLI and takes the cold path. The cold path first waits (8 s at most) until the old process has exited, so two CLIs never write one session.

**Per-turn settings** go to the live CLI before the prompt:
- `setPermissionMode` always, since an accepted ExitPlanMode moves the session to `auto` (`default` under Allow all).
- `setModel` when the model changed.
- `applyFlagSettings({ effortLevel, ultracode })`, always with both keys: `null` returns effort to the model default, and `false` turns ultracode off.

With Claude Code MCP on, a CLI with a failed server that is not hidden is relaunched. A setter failure, timeout or exit, or work the CLI starts meanwhile, closes the CLI and takes the cold path. A Stop during the setters fails the send.

**Ownership.** The CLI's `canUseTool` and SDK hooks forward to the run that owns it. While parked, `canUseTool` denies and PreToolUse denies, so the Chat-mode guard never fails open. A reused run treats events as its own only after the CLI reports `command_lifecycle: started` for its prompt. A turn, or another message's start, before that fails the send: "Claude started work this send did not ask for". The branch is then `uncertain`, so the next send forks at the checkpoint.

**Parking.** After a run returns a completed response, its CLI is parked only when all of these hold:
- The run was not stopped.
- No queued message or mode notice is still offered.
- No message was given up on: the 30 s start timeout, or the 10 s wait for a background task's answer turn.
- The CLI's last task list, ambient tasks included, is empty.

A manual `/compact` never parks. While parked, a drainer reads the CLI's events. Idle chatter is dropped: the previous prompt's `completed` lifecycle, rate limits, late hook frames, an empty task list, idle states and status. Anything else means the CLI started work by itself. Graviton then closes it and marks the branch `interrupted`, so the next send forks at the checkpoint instead of appending to a transcript it never saw.

**Stop** kills the CLI at once, ending its turn and background tasks, as before. A stop never reads as a settled run, and a stopped run always throws, even when an earlier turn of the same run already reached `result`.

**Host shutdown** (`stopHeadlessSessions` → `ChatOrchestrator.disposeClaudeSessions`) closes every kept CLI.

**Differences from a CLI per turn**, which are the terminal CLI's own behaviour:
- Claude-owned SessionStart(`resume`) hooks that are still allowed by managed policy run once per process, and SessionEnd only when it closes.
- Startup instruction files load when the CLI starts, so an edit to CLAUDE.md or rules between sends of one warm session reaches Claude as the terminal CLI would handle it. A settings or `.mcp.json` edit relaunches, through the launch key.
- A native hook still open at the end of a run is recorded as `no_response`. Its late frame goes to the drainer.

`claudeWarmSessions.test.ts` drives a fake CLI that behaves as CLI 2.1.318 does in streaming-input mode. Observed live on CLI 2.1.318 with Haiku:
- Recall across a reused turn.
- A new CLI when the thinking mode changed.
- A Stop mid-turn on a reused CLI ended as `uncertain`, with nothing kept.
- The next send forked and recalled.
- The CLI after it was reused again.
- Shutdown closed it.

## Queued input

The composer queues messages on a running Claude turn, through the same `MessageInputQueue` and queue routes as other providers. `ClaudeSessionService` keeps the SDK input stream open and pushes each entry with `priority: 'next'` and its own uuid. Before the push, the orchestrator runs UserPromptSubmit and renders hook context and selected files into the prompt (`claudeQueuedInput` in `chatOrchestrator.ts`). Claude decides when it reads the message:

- At its next tool boundary, the message joins the running turn. Claude sees "The user sent a new message while you were working".
- With no tool boundary left, the message starts a new turn after `result`. The session stays open until no queued entry remains.

The entry stays `queued`, and so cancellable, until Claude sends `command_lifecycle: started`. Only then does Graviton persist the user row, at the current head. The next assistant row is its child, so the tree shows where Claude actually read the message. The native transcript stores a mid-turn message as a `queued_command` attachment, and `getSessionMessages` shows it as a `user` entry with the same uuid.

DELETE on a held entry calls the SDK's `cancelAsyncMessage(uuid)`. This method exists in the pinned 0.3.309 runtime but not in its `.d.ts`, so the service checks for it first. The CLI answers `true`, and sends a `cancelled` lifecycle frame that can arrive first. A message Claude already started cannot be withdrawn; DELETE answers 409. If Claude does not start a held entry within 30 seconds of a turn's end, the entry fails and the run ends.

Limits: slash commands cannot be queued, because Claude would dispatch them as native commands. A manual `/compact` run ends at its summary and never reads its mailbox, so input queued behind it waits there. When the summary is committed and is still the branch head, `claimCompactionSuccessor` (`chatOrchestrator.ts`) starts one successor run from the summary with the first entry as its user message and moves the rest into that run's mailbox. The compaction's `complete` frame carries `continuation: { streamId, parentId }`, and the renderer attaches to that run as it does for a queued send (`queuedStreamId`). Without a successor launcher (no run sessions) the host still refuses this input. Queued images use the same Claude format checks as a normal send. Full access never applies, so a queued `fullAccess` flag is dropped. The parent assistant row of a mid-turn message ends in a `tool_use`, so it stays non-resumable, the same as other tool-block cuts.

`scripts/test-claude-queue-live.mjs` (opt-in, `CLAUDE_PROVIDER_LIVE_TEST=1`) prints the raw SDK lifecycle and native transcript for `next`, `later`, post-result and cancel cases. The opt-in service test `live service: folds, defers and withdraws queued messages on the real CLI` checks the service path.

## Live mode switches

The Chat/Agent control works while a Claude run streams, through the same `POST /api/conversations/:id/operation-mode` route and `OperationModeControl` as other providers. The orchestrator passes the run's control to `ClaudeSessionService`. During a manual `/compact` run the switch waits, like a queued message: the run has no turn to carry it, so the committed summary row records it in `meta.operationMode` (every summary records the mode it ended in). The composer restores that mode and the next send uses it. Graviton providers already accept a switch during manual compaction and persist the `operation_mode_change` row after the summary.

- **Enforcement is immediate.** The `PreToolUse` guard and `canUseTool` read the live mode, so the next tool call follows it, child agents included. A call already past the guard finishes. Switching to Chat denies edit prompts still waiting for approval (`DecisionBroker.reconcileOperationMode`, with Claude's tool names).
- **Claude is told through the queue.** Each queued message ends with the mode Claude should apply from there: a switch notice (`claudeModeSwitchNotice`) if Claude has not been told, otherwise `CHAT_MODE_NOTE` in Chat mode. A switch with no queued message to carry it goes as its own `priority: 'next'` message, but only while a main-agent tool runs, so Claude reads it at that tool's boundary. With no tool running it waits for the next tool or queued message: sent alone, it would start an extra turn after `result`. An accepted ExitPlanMode needs no notice, since its tool result tells Claude.
- **Recorded where Claude read it.** When Claude starts a message that changed its mode, the orchestrator persists an `operation_mode_change` row there (above the user row, if one carried it) and emits `operation_mode_changed`. The rest of the turn continues below it, like a mid-turn queued message, so no response checkpoint is displaced. Queued user rows record the mode they were read in.
- **A switch Claude never read** (none of the above happened before the run ended) is still kept: every response row records `meta.operationMode`, so the final row carries the mode the run ended in, the composer restores it (`selectOperationMode`), and a queued successor run starts in it. Claude learns at the next message, from `CHAT_MODE_NOTE` or the run's Agent prompt.

Edge: a notice pushed in the instant a tool finishes can miss that boundary and start its own turn after `result`; Claude then replies to it. Switching never changes the tool list or the cached prefix (see Tools and permissions).

## Native plan mode

The user can run Claude Code's own plan mode on request: the composer popover's **Plan mode** switch (below Ultracode), or `/plan` (alone it toggles; `/plan <task>` turns it on and sends the task; `parsePlanCommand`). It is sent as `claudePlanMode: true` on Claude requests and works on top of Chat or Agent mode. Claude cannot enter it on its own: EnterPlanMode stays denied in Chat mode and while plan mode is on.

- **Session.** `permissionMode: 'plan'` on a cold launch, `setPermissionMode('plan')` on a warm CLI. It wins over auto mode. The CLI tells Claude through its plan-mode system reminder, so the tool list and cached prefix do not change. The user message ends with `PLAN_MODE_NOTE` instead of `CHAT_MODE_NOTE`.
- **Edits.** The PreToolUse guard and the `canUseTool` backstop allow `Write`/`Edit`/`MultiEdit` only on a `.md` file under `.ygg/plans/` (`isClaudePlanFile`: no `..` escape, no symlink leading out). Every other file edit is denied in plan mode, in Agent mode too. Bash follows the normal approval gate.
- **Approval.** ExitPlanMode always asks the user, even in Agent mode, through the existing `operation_mode_upgrade_required` dialog with the plan attached (**Approve Plan** / **Keep Planning**). Approving turns plan mode off for the rest of the run (`planControl`, shared with the orchestrator so a queued successor run starts without it), switches Chat to Agent, and returns `setMode: 'auto'`, so the plan is carried out under Claude's auto classifier (calls it cannot decide still prompt). Under Allow all it returns `setMode: 'default'`, since every call is approved anyway. The switch sets `planControl.auto`, so a queued successor run is sent with `claudePermissionMode: 'auto'`. Keep Planning leaves the CLI in plan mode.
- **Auto mode per branch.** Unless Allow all is on, every Claude response row records `claudePermissionMode` (`auto` or `default`), so the rows after an approved plan read as `auto`. The composer's Ask → Auto control stores its choice at the selected branch tip (`chat.claudeAutoModeDrafts`, localStorage). `resolveBranchClaudeAutoMode` (`branchClaudeAutoMode.ts`) walks up from the tip like plan mode: a choice at that point wins, otherwise the newest row recording the field, otherwise the session's launch default. The composer and all three send thunks use it (edit and fork sends resolve at their cut).
- **Per branch.** Claude user rows record `meta.claudePlanMode: true` while plan mode is on; every Claude response row and compaction summary records `claudePlanMode` true or false (`runMeta()`), so a response written after an approved plan reads as off. A Claude row without the field ran without plan mode. The toggle and `/plan` store a choice at the selected branch tip (`chat.claudePlanModeDrafts`, kept in localStorage, newest 200), and in the edit composer while editing. `resolveBranchPlanMode` (`branchPlanMode.ts`) walks up from the tip: a choice made at that point wins, otherwise the newest Claude row decides, otherwise off. The composer and all three send thunks use it, so navigating to a branch shows and sends that branch's plan state. There is no lineage-wide choice, unlike Fast mode, because it would outrank the rows that record an approved plan.
- **Card.** `claudeModeNotices.ts` shows a **Plan mode** notice on the user row where it starts and the Chat/Agent notice for the turn after it ends.

## Ultracode and background tasks

The composer popover's **Ultracode** switch (Claude only; it replaced the composer Orchestrator switch, which stays in Settings for Graviton's own subagents) is branch-scoped, like Fast mode: a renderer draft (`chat:claudeUltracodeDrafts`) or the nearest recorded Claude turn determines the setting. Editor choices are local until submitted; the old global toggle isn't used. Enabled Claude requests carry `claudeUltracode: true`, and the session passes `ultracode: true` in its flag `settings`. Ultracode is session-scoped, so every run restates it. Claude may then hand work to its `Workflow` tool. Typing the word "ultracode" in a prompt has the same effect for one turn, through Claude's own keyword trigger. Workflows need an account with Workflows enabled and a model that supports them; Claude owns that check.

A `Workflow` call returns at once ("launched in background"), and the turn usually ends while the workflow runs. When the task ends, the CLI starts a new turn by itself to answer it. That turn opens with a fresh `system init` and has no user message. Its rows are children of the previous response, like a queued message's turn.

- **The session stays open while background work runs.** `background_tasks_changed` (non-ambient tasks, child agents' included) and the main agent's own task bookends decide it. Input and the queue stay open meanwhile, so a message sent during a workflow reaches Claude at once instead of waiting for the run to end. Once a task the main agent launched ends, the session waits up to 10 seconds for the turn that answers it. The CLI 2.1.314 probe also held a closed-input session open for a running workflow, but the SDK documents killing held tasks in that case, so Graviton does not rely on it.
- **Progress shows on the launching call.** `task_started` / `task_progress` / `task_updated` / `task_notification` fold into a `ClaudeBackgroundTask` (`applyClaudeTaskEvent`, `shared/claudeProvider.ts`) stored as `task` on that call's `tool_result` block. Progress writes are coalesced to one per second; start and end write at once. `ToolCallGroupCard` draws it with `BackgroundTaskView`: workflow name, each agent's state, the current step, then the completion summary and usage. `Workflow` calls stay outside collapsed Agent steps. Tasks of child agents (`owned_by_subagent`, on calls Graviton never projected) are not shown; they stay in Claude's transcript.
- **Agents report what they are doing.** The session sets `agentProgressSummaries: true`. About every 30 seconds, the CLI forks each running agent's conversation, using the agent's model and prompt cache, to write a one-line status: `task_progress.summary`, kept as `progress`. Each `task_progress` also gives `last_tool_name`, kept as `lastTool`, and usage. Both fields are dropped when the task ends. The launching call's card shows them. The composer's task list gets them too, through the `background_tasks` event, for every running non-ambient task. That includes tasks a child agent launched, whose calls are never projected. These publishes are limited to one per second.
- **Stop ends them.** Stopping the run makes the CLI kill its background tasks. A task still marked running when the run ends is saved as `stopped`.
- **The composer shows what holds the run open.** The CLI's level signal (non-ambient tasks, child agents' and backgrounded shells included) is forwarded as a `background_tasks` SSE event (`turnActive`, `tasks`), published only while tasks exist and once more when the last ends. It is kept in the run snapshot, so a reconnecting client sees the current set. After `result` the renderer replaces "Composing" with "Waiting on N background tasks". Each popover row shows the task's latest status (the progress summary, or its current step when that differs from the description) and a metrics line: last tool · tool uses · tokens · elapsed. The popover stops one task (`POST /api/conversations/:id/streams/:streamId/tasks/:taskId/stop`, SDK `stopTask`) or tails a shell/Monitor task's last 8 KiB (`GET …/tasks/:taskId/output`, the runtime-only SDK `getTaskOutput`). A task can never outlive its run: a long-lived dev server started by Claude keeps the run open until it is stopped.

`scripts/test-claude-workflow-live.mjs` (opt-in, `CLAUDE_PROVIDER_LIVE_TEST=1`, `CLAUDE_WORKFLOW_SCENARIO=open|closed|keyword|slow-open|slow-closed`) prints the raw SDK task events. The opt-in service test `live service: an ultracode workflow keeps the session and queue open and shows its progress` checks the service path.

## Copied chats

Heimdall's New Chat From Here, Copy and Move never carry a native session to the copy. A Claude branch can be transferred only up to a committed summary; selections ending elsewhere are refused (see `agent_context/agent_heimdall.md`). Copied rows get `meta.transfer` and lose `claude.checkpoint`, and no checkpoint or `claude_branch_sessions` row is copied, so no copy can resume or append to the source session.

In the copy, every continuation from the copied summary is a summary handoff, whatever the provider: the composer sends it as a summary branch, and `runMessage` rewrites an ordinary `send` whose parent is a copied summary (directly or through trailing context rows) into the same branch (`copiedSummaryForSend`). It therefore always gets a new lineage, and a session left on the old lineage by an earlier run is never resumed. Claude starts a fresh session with the summary text; approval uses the host default, as other handoffs do. Messages copied from before the summary are display only: continuing from one is refused with "copied from another chat … continue from the copied summary instead", and Explain is disabled on them. Deletion may cut back to any copied row (`planMessageDeletion`), since none of them resumes a native session.

## Context usage

Each run stores one context snapshot (`ContextUsage`, `provider: 'claude'`, `shared/contextUsage.ts`) as a `context_usage` block on its final response row, and emits it as a `context_usage` SSE event. The composer meter reads it like OpenAI usage (`contextUsageProviderFor`).

- **Context size** is the last main-agent API call: `input_tokens + cache_read_input_tokens + cache_creation_input_tokens + output_tokens`. `ClaudeSessionService` takes it from the `message_start` / `message_delta` stream frames and the assistant envelopes of that `message.id`, merging by maximum, since envelopes repeat the usage with output counted mid-stream. Child-agent frames (`parent_tool_use_id`) are skipped: they have their own context. `inputTokens` includes the cached part, as OpenAI's does; `cachedInputTokens` is cache reads and `cacheCreationInputTokens` cache writes.
- **Window** is `result.modelUsage[model].contextWindow` for the main model, so the meter shows the real window (for example a 200K model) instead of the catalog's 1M.
- **Session totals** (`session`) are summed over `result.modelUsage`, with `costUsd` from `total_cost_usd`. The SDK keeps them per `query()`: a warm CLI carries them across runs, a resumed or forked session continues from its transcript's totals. Cost is the CLI's estimate, not a bill.
- A compaction clears the snapshot until the next call, and `contextUsageAfterCompaction` drops usage from before a committed summary, so the meter falls back to the estimate until the next run completes.
- Per run, not per row: intermediate rows of a run carry no usage. Run statistics and the analytics dashboard, which add up per-row usage, see one sample per Claude run (its last call), not the run's full spend.
- `query.getContextUsage()` (the `/context` category breakdown) is not called.

## Persistence

Migration 12 adds `claude_branch_sessions` (lineage, latest model, locked workspace, native session/state) and `claude_message_checkpoints` (Graviton row to native UUID). `messages.meta` records Claude provenance and existing model selection. API response blocks sharing a native `message.id` aggregate into one Graviton row; native tool results enrich the matching tool-owner row without creating competing execution.

## Validation

Run the focused `claudeSessionService`, `claudeSessionRepo`, `decisionBroker`, and `chatOrchestrator.phase2` headless tests with the matching Electron SQLite ABI. Renderer branch selection/request/model-switch tests cover identity projection. Run native/browser renderer, Electron main and standalone server builds.

Opt-in live smoke (normal account usage, test-created temporary workspace/sessions only):

```sh
CLAUDE_PROVIDER_LIVE_TEST=1 node scripts/test-claude-session-live.mjs
```

It verifies real SDK response UUID retrieval, historical fork/remapping, context recall, source-session independence, native Read and a denied Write callback with no created file. This does not prove full packaged UI or every provider/account configuration.

## Observed implementation checks

On the implementation host (installed CLI 2.1.310 / SDK 0.3.309): live native SDK and actual service tests passed historical fork/recall, independent source transcript, native Read, broker-denied Write with no file created, and broker-approved Write creating the expected file only in the isolated test workspace. Full renderer: 1,202 passed; matching-Electron-ABI headless: 889 passed, one live-test skip, 24 todo; matching-ABI server: 265 passed, one skipped; tools: 494 passed, two skipped. Native/browser renderer, Electron main/mobile and standalone server builds passed. Existing production shared-browser fixture and ten native selection checks passed; these are regression fixtures, not a full Claude UI acceptance test. The default system Node cannot load the existing Electron SQLite binary; dependencies were not rebuilt.

Opus 5.5 reviewed the implementation iteratively and its final pass (`91078bd7-1a81-4926-9cf2-f0dd8cec6db6`, session `12171405-5e5a-467b-8db8-d15761d4b5ab`) reported no remaining blockers for the explicit v1 scope. Accepted issues in transcript guards, approval policy, per-token writes, response aggregation and stopped-run admission were fixed/tested. Rare SDK `supersedes` refusal-fallback display reconciliation, native child detail parity, packaged/Windows and full real-user UI acceptance remain follow-ups. No ZIP/release or push was performed for this feature.

## Native compaction projection and handoff

The SDK `PostCompact.compact_summary` callback captures the generated text; persistence waits for the ordered `compact_boundary` iterator event so buffered pre-compaction output cannot move below the summary. The lineage-aware sink inserts an assistant row tagged `kind: compaction_summary`, `state: committed`, with Claude session provenance, then emits the existing `context_compaction.completed` event. Native tools/reasoning are not replayed as executable history. Missing hook text or missing boundaries fail explicitly rather than publishing an unverified handoff. A summary is not a resumable assistant checkpoint; ordinary same-session continuation after idle manual compaction uses its matching native session, while an explicit summary branch starts fresh.

The `context_compaction.started` indicator follows the stream's `system status: 'compacting'` event, not the `PreCompact` hook. CLI 2.1.318 gives subagent contexts no compaction-event sink, so that status is main-thread only. It repeats every 30 seconds during a long compaction, and only the first one starts the indicator. A background agent's `PreCompact` cannot be told apart: it carries the parent's `session_id` and `transcript_path` and no `agent_id`. Before this change, a background agent compacting its own context showed the main chat as compacting, and the indicator never cleared. Graviton's own PreCompact hooks still run from that hook, so they may also run for a background agent's compaction. `PostCompact` is not sent for subagents. If a main turn reaches `result` with the indicator still set, it is cleared as failed ("Claude compaction did not complete").

Observed on installed CLI 2.1.310 and pinned SDK 0.3.309: native `/compact`, PostCompact callback with `disableAllHooks: true`, persisted service summary and immediate same-session recall passed with synthetic test sessions. Native `getSessionMessages` omits pre-compaction live-chain rows, but exact historical `forkSession(upToMessageId)` still works and excludes later-only context; missing cuts reject. `scripts/test-claude-compaction-live.mjs` provides opt-in SDK coverage; the opt-in `claudeSessionService` test exercises actual service projection. Automatic-compaction callback/order is regression-tested with SDK fixtures, not a live context-limit run. No private session JSONL parsing is used.

## Resume after an unclean stop

A CLI resumed from a session whose process died with background shell commands running (CLI 2.1.332) first runs a turn of its own: a `<task-notification>` that those tasks did not finish. That turn makes no model call and ends with `result` before the run's prompt starts. `ClaudeSessionService` skips a `result` that arrives before `command_lifecycle: started` for the run's own prompt, while the run has produced nothing, on a CLI that reports lifecycles. The prompt must then start within 30 seconds or the run fails with "Claude did not start this message". Before this, that `result` ended the run with "Claude ended without a completed response" and killed the real turn, on every retry (2026-11-25).

A send whose parent has no native checkpoint because the previous run failed before Claude answered (its user row, Graviton's error row) forks at the nearest completed response above those rows. A Claude row that is a mid-turn or partial cut is still refused.

Tests: `claudeWarmSessions.test.ts` (Claude resume after an unclean stop) and `claudeSessionService.test.ts` (Claude send after a failed run).
