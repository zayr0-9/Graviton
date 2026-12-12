---
paths:
  - "client/ygg-chat-r/src/hooks/useConversationSnapshotCoordinator.ts"
  - "client/ygg-chat-r/src/features/chats/conversationSnapshotCoordinator.ts"
  - "client/ygg-chat-r/src/containers/Chat.tsx"
  - "client/ygg-chat-r/src/components/ChatSelection/**"
  - "client/ygg-chat-r/src/features/chats/chatSelection*.ts"
  - "client/ygg-chat-r/src/components/ParallelChatPane/**"
---

# Agent Context: Chat Container

Last reviewed: 2026-08-01

## Purpose

Documents `client/ygg-chat-r/src/containers/Chat.tsx`, the main chat screen/container. This file coordinates conversation loading, message rendering, branch selection, streaming UI, composer behaviour, Heimdall panel integration, local agent controls, and many chat-level modals/settings.

## When to Open This File

Use this when changing:
- the main chat page layout or split-pane behaviour;
- conversation route handling;
- React Query-to-Redux message/tree synchronization;
- message rendering/virtualization or auto-scroll behaviour;
- composer send/branch/retrigger/attachment/IDE-context flows;
- Heimdall visibility, node selection, or chat/tree synchronization;
- model/provider/reasoning/image controls shown around the composer;
- chat-level modals such as tool permission, plan clarification, auth, delete, settings, jobs.

## Key Files

- `client/ygg-chat-r/src/containers/Chat.tsx`: main container and UI orchestration.
- `client/ygg-chat-r/src/components/ChatMessage/ChatMessage.tsx`: individual message rendering/actions.
- `client/ygg-chat-r/src/components/Heimdall/Heimdall.tsx`: conversation tree panel rendered by Chat.
- `client/ygg-chat-r/src/components/ParallelChatPane/ParallelChatPane.tsx`: session-only secondary branch transcript.
- `client/ygg-chat-r/src/features/chats/chatActions.ts`: send/branch/edit/delete/stream thunks.
- `client/ygg-chat-r/src/features/chats/chatSlice.ts`: chat Redux state and reducers.
- `client/ygg-chat-r/src/features/chats/chatSelectors.ts`: selected/display messages, stream selectors, Heimdall selectors.
- `client/ygg-chat-r/src/hooks/useQueries.ts`: React Query hooks for conversations/messages/models.
- `client/ygg-chat-r/src/features/chats/pathUtils.ts`: message branch path helper.
- `client/ygg-chat-r/src/features/ideContext/*`: IDE extension/file context consumed by the composer.

## High-Level Responsibilities

`Chat.tsx` is intentionally an orchestration component. It owns:
- URL conversation/project parsing and navigation.
- Fetching message/tree data via React Query and mirroring it into Redux.
- The virtualized scrollable message list.
- Current branch/focused-message path coordination.
- Composer local input state, send controls, slash commands, and attachments.
- Provider/model/reasoning/image/local-agent options.
- Heimdall split-pane layout, visibility, and node-selection callback.
- Autoscroll, scroll-to-focused-message, and streaming anchor preservation.
- Chat-level modals and confirmation flows.

Because this file is large, prefer small focused edits and extract helpers/components only when the existing architecture already supports it or the edit would otherwise increase complexity.

## Route and Conversation Identity

Chat reads route params:

```ts
const { id: conversationIdParam, projectId: projectIdParam } = useParams()
const conversationIdFromUrl = conversationIdParam ? parseId(conversationIdParam) : null
const projectIdFromUrl = projectIdParam === 'null' ? null : projectIdParam || null
```

`currentConversationId` in Redux is set from the URL. If no URL conversation exists, Chat dispatches `initializeUserAndConversation()`.

## Storage

All conversations are local. There is no storage mode to resolve: message fetches and mutations always use the local host (`/api/app/*` or the local `/api/gw/*` facade). The legacy `storage_mode` column stays in SQLite and list queries keep filtering on `'local'`.

## Message and Tree Loading Flow

