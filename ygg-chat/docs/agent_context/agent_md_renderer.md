---
paths:
  - "client/ygg-chat-r/src/components/ChatMessage/**"
  - "client/ygg-chat-r/src/components/MarkdownLink/**"
  - "client/ygg-chat-r/src/components/MarkdownContent/AppMarkdown.tsx"
  - "client/ygg-chat-r/src/helpers/linkTargets.ts"
  - "client/ygg-chat-r/shared/linkPolicy.ts"
  - "client/ygg-chat-r/electron/externalLinks.ts"
  - "client/ygg-chat-r/src/components/MermaidDiagram/**"
  - "client/ygg-chat-r/src/containers/Chat.tsx"
  - "client/ygg-chat-r/src/index.css"
---

# Agent Context: Markdown and Text Response Rendering

Last reviewed: 2026-10-11

## Purpose

Documents how model responses are rendered as Markdown/text in the main chat UI. The route-level orchestration lives in `client/ygg-chat-r/src/containers/Chat.tsx`, while actual Markdown parsing and per-message rendering lives mostly in `client/ygg-chat-r/src/components/ChatMessage/ChatMessage.tsx` and shared styling in `client/ygg-chat-r/src/index.css`.

Open this when changing:
- how assistant/user text, streamed deltas, `content_blocks`, tool calls, reasoning, or images become visible in Chat;
- Markdown plugins, syntax highlighting, math rendering, links, code blocks, copy buttons, or prose classes;
- process/tool/reasoning grouping in `Chat.tsx` or `ChatMessage.tsx`;
- CSS that affects `.prose`, inline code, fenced code blocks, highlight.js, KaTeX, or chat message typography.

## Key Files

- `client/ygg-chat-r/src/containers/Chat.tsx`: parses message payloads, decides virtual rows, passes render props into `ChatMessage`.
- `client/ygg-chat-r/src/components/ChatMessage/ChatMessage.tsx`: renders one message, including Markdown, content blocks, stream events, reasoning, tool cards, images, edit/branch UI, and selection actions.
- `client/ygg-chat-r/src/components/ChatMessage/chatMessageShared.ts`: shared Markdown/prose classes, content-block edit conversion, tool-group builders, response-item extraction helpers.
- `client/ygg-chat-r/src/components/ChatMessage/messagePrimitives.tsx`: `DisclosureRow`, `DisclosurePanel`, `SurfaceCard`, `Badge`, `FieldRows`, `SectionLabel`. Every reasoning row, tool card, and grouped run uses these.
- `client/ygg-chat-r/src/components/ChatMessage/ToolCallGroupCard.tsx`: one tool call with its results, including the html_renderer, internalLink, MCP app, plan_md, and edit-diff variants.
- `client/ygg-chat-r/src/components/ChatMessage/MessageActions.tsx`: hover pill and right-click menu for copy, edit, branch, delete, undo, and selection actions.
- `client/ygg-chat-r/src/features/chats/chatTypes.ts`: `ContentBlock`, `StreamEvent`, `ToolCall`, and stream state types.
- `client/ygg-chat-r/src/index.css`: global Tailwind/prose/Highlight.js/KaTeX styling and animation utilities used by rendered messages.
- `client/ygg-chat-r/src/components/MarkdownLink/MarkdownLink.tsx`: the anchor renderer and URL sanitizer every Markdown surface uses (see "Markdown links" below). Desktop links open through the preload `shell.openExternal` / `shell.openPath` bridge; failures log without a fallback, and nothing ever calls `window.open` in Electron.
- `client/ygg-chat-r/src/components/MarkdownContent/AppMarkdown.tsx`: the only ReactMarkdown entry point. It always applies `markdownUrlTransform` and `a: MarkdownLink`.
- `client/ygg-chat-r/src/components/MermaidDiagram/MermaidDiagram.tsx`: secure, lazy Mermaid renderer shared by chat and plan Markdown surfaces.

## End-to-End Rendering Flow

### 1. Model/runtime output is normalized into message fields

The UI can render model output from several shapes:

