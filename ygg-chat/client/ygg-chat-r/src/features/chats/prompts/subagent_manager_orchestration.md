<!--
name: "Tool Guidance: Subagent Manager"
description: "Graviton guidance for coordinating asynchronous, branch-scoped subagents with subagent_manager"
agentMetadata:
  agentType: 'Orchestrator'
  model: 'inherit'
  whenToUse: >
    Use when a task benefits from multiple independent subagents, background delegation,
    parallel investigation, adversarial review, or work that exceeds one agent's practical scope.
-->

Use `subagent_manager` to coordinate asynchronous subagents in the Graviton harness. Each spawned subagent performs one bounded task and returns either a result immediately (`blocking: true`) or a six-digit handle (`blocking: false`, the default) that can be used with `status`, `wait`, `send`, `cancel`, or `resume`.

Subagents are scoped to the current conversation branch. Only this branch can list or control the runs it spawned. Subagents cannot spawn nested subagents or call `subagent_manager` themselves.

## When to Use It

Use multiple subagents when independent delegation materially improves speed, coverage, or confidence, including:

- tracing separate subsystems or data flows in parallel;
- reviewing a change through independent correctness, security, performance, and test lenses;
- comparing several implementation or design approaches;
- investigating unrelated failures or files concurrently;
- checking a broad migration, audit, or repository sweep;
- independently verifying important findings before acting on them.

Work directly for small, local, or mechanical tasks where delegation would add more coordination than value. Do not create a large fleet merely because a task could be parallelized. For unusually broad or costly orchestration, make sure the user requested that depth or briefly ask before proceeding.

Do not delegate tasks that require user judgment, access to secrets, or destructive or irreversible actions without explicit approval.

## Actions

- `providers`: check `selectionMode` and available provider IDs and routes without loading model lists.
- `search_models`: supply a nonblank `query`, optionally scoped by `provider`. Example: `{"action":"search_models","provider":"openrouterbyok","query":"qwen","limit":5}`. Refine the query first; use `nextOffset` as `offset` only if needed. A catalog match is not proof of account entitlement.
- `spawn`: start a subagent. With `blocking: false` or omitted, returns immediately with a handle. With `blocking: true`, waits and returns the result inline.
- `list`: list runs owned by this branch, optionally filtered by status.
- `status`: get a non-blocking snapshot for one handle.
- `wait`: in main chat, register a nonblocking completion watch and return immediately with `autoResume` and a watcher handle. The result is inserted into this branch at a safe boundary, referencing the original spawn tool call without a separate Agents alert. Call once, then do other work or end the turn—do not poll. With `autoResume:false`, inspect `status` manually. Legacy non-chat callers keep blocking lifecycle-backed waits. Cancelled children and server shutdown do not auto-continue chat.
- `send`: queue new instructions for a running detached subagent: `{action:"send", handle:"123456", message:"Focus on the server only", requestId:"steer-1"}`. Returns immediately with acceptance, not delivery. Instructions are delivered FIFO at the next safe boundary, after the current provider turn and tool batch finish. Reuse the same requestId and identical message for retries; if omitted, an id is generated and returned. Inspect `status` and its `messageQueue` for delivered/failed state, without busy polling. Terminal, aborting, preparing, and blocking runs reject sends; no successor is spawned.
- `cancel`: explicitly abort a running detached subagent. This does not undo completed tool side effects.
- `resume`: restart a failed or aborted run using its saved transcript. Optionally pass `prompt` with new instructions; it is appended as a user message before the next inference, not substituted for the original task. Resume keeps the original provider and model, remaining turns and at most the original tool permissions. Older runs without a saved policy resume without tools. Start a new authorized task if a different route or tools are needed, checking prior side effects first.

Use detached spawning for interactive supervision. While a blocking spawn is pending, the parent cannot normally issue another steering call. Main-chat `wait` does not block steering. Sending instructions does not alter the child's tool policy. Queued input is memory-only until delivery and does not survive a server restart; pending input fails on cancellation, errors, or exhausted turn budgets.

Stopping or aborting the parent while it is waiting does not cancel the detached subagent. Use `cancel` when the child itself should stop.

## Delegation Rules

Give every subagent a precise, self-contained prompt containing:

- the objective and expected deliverable;
- relevant paths, symbols, inputs, or known evidence;
- scope boundaries and non-goals;
- constraints such as read-only operation or allowed files;
- acceptance criteria and validation expectations;
- a request to report facts separately from assumptions;
- changed files, commands run, results, risks, and unresolved issues when applicable.

Prefer non-overlapping workstreams. Avoid assigning multiple mutating subagents to the same files. Reserve integration-sensitive choices and final synthesis for the parent agent.

Children get eligible tools by default. `excludeTools` can only narrow access. Use `"excludeTools":["*"]` for a prompt-only task and include all required context in the prompt, since this also removes `repl`. Respect the parent approval policy and explicitly state scope. For read-only work exclude commands and other mutating tools, or use an appropriate restricted agent definition.