1. `useConversationSnapshotCoordinator(conversationIdFromUrl)` starts an authoritative persisted fetch on every Chat route entry.
2. A same-conversation remount (for example Settings → Back) retains Redux messages, Heimdall, path, and live stream state. Only an actual A → B switch clears visible state.
3. The coordinator generation-gates requests, reconciles fetched rows with active-stream/terminal-lease-protected Redux rows, and treats other fetched omissions as authoritative deletions.
4. It rebuilds Heimdall with `buildConversationTree()` and dispatches one `conversationSnapshotApplied` action so messages/tree/path change atomically.
5. Only accepted snapshots are written to the exact React Query key; raw or superseded responses never enter the cache.
6. In Electron and attached browsers with Heimdall and the parallel pane closed, loads and refreshes request `scope=branch`. The host sends the selected ancestry/continuation with normal enrichment and only ID/revision pairs for omitted rows. Matching loaded siblings survive; missing or stale ones are not mistaken for current bodies. Explicit targets win over the current/remembered tip. A bounded hint scoped to the Electron profile/user or browser host/user survives reloads without changing another device's selection. Opening Heimdall requests the legacy full snapshot for its search, notes and subtree actions, but only when the accepted snapshot is still partial (`retained` set): `useConversationSnapshotCoordinator` reads `branchOnly` at request time, so toggling Heimdall (a modal on phones) never reloads by itself, and closing it never refetches. A branch read whose retained siblings are all cached at the same revision is accepted as complete (`retained` cleared), so reopening stays instant. Large finite tree responses negotiate gzip; SSE is unchanged. Mounted transcript rows hydrate attached images on demand.
   A branch read also passes `window=80` (`BRANCH_SNAPSHOT_WINDOW`): the newest 80 rows of the branch arrive complete, older rows arrive compacted (`server/headlessServer/persistence/messageBodyCompaction.ts`). A compacted row keeps its topology, prose, usage, a thinking preview and every small scalar (paths, commands, ids, short results), so process grouping, todo and workspace tracking and the context meter (`body_omitted_chars`) see the same shape before and after hydration; only large payloads are dropped and the row is flagged `body_omitted`. Chat hydrates flagged rows as they enter the virtualizer's rendered range through `hydrateMessageBodies` (`GET /api/app/conversations/:id/messages/bodies?ids=`, batched, in-flight ids deduplicated) and `messageBodiesHydrated` installs them; `ChatMessage` shows a "Loading full message…" line and disables Edit until then. Heimdall transfers hydrate selected rows before copying bodies. Reconciliation keeps a hydrated live row over a compacted fetched row of the same revision, so a refresh never regresses what is on screen. The tree and bodies responses carry `Cache-Control: private, no-cache` plus an ETag, so a reload of an unchanged conversation is a 304. Coverage: `appAutomationRoutes.messagesTree.test.ts`, `messageBodyCompaction.test.ts`, `messageBodyHydration.test.ts`, the reducer/reconciliation/coordinator tests, and `scripts/test-browser-workspace.cjs --branch-loading` (hydration of a compacted ancestor in the production renderer).
7. Project conversations from React Query are mirrored into Redux via `conversationsLoaded(projectConversations)` so current conversation metadata is available to selectors and prompts.

## Rendering Pipeline

### Source message sets

- `conversationMessages`: flat Redux messages for the current conversation.
- `displayMessages`: selector-derived current branch display messages. It filters to `currentPath` and normally hides `ex_agent` messages unless persistent-agent messages should show.
- `renderableMessages`: local filter of `displayMessages` that removes invalid/null rows and generated-image path hint messages.

### Parsed message payload cache

`parseMessageDataForRender(msg)` normalizes:
- `tool_calls` from string/object into arrays;
- `content_blocks` from string/object into ordered block arrays;
- legacy `thinking_block` diagnostics.

Results are cached by a signature derived from message IDs, update timestamps, content, blocks, tool calls, thinking, notes, and artifact counts.

### Virtual rows

Chat builds `MessageRenderRow[]`:
- normal message rows;
- optional grouped process-only agent/tool/reasoning runs when `chat:groupToolReasoningRuns` is enabled.

Then it builds `VirtualRenderRow[]` including:
- message rows;
- optimistic user message;
- optimistic branch message;
- live streaming row;
- generation loader row.