- legacy `message.content` plain Markdown string;
- `message.thinking_block` legacy reasoning string;
- `message.tool_calls` legacy structured tool call array/object/string;
- `message.content_blocks` ordered structured blocks;
- live `streamState.buffer`, `streamState.thinkingBuffer`, `streamState.toolCalls`, and `streamState.events` while a stream is active.

`ContentBlock` currently includes:
- `text`: Markdown text in `content`;
- `thinking`: reasoning/thinking text in `content`;
- `tool_use`: tool name and input;
- `tool_result`: tool output linked by `tool_use_id`;
- `image`: generated image URL;
- `reasoning_details`: provider-specific reasoning metadata;
- `error`: app-authored classified failure, always `excludeFromContext:true`;
- `context_injection`: auto-loaded instruction/hook context rendered compactly.

Some providers also store an internal block with `type: 'responses_output_items'`. It is not in the exported `ContentBlock` union, but `Chat.tsx` and `ChatMessage.tsx` handle it by treating assistant message items as text and reasoning items as process content.

### 2. `Chat.tsx` parses and orders payloads before rendering

`parseMessageDataForRender(msg)` in `Chat.tsx` is the first UI normalization layer:

- parses `tool_calls` if it is JSON text, an object, or an array;
- parses `content_blocks` if it is JSON text, an object, or an array;
- ensures parsed content blocks have numeric `index` values and are sorted by `index` when needed;
- keeps invalid block payloads from crashing the UI by warning and falling back to `undefined`;
- logs diagnostics for legacy `thinking_block` when no reasoning exists in `content_blocks`.

The parsed result is cached by a signature containing message ID, role, update/create timestamp, artifact count, `content`, `content_blocks`, `tool_calls`, `thinking_block`, and notes. If these inputs do not change, the same parsed map is reused to reduce render churn.

### 3. `Chat.tsx` chooses virtual rows

`Chat.tsx` renders the message list with TanStack Virtual. The row derivation pipeline is:

1. `displayMessages` from selectors is filtered into `renderableMessages`.
2. `parsedMessageDataById` is built with `parseMessageDataForRender`.
3. `messageRenderRows` is derived from renderable messages.
4. `virtualRows` adds optimistic messages, branch optimistic messages, live streaming rows, and generation loaders.

For each normal message row, `Chat.tsx` passes these props to `ChatMessage`:

- `content={msg.content}` for user prose and the no-blocks fallback;
- `contentBlocks={displayContentBlocks}` for ordered structured rendering;
- `streamEvents={streamState.events}` only for live streaming messages;
- message metadata, artifacts, font offset, theme, actions, undo state, and grouping settings.

### 4. `ChatMessage.tsx` performs actual rendering

`ChatMessage` prioritizes render sources in this order:

1. `streamEvents` when present and not editing;
2. `contentBlocks` when present and not editing;
3. `content` wrapped as one `text` block when neither is present (optimistic user rows, old assistant rows).

This priority is important: if `contentBlocks` or `streamEvents` exist, legacy `content` is not rendered again, preventing duplicated text.

## Markdown Rendering Implementation

`ChatMessage.tsx` defines `renderMarkdownNode`, which wraps `ReactMarkdown` in a styled `<div>`.

Plugins:
- `remark-gfm` for GitHub-flavored Markdown such as tables/task-list syntax/autolinks;
- `remark-math` for Markdown math parsing;
- `rehype-highlight` (v7, lowlight `common` grammars) with `{ detect: true }` for fenced code highlighting; unknown fence languages are ignored, not thrown;
- `rehype-katex` for math rendering.

Custom component renderers:
- fenced `mermaid` blocks are detected by the `pre` renderer and rendered through the shared `MermaidDiagram`; completion-aware preprocessing temporarily marks an unmatched Mermaid fence as `mermaid-pending`, so live streams show ordinary source and do not invoke Mermaid until the matching closing fence arrives. Mermaid is lazy-loaded, uses strict security, follows light/dark mode, and falls back to source text on syntax errors. Each completed diagram can open a diagram-only fullscreen viewer with drag panning, cursor-centered wheel/trackpad zoom, zoom controls, fit-to-view, and 100% reset;
- `pre: PreRenderer` wraps other fenced code blocks in a flat `not-prose` surface with a copy pill;
- `code: CodeRenderer` applies custom inline-code colors and leaves block code to Highlight.js/pre styling;
- `a: MarkdownLink` is applied by `AppMarkdown`, not per surface. See "Markdown links" for the full link contract.

