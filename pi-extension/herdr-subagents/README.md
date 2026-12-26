# Herdr Subagents

[Package overview and installation](../../README.md#install)

Mention existing Pi sessions, open persistent user-managed agents, or run up to four fresh, one-shot Pi workers in dedicated **background tabs in the parent’s Herdr App space**. Each worker tab and saved Pi session share a short descriptive name, for example `Review API · a3f2e810`.

## Requirements

- [Herdr App](https://herdr.dev) and its `herdr-app` and `hc` CLIs on `PATH`. Use versions with `tab.new` background launch, Core sender tags, and Pi OSC 7501 status support. Tested with Herdr App 0.1.21, Core 0.1.23, and Pi 1.11.0–1.12.0.
- Run the parent Pi **inside a local Herdr App tab**. Legacy Herdr TUI, standalone Core, and remote spaces are not supported.
- Leave Herdr Core `notes` enabled (the default). Core’s `<hc from="…">` envelope is required to attribute reports. No `hc --force` is used.
- Pi must be available to the app’s terminal launcher. On macOS/Linux, if the parent is under Fence, workers use the bundled Fence-aware launcher (`fenced-bin/pi`); there is no unfenced fallback. On Windows, child Pi tabs launch via Node’s in-process wrapper (`launch.mjs`) and Fence sandboxing is not supported (fenced launches fail closed).

## Collaborate with persistent Pi sessions

Load this extension in each interactive Pi session (`/reload` after updating). Type `@` and start typing a tab or session name. Live, compatible Pi sessions in any local Herdr App space appear alongside file suggestions. Shell tabs, remote spaces, and saved sessions that aren't running don't appear. If a live Pi tab is missing, make sure the extension is enabled there and run `/reload` in that tab too.

Selecting a **Pi** entry inserts a reference such as `@[API Review](pi:t2c:123456abcdef)`. Select it again after the peer reloads or changes sessions.

- **Delegate part of a prompt:** “Implement pagination here. Ask @API Review to check the tests for missing cases without editing files.” Select the agent from the menu rather than typing its name as plain text.
- **Create and assign:** “Open a persistent Pi tab called API Review and have it check the pagination tests.”
- **Create without assigning:** “Open a Pi tab named Design using provider/model with low thinking. I’ll work there later.”

The current model decides what task to send with `herdr_delegate`. A mention alone sends nothing. The extension sends the model's assignment, not an automatic copy of the conversation or attachments. Existing sessions keep their own history, model and tools. A read-only *instruction* is not a tool restriction.

New peers require confirmation and inherit the current working directory, provider/model, thinking level, agent directory, offline and Fence settings. Specify an available model ID or unique name to override the model. Ambiguous models and unsupported thinking levels need clarification. New peers start with fresh context in a named background tab. They **never auto-close**, even if launch readiness or delivery is uncertain, and do not consume worker slots.

Replies arrive automatically for the assigned turn only. A new prompt in the recipient can cancel forwarding. Busy or blocked peers are not queued or interrupted. If delivery is `unknown`, check the tab before sending anything else. Keep Core notes enabled. Only use this with trusted local sessions: peers can act with their own Pi tools and permissions.

## Delegate to a one-shot worker

```ts
herdr_subagent({
  name: "Review API",
  task: "Review the new pagination API for compatibility. Do not edit files.",
  parallelReason: "I will add pagination regression tests while the review runs.",
  tools: "read,grep,find"
})
```

Workers use the parent’s model and Pi agent directory. `cwd` defaults to the parent’s working directory and `thinking` inherits the parent’s level unless overridden. `tools` is an optional comma-separated allowlist; the worker’s report tool is kept available. Workers share the requested working tree, so parallel writers should touch disjoint files or use separately prepared worktrees.

Results arrive automatically. Continue independent work or end the turn after dispatch; do not poll. Final answers are forwarded through `hc`. Reports that arrive close together or during the same busy parent run are grouped into one Pi follow-up. Blockers can be queued sooner. Successful reports include up to 2,000 characters, with the saved session path when clipped. Work in progress and elapsed waits do not generate model messages. Workers can use `report_to_parent` for a blocker or to propose independent work, but cannot spawn another worker through this extension.

## Inspect or manage workers

`herdr_subagent_control` supports `list`, `focus`, `interrupt`, `detach`, and `close`. Except for `list`, supply the `jobId` from dispatch. `detach` stops supervision but leaves the tab running. `close` targets only the original worker pane, never other panes added to the tab.

Successful workers are cleaned up after the report batch is submitted, provided the original tab is inactive, still matches, and has completed only the assigned turn. Submitting your own prompt in a worker tab takes it out of automatic supervision. Active, renamed, split, blocked or failed tabs can be retained for inspection. Named Pi sessions remain after the tab closes. Parent reload, exit and session changes revoke outstanding assignments and leave existing tabs alone; jobs are not adopted on restart. An ambiguous send is never retried. If Core confirms it typed nothing, a worker can wait through long parent turns and retry its report once. Check the named worker session if a report never arrives.

See [Architecture](docs/architecture.md) for routing, lifecycle, and cleanup details.