The list is rendered with `@tanstack/react-virtual` and measured row heights. Use stable keys (`message-${id}`, `group-${id}`, etc.) to prevent scroll jitter.

## Streaming UI and Autoscroll

Chat consumes branch-aware stream selectors from Redux:
- `selectCurrentViewStream` for the stream relevant to the current branch/view;
- a local `pendingViewStreamId` fallback to avoid flicker before selectors catch up.

Important refs:
- `userScrolledDuringStreamRef`: disables bottom following after user scroll intent.
- `streamingRowAnchorOffsetRef`: preserves the live streaming row position while final text grows.
- `finalTextStreamingStartedRef` / `hasFinalTextStreamingRef`: distinguish final text from process/tool streaming.
- `bottomRef`: sentinel used by `scrollToBottomNow()`.

Do not reintroduce unconditional auto-scroll on every stream chunk. Long final answers intentionally stop dragging the viewport once the user scrolls.

## Branch and Focus Coordination

### Heimdall node selection

`handleNodeSelect(nodeId, path)` submits one in-place message target to `useChatSelection`. Heimdall graph, on-path focus clicks, and search all use this callback. `chatSelectionController.ts` resolves the target against the accepted snapshot and commits primary conversation/lineage/path/focus atomically. The transcript consumes a request-keyed scroll intent; repeated target clicks receive new request IDs.

### Message-list scrolling

- All explicit selections produce a controller-owned scroll intent, acknowledged only when the target row can be rendered/scrolled.
- Route ingestion distinguishes visits from URLs, so Back/Forward and repeated Open chat work while snapshot/token updates cannot replay stale focus.
- In-place Heimdall selection keeps history unchanged and supersedes pending route resolution.
- Conversation-only targets preserve a valid current path or resolve the latest branch; exact lineages use the existing gateway endpoint. Snapshot failures surface a retryable navigation error rather than an infinite pending state.

## Composer and Send Flow

The composer is a local controlled component (`ChatInputController`) with an imperative ref. This intentionally keeps high-frequency typing out of top-level Chat state. Its Up/Down recall uses renderer-local `sentMessageHistory`, which records raw text from composer sends/queues, submitted inline message edits, and admitted branch or Explain prompts. For Explain, only the typed question is recorded, not the appended selection. Unsubmitted drafts and note edits are not recorded.

Normal send flow:
1. `handleComposerSubmit()` checks slash commands, then calls `handleSend(multiReplyCount)`.
2. `handleSend()` reads local input from the controller.
3. It handles retrigger mode when input is empty and the last displayed message is a user message.
4. It expands file mentions and appends IDE-selected context.
5. It chooses parent from the current selected branch tip.
6. It may run auto-compaction before sending if context usage crosses thresholds.
7. It creates optimistic user state and dispatches `sendMessage()` with explicit `streamId`.
8. Success relies on SSE/user-message chunks and reducers rather than immediately refetching.

After the headless thin-client migration, the three chat thunks (`sendMessage`, `editMessageWithBranching`, `sendMessageToBranch` in `chatActions.ts`) no longer run any loop in the renderer. They POST the send/edit/branch routes on the local headless server (`http://127.0.0.1:3002`), and the server-owned loop's SSE events are streamed by `runServerChatLoop` (`src/features/chats/mainChatClient.ts`) and projected onto the existing Redux stream vocabulary by `projectServerEvent` (`src/features/chats/sseProjection.ts`). These thunks require a local-server runtime (Electron or the existing standalone target), not plain web. Chat.tsx's dispatch sites and the optimistic-bubble logic are unchanged; only what happens behind the thunk moved server-side.

Slash commands currently include:
- `/status-openai`
- `/compactify`
- `/bench on|off|status|export|reset`
- `/theme-demo on|off`
- `/plan [task]` (Claude Code only): toggles native plan mode, or turns it on and sends the task. See `../claude-provider-v1.md` § Native plan mode.

## Tool Permission and Plan Clarification Dialogs

Chat selects permission, mode-upgrade, and clarification requests only from per-stream maps using the effective view stream ID. With no selected stream, it does not show another branch's singleton request. Resolver thunks POST `/api/resume` using request `streamId`/`toolCallId`; callers pass explicit stream IDs to avoid answering another pane's request.