`renderMarkdownNode` receives a class name from `chatMessageShared.ts`:
- `SHARED_TEXT_MARKDOWN_CLASS`: current structured/streamed text block rendering;
- `REASONING_TEXT_MARKDOWN_CLASS`: expanded reasoning/thinking content.

These classes all use Tailwind Typography `.prose`, `dark:prose-invert`, responsive text sizing, and tighter paragraph/list/heading/pre spacing.

## Stream Event Rendering

For live streams, `Chat.tsx` supplies `streamEvents`, `buffer`, `thinkingBuffer`, and `toolCalls` from the branch-aware current stream.

`ChatMessage` uses stream events to preserve model output order:
- adjacent text deltas are accumulated into a single Markdown render item;
- reasoning deltas become collapsible reasoning items unless hidden by streaming rules;
- tool call and tool result events are grouped with `buildToolCallGroupsFromStream`;
- image events render image nodes.

If final text is streaming, `Chat.tsx` may render a live streaming tail outside the virtualized list to avoid TanStack Virtual scroll compensation while long text grows. The same `ChatMessage` Markdown renderer is still used for the visible final text.

## Content Block Rendering

For persisted structured messages, `ChatMessage` uses `buildContentBlockRenderItems()`:

- `text` blocks render through `renderMarkdownNode` with `SHARED_TEXT_MARKDOWN_CLASS`.
- `thinking` blocks are accumulated with adjacent thinking blocks and rendered as collapsible reasoning using `REASONING_TEXT_MARKDOWN_CLASS`.
- `reasoning_details` blocks are skipped directly; they mainly support reasoning de-duplication/provider metadata.
- `tool_use` and matching `tool_result` blocks are grouped with `buildToolCallGroupsFromBlocks` and rendered as tool cards.
- `image` blocks render as clickable images using `MESSAGE_IMAGE_CLASS`.
- `responses_output_items` blocks are rendered only when there are no explicit normal renderable blocks; assistant message items become Markdown text and reasoning items become reasoning cards.

Every nonblank text block stays outside Agent steps, including short commentary.

## Block Stack Layout

`ChatMessage` draws every message as one `flex-col` stack (`MESSAGE_BLOCK_STACK_CLASS`, 6px gap).
Each render item is exactly one child of that stack and carries no vertical margin of its own.
Text, images, and the label of every disclosure row share one horizontal inset
(`MESSAGE_BLOCK_INSET_CLASS`), so prose and process labels sit on the same left edge.

- Reasoning, generic tool cards, and grouped "Agent steps" all use `DisclosureRow` (32px) plus `DisclosurePanel`. The cross-message "Agent steps" row in `Chat.tsx` uses the same `DisclosurePanel`.
- `DisclosurePanel` mounts its children only while open. On an animated close the children stay until the `grid-template-rows` transition ends (or a 400ms fallback), then unmount. With `disableTransition` (streaming rows) they unmount at once, because `transition: none` fires no `transitionend`. The collapsed track is 0fr, so this never changes the height the virtual list measures. The content wrapper is `inert` while collapsed, so hidden links and copy buttons leave the tab order and the accessibility tree. Mermaid and images inside collapsed reasoning therefore render after expand, not before.
- `MarkdownBlock` (in `ChatMessage.tsx`) is the memoized `ReactMarkdown` wrapper behind `renderMarkdownNode`. It re-parses only when `markdown`, `className`, `themeVars`, `style`, or `id` change, so `markdownThemeVars` and `messageContentStyle` are memoized in `ChatMessage`. Keep their identity stable when adding props.
- Tool variants that are always visible (HTML app results, html_renderer, MCP app, plan_md, edit diff, internalLink) use a static 32px row with the same inset. `html_renderer` renders inline `args.html` or file-loaded HTML from its successful result; file-backed fullscreen keys match the result entry registered by `ChatMessage`. Failed file reads remain ordinary error cards.
- The MCP app iframe has one explicit height, shared by its loading box, clamped to `[240, 600]` px (`McpAppIframe/mcpAppSizing.ts`). The app moves it through `ui/notifications/size-changed`; the settled value is remembered per `${messageId}-${toolCallId}-mcp-app` in localStorage, so a remount and the row estimator both use it. `containerDimensions.maxHeight` advertises the same ceiling.
- Structured tool detail uses `SurfaceCard` and `Badge`. Surfaces are tone only. No borders, no shadows.
- User rows draw one tinted `rounded-2xl` surface with a small role caption. Assistant rows are flat.