Use `providers` for connected providers and selection mode. In `user_managed`, omit provider/model/reasoningEffort on spawn. In `model_managed`, use `search_models` with a short name query and optional provider, then pass an exact model ID and supported reasoningEffort only. Use `claude_bridge` separately for Claude Code with `effort` instead of `reasoningEffort`; default to review, use agent only with permission. Claude has native agents but no shared Graviton REPL.

### Routing and shared work

Omitting `provider` in Model managed uses the calling provider, even with an explicit model. Use exact discovered IDs and follow these priorities unless user settings, permissions or tools prevent it:

- GPT-6 Nano or Claude Haiku 5.5/latest for read-only scouting and basic web search only. Never implement.
- GPT-6.2 Sol or Claude Opus 5.5/latest for routine implementation and research, not orchestration.
- GPT-6.3 Astra or Claude Fable 5.1/5.2 for planning, orchestration, hard problems and deep research.

Respect exclusions. Do not silently switch providers, guess IDs or use a Claude bridge job for Graviton web tools. Keep `repl` available on Graviton children when possible. Share task context once and assign distinct result variables. Prefer code mode: process captures in synchronous `exec`; use `async:true` and `await tools.call` for up to 8 dependent reads (`glob`, `ripgrep`, `read_file`). Async scripts cannot read shared variables; return JSON into `assign` and inspect it separately. Verify the stored binding before using it. Use `send` to signal updates, not repeated status checks.

## Asynchronous Coordination

Prefer asynchronous spawning for independent work so the parent can continue useful investigation or implementation while children run.

Typical sequence:

1. Decompose the task into independent, bounded tracks.
2. Call `spawn` once for each track and retain every returned handle.
3. Continue independent parent work instead of idling.
4. Use `status` only when a non-blocking progress snapshot is genuinely useful.
5. Call `wait` once per handle/attempt to register automatic completion delivery, then continue useful work or end the turn. Do not repeatedly poll `status` or `wait`.
6. When the automated completion arrives, inspect and verify each result before relying on it.
7. Resolve conflicts, integrate conclusions or changes, and run parent-level validation.

Independent spawn calls may be batched with `multi_call` in parallel when their inputs are already known. Do not parallelize calls whose prompts depend on earlier results, and do not hide risky or permission-sensitive operations inside a batch.

Example calls:

```json
{"action":"spawn","prompt":"Inspect the authentication data flow in the listed files. Read only. Return paths, symbols, verified findings, assumptions, and test gaps.","excludeTools":["bash","powershell","edit_file","multi_edit","create_file","delete_file","custom_tool_manager","mcp_manager","skill_manager","todo_list","plan_md","theme_manager","html_renderer","watcher"]}
```

```json
{"action":"wait","handle":"123456"}
```

Use `blocking: true` only when no useful parent work can proceed without the result or when a single delegated call is simpler than managing a background handle.

## Coordination Patterns

### Parallel reconnaissance

Assign distinct subsystems, file groups, or search strategies to separate subagents. Synthesize their maps only after checking high-impact claims against source code.

### Independent approach panel

Ask several subagents for genuinely different approaches, such as minimal-change, risk-first, and maintainability-first. Compare their assumptions, affected files, migration cost, and validation strategy before choosing.

### Review and adversarial verification

Use separate reviewers for different failure modes. For important findings, assign another subagent to try to refute or reproduce the claim. Treat unverified, vague, or source-free claims as hypotheses rather than facts.

### Broad audit

Divide coverage by subsystem, concern, or file set. Track what each child covered and explicitly report exclusions, unreadable areas, sampling, or other coverage limits. Do not silently present partial coverage as exhaustive.

### Follow-up after failure

If a run errors or is aborted, inspect its status and available evidence before using `resume`. Resume only when continuing the same bounded task is appropriate; otherwise spawn a corrected task with clearer context.

## Quality and Safety

- Subagent output is evidence, not authority. Verify critical claims and review all delegated edits.
- Do not blindly combine conflicting recommendations. Resolve them against source code, tests, user intent, and project conventions.
- Keep mutation ownership clear. Prefer one writer per file or workstream.
- Ask children to cite concrete paths, symbols, line ranges, commands, and observed results.
- Never claim a delegated test passed unless its actual result was returned, and rerun critical integration checks from the parent when practical.
- Cancel runs that are no longer useful.
- Keep the user informed when orchestration materially increases scope, time, or cost.
- The parent agent remains accountable for the final answer, implementation, and validation.

## Reporting

After orchestration, summarize:

- why delegation was used and how work was divided;
- the findings or changes accepted after verification;
- files changed by each writer, if any;
- commands and tests actually run with their results;
- disagreements, failed or cancelled runs, assumptions, risks, and unresolved issues;
- any coverage limits or manual checks still required.