The dialogs are unchanged in Chat.tsx, but their **data source moved server-side** with the headless migration:
- The server-owned chat loop pauses mid-turn and emits `permission_required` / `clarify_required` SSE events. `projectServerEvent` (`src/features/chats/sseProjection.ts`) projects these onto the **same existing reducers** (`toolPermissionRequested` / `planClarificationRequested` in `chatSlice.ts`), so the slice fields Chat reads are populated exactly as before — no renderer-side tool execution or pending-promise machinery is involved.
- The four resolver thunks now `POST /api/resume` on the local server (shared helper `postDecisionResume`, `chatActions.ts`) instead of resolving in-renderer promises; the correlation ids (`streamId`, `toolCallId`) travel on the slice fields. Current resolver APIs accept explicit stream identity passed by Chat; transient resume failures can retain the dialog and typed answers.

## Branch/Edit/Explain Actions

Chat passes message action handlers to `ChatMessage`:
- `onEdit`: `updateMessage()` then invalidates current messages query.
- `onBranch`: `submitMessageAsBranch()`.
- `onDelete`: delete confirmation then `deleteMessage()` and refetch active current messages query.
- `onResend`: creates a sibling branch from the parent user message.
- `onAddToNote`: appends selected text into conversation `research_note` and updates caches.
- `onExplainFromSelection`: creates a new child user message under the selected message.

When changing branch/edit behaviour, preserve parent computation and optimistic artifact backup behaviour so pasted/generated images do not flicker or disappear during edits.

## Heimdall Integration

Chat controls Heimdall visibility through `chat:heimdallVisible` localStorage. Defaults:
- desktop: visible;
- mobile: hidden.

Desktop layout:
- left pane: Chat message list/composer;
- right pane: Heimdall when visible;
- a draggable splitter stores `chat:leftWidthPct`.

Chat passes Heimdall:
- `chatData={heimdallData}`;
- `compactMode` from Redux;
- `loading` / `error` from Redux;
- `onNodeSelect={handleNodeSelect}`;
- `conversationId={currentConversationId}`;
- `visibleMessageId` from message-list visibility tracking.

The primary composer's `SubagentTimeline` sits above Todo list / Modified Files, including when compact mode moves those summaries to Activity. It starts collapsed per conversation and lineage and disappears when empty or while selection is unresolved. `useBranchSubagents` reads `/api/conversations/:id/subagents?lineageId=…` for all turns owned by that lineage, not merely visible messages. The scoped response contains bounded run summaries, not transcripts; omitting the parameter preserves Heimdall's full response. Detached runs keep refreshing after the parent stops. Open a run's transcript through the existing tool-call viewer. Browser regression: `node scripts/test-browser-workspace.cjs --subagent-timeline`.

The primary composer's Modified Files panel also uses `visibleMessageId` when Chat Settings →
**Show modified files for the highlighted turn only** is enabled (`chat:showHighlightedTurnFiles`, off by default).
It reads successful tracked file mutations from the selected branch's prompt and response rows up to the next turn,
including grouped tool rows. With the setting off, the panel summarizes the whole selected branch.

Mobile layout may render Heimdall differently/conditionally, but most desktop tree work should be validated on non-mobile first.

## Parallel Branch Pane (Shared View, Separate Controller)

`Chat.tsx` remains the sole route/snapshot owner. It can render one optional `ParallelChatPane` next to the primary transcript and the shared Heimdall tree. The secondary pane is session-only: it resets on a conversation route change or reload. Never mount a second full `Chat` container; that would duplicate route ownership, snapshot reconciliation, global listeners, and singleton application state.

The two chat surfaces now share pane primitives under `src/components/ChatPane/`:
- `ChatInputController` keeps high-frequency draft input local to each mounted pane.
- `ChatComposerFrame` provides the same rounded glass input/control geometry and send/loading affordance.
- `ChatPaneToolbar` and `ChatPaneSurface` provide the same themed floating toolbar, rounded shell, transcript clearance, and bottom composer placement.
- `paneState.ts` contains pure pane error routing and local-path advancement helpers.