## Fallback for Rows Without Blocks

The legacy `thinking` and `toolCalls` props no longer exist. A row with neither `streamEvents` nor
`contentBlocks` renders its `content` string as one `text` block, so old assistant rows and
optimistic user rows still display through the same path. User rows always append their `content`
as the text block after any `context_injection` cards.

## Generic Tool-Output Truncation

Generic tool results are a renderer-only projection controlled by `chat:truncateToolOutput`:

- The preference defaults to enabled and is persisted in `localStorage`.
- `SettingsPane.tsx` saves the preference and dispatches `chat:truncateToolOutputChange`; `Chat.tsx` also listens for cross-window `storage` changes and passes `truncateToolOutput` to every `ChatMessage`.
- When enabled, a generic result longer than 2,000 Unicode characters renders as a raw preview containing approximately 1,000 characters from the beginning and end plus an omitted-character marker.
- The 2,000-character budget applies to the serialized whole result, so oversized objects and `multi_call` payloads do not construct an unbounded structured result tree.
- Tool inputs/arguments and specialized HTML, MCP app, edit diff, plan display, and internal-link renderers are not truncated.
- Canonical Redux state, SSE payloads, persisted messages, hooks, and model-facing tool results remain complete. Disabling the global preference restores complete generic output.

Collapsed generic tool cards do not construct their result subtree until expanded, and `DisclosurePanel` mounts no children at all while collapsed. Preserve both behaviors when changing tool-card rendering so truncation continues to reduce DOM work rather than only hiding full content with CSS.

## Tool card key/value palette

Generic tool cards colour-code their `key: value` rows so keys, literal values and punctuation
read apart at a glance, as JSON does in an editor. The palette is derived at render time, not
stored as theme tokens:

- `src/components/ChatMessage/toolCardPalette.ts` maps each slot (`key`, `text`, `string`,
  `literal`, `punctuation`) to an existing `markdownSyntax*` theme token plus a per-mode
  modulation (saturation multiplier, lightness offset, alpha). `getToolCardThemeVars` resolves
  them to `--tool-*` CSS variables. `ChatMessage` memoizes the result (the default theme stands
  in while the custom theme is off, exactly like `markdownThemeVars`) and `ToolCallGroupCard`
  sets it on every card wrapper, so the generic, edit, plan, task and link variants all inherit it.
- The sources follow the highlight.js mapping in `index.css` (`.hljs-attr` is the variable
  colour, `.hljs-string` the string colour, `.hljs-number`/`.hljs-literal` the number colour,
  `.hljs-punctuation` the punctuation colour), so a tool card and a JSON code block agree under
  any theme. Keys and literals carry colour; nested strings are mostly desaturated; top-level
  string values are plain text. Tune the look in `TOOL_CARD_PALETTE`; do not add theme tokens.
- `src/components/ThemeManager/colorModulation.ts` does the arithmetic (`modulateColor`,
  `parseCssColor`, `mixRgba`). A theme value it cannot parse falls back to CSS relative colour
  syntax when the runtime supports it, otherwise passes through unchanged.
- `FieldRows` renders values through `ToolValue` (`messagePrimitives.tsx`): strings stay raw,
  numbers, booleans and null take the literal colour, and objects and arrays are tokenised from
  their compact JSON by `toolValueTokens.ts`. The rendered text is unchanged, so copying a row
  still yields valid JSON. Tokenising stops above 2,000 characters or 400 tokens and the value
  stays one plain span, which bounds the DOM a large payload can add.
- Error and incomplete results pass `palette={false}`, so their red or amber tint still owns
  the row. `toolFields.css` holds the five classes; each falls back to `currentColor` when the
  variables are absent.