The parallel controller deliberately shares canonical conversation messages, provider/model defaults, and `streaming.byId`, but owns its branch path/lineage, draft, optimistic user row, pending stream ID, reasoning choice, scroll-follow state, decision surface, and failure recovery. It renders `ChatMessage` with the same font, grouping, truncation, custom-theme, tool viewer, subagent viewer, and message-action props as the primary transcript.

Functional invariants:
- Heimdall **Open in Parallel** captures an explicit branch path without mutating primary Redux `currentPath`.
- The pane reads branch messages with `selectDisplayMessagesFor(messages, path)` and its active run with `selectCurrentViewStreamFor(streaming, { conversationId, lineageId, path })`.
- Parallel sends pass immutable `branchPath`/`lineageId`, `streamType:'branch'`, and `updatePath:false`; completion advances only the controller-local path from server-persisted IDs.
- Permission, operation-mode upgrade, and plan clarification prompts are selected by the pane's effective stream ID and rendered inside that pane's composer.
- Durable errors are routed by stream ID, exact lineage, or parent-on-path. Failed text is restored only to the originating pane.
- Stop is stream-scoped. Closing the pane removes its view but does not silently abort a resumable server run.
- The original and parallel panes are separated by a 12px draggable divider. `chat:parallelSplitPct` persists their 20–80% allocation; mouse/touch drag resizes, Left/Right arrows adjust by 2%, and double-click restores 50/50. This divider is independent from the existing chat/Heimdall divider.
- The feature remains desktop-only; mobile remains a single visible transcript.

## Local CWD and IDE Context

- `ccCwd` is kept in Redux conversation state but loaded/persisted from the local conversation row in Electron.
- Chat clears cwd immediately on conversation change, then loads local conversation cwd; if absent, it may fall back to project cwd.
- Manual cwd changes are debounced through `updateCwd({ id, cwd })`.
- IDE extension workspace roots can populate cwd when connected or manually selected.
- User sends may append a fenced `cwd_changed` footer if a manual cwd change is pending.

## Settings and LocalStorage Keys

Important Chat-owned keys/events:
- `chat:heimdallVisible`
- `chat:leftWidthPct`
- `chat:fontSizeOffset`
- `chat:expandedPadding`: extra per-side transcript inset in the single-pane layout, capped by the available width.
- `chat:groupToolReasoningRuns`
- `chat:virtualRowsV2`
- `chat:openaiFastServiceTier`
- token usage, auto-compaction, input border, send button, streaming animation settings from helper modules.

When adding new persistent UI settings, prefer helper modules in `src/helpers/*SettingsStorage.ts` if the setting is shared beyond this file.

## Important Invariants

- Keep route-derived `conversationIdFromUrl` as the fetch identity; Redux can lag route changes.
- Clear Redux messages/tree only on an actual conversation switch; retain them across same-conversation route remounts.
- Persisted snapshots may enter Redux only through the generation-gated coordinator and its atomic snapshot action.
- Do not dispatch data for another conversation into current Redux message/tree state.
- Use explicit `streamId` for sends and branches.
- Keep composer input local; avoid putting every keystroke into Redux.
- Preserve virtualizer stable keys and measurement refs when changing message rows.
- Use string ID comparison when matching messages/conversations across caches and APIs.
- Do not auto-scroll during streaming after user scroll intent.

## Common Change Recipes

### Change how messages load

1. Update `fetchConversationMessagesTree` or the endpoint first.
2. Preserve generation gating and protected-row reconciliation in `coordinateConversationSnapshot`.
3. Apply accepted messages/tree/path atomically through `conversationSnapshotApplied`; do not restore separate loading effects.
4. Validate empty conversations, same-conversation remounts, rapid route switches, and terminal reconciliation.

### Add a chat-level message action

1. Add handler in Chat and pass it to `ChatMessage`.
2. Decide whether it mutates current conversation or another conversation.
3. For current conversation, invalidate/refetch `['conversations', currentConversationId, 'messages']` only as needed.
4. For other conversations, avoid Redux message dispatch; invalidate React Query keys instead.
5. Preserve branch path/focus if the action affects visible messages.

### Change Heimdall coordination

1. Update `handleNodeSelect` and Heimdall callback expectations together.
2. Verify clicked node path includes hidden/filtered messages if needed.
3. Test graph click, search focus, URL hash focus, and active stream branch switching.