Tests: `colorModulation.test.ts`, `toolCardPalette.test.ts`, `toolValueTokens.test.ts`, plus the
`FieldRows` and palette cases in `messagePrimitives.test.tsx` and `ToolCallGroupCard.test.tsx`.

## Process/Tool/Reasoning Grouping

There are two related grouping layers.

### Cross-message grouping in `Chat.tsx`

When `chat:groupToolReasoningRuns` is enabled, `persistedAgentRows.ts` projects ordered assistant/ex-agent display blocks into virtual rows. Consecutive tools and reasoning can join across saved message boundaries, including the leading and trailing work of messages that also contain prose. A mixed message keeps its canonical blocks and ID for message actions; only its display is split. Tool results stay with their call, and `responses_output_items` is a fallback only when explicit display blocks are absent.

User/compaction rows, nonblank text, visible errors, images, interactive output and run footers are boundaries. Context/hook activity can remain attached beneath a collapsed group via `MessageActivity`. A footer anchored to a mixed message follows its last fragment.

### Within-message grouping in `ChatMessage.tsx`

`ChatMessage` groups process items from the first item within a message or stream. Process items include reasoning and tool cards; context and hooks are visible attachments rather than run boundaries. Every nonblank text block breaks the group. Interactive/visual surfaces remain outside grouped runs: HTML app results, legacy `mcp__*` and `mcp_manager invoke` calls, `html_renderer`, and `plan_md` visualisation/clarification actions (`display`, `visualize`/`visualise`, and `clarify`). Neighbouring work on the same message can still join other process blocks. Compact history keeps an `html_omitted` layout hint for dropped HTML results so hydration does not change which group owns the app. The `Load app` control is only shown on an MCP app card with a UI resource. Group summaries show only the tool count and omit the duplicate run/reasoning counts.

The relevant CSS utilities are `tool-expand-container`, `tool-expand-content`, and `tool-chevron` in `index.css`.

## Editing and Branching Text

When a message enters edit or branch mode, `ChatMessage` does not show Markdown. It shows a `TextArea`.

For messages with `contentBlocks`, `contentBlocksToEditableText()` converts blocks into editable text:
- text blocks become raw text;
- thinking blocks become `[THINKING]...[/THINKING]`;
- tool uses/results become bracketed pseudo-blocks.

On save/branch, `editableTextToContentBlocks()` reconstructs content blocks when the original message had blocks. This parser is intentionally conservative and treats malformed pseudo-blocks as plain text where possible.

## Styling in `index.css`

`index.css` imports the global dependencies needed by Markdown rendering:

- Tailwind and `@tailwindcss/typography` for `.prose`;
- `katex/dist/katex.min.css` for math output;
- `highlight.js/styles/atom-one-light.css` for base light syntax highlighting.

Important Markdown CSS behavior:
- `.prose pre:not(.not-prose)` styles normal Typography-generated code blocks;
- `.prose :not(pre) > code` styles inline code and uses `box-decoration-break: clone` for wrapped inline code;
- `.prose :not(pre) code` forces inline layout as a safety net for nested inline code;
- `.prose pre code.hljs` removes highlight.js background/padding so the surrounding `<pre>` controls visuals;
- `.prose pre code::before/::after` and inline-code pseudo-elements are disabled so Typography does not inject backticks;
- `.prose pre, .prose pre code, .prose pre code *` remain selectable;
- `.dark .hljs-*` overrides syntax colors for manual `.dark` class dark mode.

Note: `ChatMessage` uses a custom `PreRenderer` with `not-prose`, so the global `.prose pre:not(.not-prose)` styling is mainly a fallback and is also used by other Markdown surfaces. The global highlight.js token colors still affect highlighted code spans inside custom pre blocks.

## Theming and Font Size

`Chat.tsx` passes `customTheme`, `customThemeEnabled`, `isDarkMode`, and `fontSizeOffset` to every `ChatMessage`.

`ChatMessage` resolves custom colors for:
- code block background, border, and text;
- inline code background and text;
- role/message surfaces through the role theme system.

The `fontSizeOffset` is applied through inline `style` on Markdown containers or process labels as `calc(... + Npx)`. Chat listens to `fontSizeOffsetChange` and `storage` events for `chat:fontSizeOffset`.

## Invariants

- Prefer `content_blocks`/`streamEvents` for new provider output because they preserve ordering between text, reasoning, tools, and images.
- Keep `content_blocks` sorted by `index` before rendering.
- Assistant structured/streamed output must not duplicate legacy `content`. User rows intentionally render prose after context-injection cards.
- Error blocks are app-authored failure UI, not model output. Preserve `excludeFromContext:true`; copy/edit/model-output paths must filter errors instead of replaying them as assistant prose.
- Do not bypass `renderMarkdownNode` for model text unless a surface intentionally needs plain text.
- Keep fenced code blocks selectable and copyable.
- Keep `rehypeHighlight` at v7 or later and pass `{ detect: true }`. v7 ignores unknown code fence languages by itself (the old `ignoreMissing` option no longer exists) and registers only the lowlight `common` grammars, which keeps highlight.js out of the eager bundle.
- Keep generated HTML/tool iframe rendering separate from Markdown. Tool HTML is registered/opened through the HTML iframe registry, not injected into ReactMarkdown.
- Keep generic tool-output truncation renderer-only; never truncate canonical persisted, streamed, hook, or model-facing tool results.
- Avoid adding untrusted raw HTML support to ReactMarkdown unless a separate sanitizer and threat model are introduced.
- Preserve stable virtual row keys and measured containers when changing message render output.

## Common Change Recipes

### Add support for a new content block type

1. Add or extend the type in `chatTypes.ts` if it is part of the app contract.
2. Ensure providers/stream reducers produce `index` values.
3. Update `parseMessageDataForRender` in `Chat.tsx` only if the block affects process grouping or substantial-content detection.
4. Update `buildContentBlockRenderItems()` in `ChatMessage.tsx` to render it.
5. Update edit conversion in `chatMessageShared.ts` if users should edit/branch it.
6. Validate persisted and streaming versions if both exist.

### Change Markdown styling

1. Prefer changing shared classes in `chatMessageShared.ts` for chat-only spacing/typography.
2. Use `index.css` for global `.prose`, Highlight.js, KaTeX, and animation utilities.
3. Check both light and dark mode.
4. Check inline code, fenced code, nested inline code, lists, tables, math, and long code lines.

### Change code block rendering

1. Start in `PreRenderer`/`CodeRenderer` in `ChatMessage.tsx` for chat messages.
2. Keep `not-prose` on custom pre wrappers to avoid Typography fighting the custom layout.
3. Preserve copy behavior and text selection.
4. Confirm global `index.css` still handles other Markdown surfaces such as Settings/Heimdall/plan views.

### Change process grouping

1. Update `projectPersistedAgentRows()` for saved transcript grouping and keep display slices separate from canonical message blocks.
2. Keep `agentActivity.ts` stream grouping and `ChatMessage.tsx` rendering aligned with the same visible boundaries.
3. Validate both preference states with `node scripts/test-browser-workspace.cjs --grouped-agent-steps`. `--inline-apps` checks inline app visibility in the production browser renderer.

## Validation

Recommended checks after renderer changes:

- Build: `npm --prefix client/ygg-chat-r run build:electron`.
- Manual message samples:
  - plain Markdown paragraphs/headings/lists/tables/task lists;
  - inline code and fenced code with known/unknown language names;
  - math inline/block rendering;
  - streaming final text with reasoning/tool events interleaved;
  - persisted `content_blocks` with text, thinking, tool use/result, and image blocks;
  - legacy messages with only `content`, `thinking_block`, and `tool_calls`;
  - dark mode and custom theme code colors;
  - edit and branch a message originally backed by `content_blocks`.

## Related Docs

- `agent_chat_container.md`
- `agent_chat_streaming_state.md`
- `agent_chat_pipeline.md`
- `agent_heimdall.md`

## Automated watcher transcript notices

The primary and parallel chat transcripts omit successful Graviton subagent completion rows before layout. `isSuccessfulSubagentNotice` requires watcher provenance and a completed subagent event header. Results remain in the stored conversation and model context; the composer timeline shows their status. Failures, unavailable results and other watcher notices remain visible.