### Change composer send behaviour

1. Update normal and retrigger paths deliberately.
2. Preserve file mention replacement and IDE context append.
3. Preserve auto-compaction guard if send should include compacted context.
4. Preserve optimistic message clearing on error.
5. Validate stream state and `pendingViewStreamId` handling.

## Testing and Validation

- Build: `npm --prefix client/ygg-chat-r run build:electron` (Electron-only — the chat thunks throw outside Electron, so a web build cannot exercise the chat loop).
- Manual checks:
  - load existing conversations;
  - switch routes quickly and verify no stale messages appear;
  - send normal message, retrigger, branch, edit, delete, and explain-selection;
  - stream a long answer, scroll midway, and verify viewport does not get dragged;
  - select Heimdall nodes and verify message list scroll/focus;
  - toggle Heimdall visibility and resize split pane;
  - attach images/PDFs and verify artifacts render;
  - test local cwd and IDE context insertion if Electron.

## Related Docs

- `agent_chat_pipeline.md`
- `agent_chat_streaming_state.md`
- `agent_heimdall.md`
- `agent_message_storage_shape.md`
- `agent_local_tools_runtime.md`
- `agent_hooks_system.md`

## Reported Context Meter (OpenAI and Claude)

`Chat.tsx` resolves context from the selected branch after its latest compaction boundary. For OpenAI and Claude Code (`contextUsageProviderFor`), it uses the latest assistant `context_usage` snapshot of that provider family whenever one is available and falls back to the local `tokenx` estimate only when usage is unavailable. Both show the usage sparkline. A `contextWindow` reported with the snapshot (Claude) replaces the catalog context length as the meter's denominator, and Claude adds cache read/write and the session cost estimate to the popover. For every other provider, the context bar and 85% auto-compaction gate continue using the existing estimate unchanged. Never select usage from a sibling branch or sum usage across tool turns.


## Active-run Compaction

In-loop (mid-turn) auto-compaction now runs **server-side** inside the headless chat loop (`server/headlessServer/services/compactionService.ts`, driven by `ToolLoopService`); the renderer no longer orchestrates compaction during a running send/edit/repeat/branch tool loop. The renderer projects `context_compaction` into stream status, notices/errors, and the completed summary row with updated anchors; it does not run active-loop compaction itself.

The renderer keeps two client-side compaction controls, both via the `compactBranch` thunk (`chatActions.ts`):
- the manual `/compactify` command (`handleManualCompactifyCommand` in `Chat.tsx`);
- the pre-send auto-compaction guard in `handleSend` (runs before dispatching the send when usage reaches the 85% threshold), so the produced summary marker anchors the continuation without another user message.

## Fast-mode Composer Background

Chat Settings → Fast mode animation offers the 16 approved motion studies plus None. The preference (`chat:fastModeAnimation`) defaults to Tidal glass and syncs through `chatUi:fastModeAnimationChange` and native storage events in `src/helpers/fastModeAnimationSettings.ts`. It does not enable the service tier. Chat renders the decorative background only for `isOpenAIChatGPTProvider && fastServiceTierEnabled`.

`src/components/FastModeAnimation/` owns the effect geometry, CSS and palette. Keep the controls above the non-interactive layer, and clip only that layer (not popovers). Motion geometry follows the HTML studies; color communicates Chat/Agent mode in both light and dark appearances. `resolveComposerAgentTint` shares the original pill tint between animated/non-animated composer and previews: theme `chatInputAreaBorder`, otherwise configured border-animation colors, otherwise blue/light and orange/dark fallbacks. `getFastModePalette` keeps Chat near the neutral `chatPanelBg` surface and accents Agent across the base and moving layers. Translucent border accents supply their hue without reusing border opacity. No theme schema or preference migration is required. Mode changes update CSS variables without remounting the animation. Settings has a preview-only Chat/Agent switch, previews animate only on hover/focus, and all effects respect reduced motion.

Focused validation: `npm run test:renderer -- src/components/FastModeAnimation/FastModeAnimation.test.tsx` from the client package.

## Central primary navigation