Other user rows with `meta.kind = watcher_completion` render through
`WatcherCompletionNotice`, not the tinted user bubble. It shares
`CompactMessageNotice` chrome with `SummarisedMessage` (h-8, text-xs, muted
light/dark/custom-theme text). The visible label shows outcome, watch kind and
short handle (`Subagent completed · <handle>` / `Claude job <status> · <job>` for
delegated completions, via `getWatcherCompletionLabel`); the full continuation text remains in the tooltip and canonical
model/history content. Detection uses provenance metadata, not matching prose.
`Chat.tsx` uses the compact virtual-height estimate; `ChatMessage` also guards
shared callers such as the parallel transcript. Rendering tests:
`WatcherCompletionNotice.test.tsx` and `SummarisedMessage.test.tsx`.

## Attached agent activity

`AgentSteps.tsx` is the shared group shell. Only history collapses; `MessageActivity.tsx`
keeps context and hook cards mounted below it. Hooks retain their real message IDs for
polling and Redux reconciliation. Context with a `tool_use_id` shows its tool step;
hooks have message ownership only, so the renderer does not invent a step association.

`agentActivity.ts` partitions within-message process/activity/prose, splits the leading
live process segment from visible output, and computes result-based counts. Pending
calls are labelled awaiting result, not guaranteed executing. Active hooks take priority
in the status line. Short trailing answers remain outside history even if followed by
context. The grouping preference still restores ungrouped rendering.

`Chat.tsx` attaches the current turn's process events to the trailing group only when
its branch anchor belongs to that group and no user/compaction/footer boundary intervenes.
The existing persisted-turn suppression owns deduplication: retained transient buffers
are not replayed after persistence; the next generation's reset events can append.
Final text stays in the existing in-flow streaming tail outside the virtualizer.
Group keys use their first member/item, not the last appended tool.

`agentActivity.css` uses shared motion tokens for opacity-only entry and reduced-motion
fallback. No streaming height tweening is added. Counts remain visible while expanded.
Shared labels use `leading-tight` rather than `leading-none` with truncation to avoid
clipping descenders. Focus rings and independent context/hook toggles remain available.

Regression tests: `src/components/ChatMessage/agentActivity.test.tsx` plus existing
context, disclosure, hook state, and stream projection tests. Manual checks should cover
an open group across provider turns, collapsed hook polling, long-answer scrolling,
branch changes, abort/error, disabled grouping, custom themes and reduced motion.

## Trailing activity indicator ownership

`agentActivity.ts` builds JSX-free live render descriptors consumed by both `Chat.tsx` and `ChatMessage.tsx`. Tool results remain at their tool anchor; empty/hidden events do not pretend to be a visible process group. `resolveTrailingStatusGroupKey` and `resolveActivityIndicatorOwner` derive one run-level status owner from the selected run lifecycle, actual trailing grouped layout and message/input-tab preference: input tab, trailing Agent steps, live-tail footer, virtual footer, or none. No extra Redux/effect state or provider phase is used.

Any streamed prose (commentary or answer) can use the non-virtualized live tail. Its fallback status renders inside the measured content ref, before clearance. Earlier groups do not keep a duplicate run indicator after visible prose appears. Compaction/background-task statuses retain dedicated presentation; hooks that outlive a model run retain local group activity when no run-level indicator is shown. Existing auto-follow, branch selection and virtualizer row keys remain unchanged.

Regression coverage: `agentActivity.test.tsx` covers grouping/ownership and late-result boundaries; `scripts/test-browser-workspace.cjs` drives the production shared renderer on two clients through commentary → tools → commentary, late results, preference/grouping changes, completion and reconnect.

## Markdown links

Every Markdown surface renders through `AppMarkdown`: chat, the agents pill preview, subagent transcripts, Heimdall, plan views (`MarkdownContent`), Settings and the edit-diff view. A raw `<ReactMarkdown>` renders bare `<a>` tags, which navigate the Electron window itself (a blank screen for `src/foo.ts`, a document reload for a stripped `href=""`). `src/components/MarkdownContent/AppMarkdown.test.tsx` fails the build if any other module default-imports `react-markdown`.

`classifyLinkHref` (`src/helpers/linkTargets.ts`) decides what a click does:

- **App routes** (hostless `graviton:///chat/...`, or an absolute path matching a real route such as `/chat/:p/:c`, `/settings`) navigate through the chat-selection facade.
- **Web and mail links** open in the OS browser or mail app.
- **File paths** open in the OS default app. This covers `file:` URLs, absolute POSIX, `C:\` and UNC paths, `~/…` (expanded by main), and relative paths joined to the nearest `MarkdownLinkRootProvider` root. `:12`, `:12:3` and `#L12` suffixes are dropped. A relative path with no root does nothing.
- **Editor and app links** (`vscode://`, `cursor://`, JetBrains, `slack://` …) go to main through `shell.openExternal`.
- **Blocked schemes** (`javascript:`, `data:`, `blob:`, Windows `ms-*` / `search-ms:` …) are stripped by the sanitizer and never opened.

Every click except a `#hash` calls `preventDefault`; middle-click takes the same path. On browser clients, file links and editor links with a file path open the host's shared editor (`OPEN_HOST_FILE`); other app links do nothing, because the path belongs to the host.

The relative-link root comes from `MarkdownLinkRootProvider` (`src/components/MarkdownLink/markdownLinkRoot.tsx`). Chat provides the live `ccCwd`; the agents pill preview and the parallel pane resolve their conversation's cwd, then the project cwd, then the IDE workspace root (`selectConversationLinkRoot`). Heimdall, plan views and nested subagent transcripts inherit it. Settings and the sidebar have no root.

Main enforces the policy (`electron/externalLinks.ts`, scheme lists in `shared/linkPolicy.ts`):

- Web, mail and editor schemes open without a prompt. If no editor is registered, the file named in the editor link opens with `shell.openPath` instead.
- Any other non-blocked scheme shows a native "Open link in another app?" dialog with Cancel as the default. "Don't ask again" lasts for that scheme until the app restarts.
- Navigation guards on the main and floating windows cancel every `will-navigate` away from the app document and deny every `window.open`, routing the URL to the same opener.
- `shell:openExternal` accepts calls from the main frame of the main or floating window.

Tests: `src/helpers/linkTargets.test.ts`, `src/components/MarkdownLink/MarkdownLink.test.tsx`, `src/components/MarkdownContent/AppMarkdown.test.tsx`, `server/__tests__/externalLinks.test.ts`, `server/__tests__/shellPath.test.ts`.

## Workspace Markdown files

The right dock's existing file tabs open `.md` files in preview by default. The shared Notes/plan toggle switches the same tab to Monaco. `RightBar` owns the per-tab mode and the source buffer, so previews show unsaved edits without rereading or saving the file. `MonacoFileEditorPane` keeps an opened editor mounted but hidden and inert while its preview is visible.

The preview uses `MarkdownContent`, with relative file links rooted at the document's directory and the normal desktop/browser link-opening policy. It does not add a local-image loader, raw HTML support, or terminal integration. Browser regression: `node scripts/test-browser-workspace.cjs --right-bar`.

## Message selection menu

On mouse right-click, the selection menu offers plain text on the left and Markdown on the right. `ChatMessage` snapshots the selected range when the menu opens; `selectionMarkdown.ts` serializes the clipped DOM, including formatting around partially selected words, without rereading the message source. The whole-message copy and touch-selection actions are unchanged. Browser regression: `node scripts/test-browser-workspace.cjs --selection-copy`.

### Touch selection menu

On touch, Android Chrome fires `contextmenu` on the long-press that *starts* a selection. `ChatMessage` therefore does not open the selection menu there: `useTouchSelectionMenu` arms a session (`touchSelectionMenu.ts`) and shows the menu only once the selection settles. "Settled" means the page touch lifted (`touchend`), or no `selectionchange`/scroll for the idle delay. The idle case covers browser-owned handle drags, which send the page no touch events, and `touchcancel` after the browser takes over the gesture. The menu hides while the selection changes and is placed above the selection, or below the drag handles, from the measured menu size. Taps inside the menu do not count as selection changes. Only one message owns a session at a time. Long-press without selected text and mouse right-click keep the immediate menu. Tests: `touchSelectionMenu.test.ts`.