`src/components/ChatSelection/ChatSelectionProvider.tsx` is mounted under the router in App. Primary navigation callers use `useChatNavigate` (recognized chat URLs) or `useChatSelection().select` (typed targets). The injected controller in `src/features/chats/chatSelectionController.ts` is independent of DOM/router APIs; `chatSelection.ts` defines target/route validation and shared Redux actions. Initial routes, history, links, search, sidebar and agent-pill navigation share this pipeline.

Chat remains the sole snapshot owner and supplies accepted snapshot readiness/refresh. The controller establishes conversation identity before fetching, then commits resolved selection under request/conversation guards. Late responses cannot supersede a newer request. Selection state is renderer-session only; background generation, retained previews and parallel-pane local navigation remain separate.

Snapshot cancellation is not a selection failure. The coordinator returns `accepted: false` for superseded/aborted requests even when the transport wraps `AbortError`. Each mounted conversation visit owns its refresh callbacks as well as its in-flight requests: cleanup invalidates that visit, and a retained callback from an old A visit cannot supersede the current A after A → B → A or Settings → Back. The coordinator checks caller ownership before cache/Redux commits. Within one visit, a superseded refresh follows its replacement so missing-message/lineage resolution cannot fall back using the old snapshot.

Snapshot errors carry refresh revision and selection request identity. Chat rechecks error ownership when consuming an effect, since another effect may already have started a replacement. A new same-chat selection reloads if no authoritative snapshot is available; ordinary focus on an accepted snapshot does not refetch. A successful snapshot resumes the matching failed intent without changing selection revisions. Retry creates a new intent before loading rather than relying on one refresh promise to return data. Background refresh failures do not disable an already resolved view.

Branch and Explain callbacks return explicit synchronous admission (`true` after dispatch, `false` on refusal). `ChatMessage` retains the editor/prompt and image drafts unless admitted, and checks current readiness after image preparation. Async server failures still use the existing chat error surface. Persistence-only edit and parallel-pane navigation remain separate.

Regression coverage lives in `src/hooks/useConversationSnapshotCoordinator.test.ts`, `src/features/chats/chatSelectionController.test.ts`, snapshot tests and `src/components/ChatMessage/messageSubmission.test.ts`. Run `node scripts/test-chat-selection-electron.cjs` from the client package for real React StrictMode/Redux/topbar-history lifecycle checks. It uses a hidden isolated Electron window, mocked transports and temporary user data; it never opens the real app database.

`selection.revision` identifies every explicit intent. `selection.fallbackRevision` changes when view ownership changes, allowing same-view refocus without losing a startup stream. Async sends capture their initiating revision and branch context. Do not restore independent UI path/focus dispatches; automatic stream advancement and deletion repair are separate, guarded operations.

Validation: `chatSelection.test.ts`, `chatSelectionController.test.ts`, existing lineage/projection/snapshot tests, full renderer suite, renderer typecheck and Electron build. Manually check virtualized scrolling and live navigation in Electron.

## Explain selection child intent

`handleExplainFromSelection` retains the normal-send optimistic bubble, attachments and image/reasoning settings, but passes `isBranch:true` through `SendMessagePayload` and `buildServerLoopRequest`. This uses the existing host explicit-child contract: historical selected parents bypass ordinary head-only admission and fork structurally when needed. Do not replace the parent with the current head or relax ordinary admission. Regular edit-branch remains sibling semantics and unchanged. Regression coverage: `buildServerLoopRequest.test.ts`, `editMessageWithBranching.test.ts`.

## Touch composer: Enter and image paste

On touch-primary devices (`(hover: none) and (pointer: coarse)`, `useIsTouchPrimary`), Enter in `ChatInputController` adds a new line, and the send button or Ctrl/Cmd+Enter sends (`shouldComposerEnterSubmit`). The Shift+Enter hint is hidden there. `enterkeyhint` only changes the keyboard key label, not this behaviour.

Textarea paste uses `getPastedImageFiles` (items, then files). Android Chrome may never deliver an image-only clipboard to a plain textarea, so touch devices on a secure origin also get a Paste image button that reads it through `navigator.clipboard.read()` (`helpers/clipboardImages.ts`). Over plain HTTP that API does not exist, and the button stays hidden; use the attach button instead.

## Document file insertion

Chat uses the opt-in `useFileInsertion` adapter in `src/features/fileInsertion/` through `ChatInputController` and `InputTextArea`. Paste and drop feed browser `File` objects to a processor registry; the primary composer's existing picker feeds the same adapter. New formats register extensions, MIME types, and an asynchronous processor accepting the `File`, an abort signal, and a text budget. Other controlled inputs can use the hook without Chat, Redux, or Electron. Images retain their existing attachment behavior.

PDFs with selectable text, Word `.docx`, Excel `.xlsx`, and text files (including Markdown, JSON, CSV, and TSV) are converted locally. PDF.js uses a bundled worker; Office parsing runs off the UI thread. XLSX emits sheet names and tab-separated values, not formula execution. Scanned PDFs need OCR, and legacy `.doc` and `.xls` need conversion. Limits are reported per batch/file; successful files are still inserted when a sibling fails.

The composer folds each extracted file into an inline filename chip with a Lucide file-type icon. Hover or focus previews the extracted text; click, tap, or keyboard activation keeps the preview open for scrolling. Deleting the chip removes its file. The existing fenced Markdown blocks remain the canonical draft and model input; there is no document upload, attachment record, or automatic send. It replaces the selection if the draft is unchanged, otherwise appends within the same scope. Changing conversation or branch, leaving the composer, or cancelling invalidates in-flight conversion. Send and Queue wait for extraction to finish or be cancelled; workspace mention expansion skips imported blocks.

Validation: `npm run test:renderer`, both renderer builds, `node scripts/test-browser-workspace.cjs --documents`, and the opt-in macOS `node scripts/test-native-document-paste.cjs` (uses and restores the system clipboard).

## Quiet composer presentation

The primary pane measures its own width via `useCompactComposer` (not the max-width input wrapper). Below 768px it keeps the same `ChatInputController`/textarea ancestors and displays Add, input and Send/Queue/Stop on one row; attachments and required decisions can grow the surface. The input caps at four rows and preserves a 16px minimum including font-size offsets. No send/queue/provider/permission state moves out of Chat. When the context usage bar is enabled, `ComposerSurface` colors the corresponding fraction of the compact outline using Chat's existing branch usage and theme token. The expanded composer still uses its background tint, and compact token counts remain in Activity and context usage.

`CompactComposerMenu` owns only disclosure, Back navigation and focus. `ComposerControlSlot` portals low-frequency existing controls into that menu without rendering duplicates; the hidden upload input remains mounted. `ActionPopover inline` reuses its exact controls inside the compact overlay. Select/model-detail overlays receive explicit stacking above the menu. Keyboard and clipboard capability remain pointer/secure-context based, independent of compact layout.

The conversation toolbar uses title/model/overflow in compact mode. On phone viewports it hosts the App-owned agents launch/notice slots and follows the same auto-hide visibility as the expanded header; the launcher hides with it. Rename keeps those slots mounted. Desktop toolbar visibility and parallel pane layout are unchanged. `quietComposer.css` scopes compact styles, overriding browser wrapping only for this primary composer.

Validation: renderer toolbar tests and `scripts/test-browser-workspace.cjs` cover pane geometry, 320/390/767/820 widths, real model dropdown hit testing, menu Back focus, stable input DOM/draft/caret across resize and a single agents owner. `--compact-context` checks the outline against the expanded tint and verifies its light/dark colors and visibility preference. Physical phone keyboard/safe-area acceptance remains manual.

Compact composer menus anchor 8px above the actual input grid (including entry from the header model trigger), follow input/viewport resizing and visualViewport keyboard/pan changes, and scroll within the available space above it. `compactComposerPresentation.ts` keeps geometry testable. The compact-only surface intentionally overrides opaque shared popovers: `settingsCustomThemesCardBg` supplies an 88% translucent fill with 28px backdrop blur; `toolJobsPrimaryText`, `toolJobsMutedText` and `settingsCustomThemesButtonText` supply menu/input, placeholder and icon colors. Desktop popover opacity is unchanged. Production browser smoke checks measured placement, background alpha/blur and computed light/dark custom-theme text colors.
