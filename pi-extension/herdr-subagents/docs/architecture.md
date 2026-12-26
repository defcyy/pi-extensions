# Herdr App delegation architecture

The extension delegates to persistent user-managed Pi sessions or fresh one-shot workers. `herdr-app` owns layout; `hc` owns terminal messaging and lifecycle state. There is no legacy or headless backend, split geometry, session-file scanning, terminal scraping, or secondary result transport.

| Module | Responsibility |
|---|---|
| `index.ts` | Parent tools, per-session job registry, lifecycle, and batched reports |
| `herdr.ts` | Bounded argument-array CLI calls, layout validation, and ownership checks |
| `mentions.ts` | Mixed file/agent completion and session-bound mention parsing |
| `peers.ts` | Peer advertisement, request authorization, persistent launch and assignment-specific replies |
| `worker.ts` | Worker-only input, exceptional reporting tool, and Pi final-answer forwarding |
| `messaging.ts` | Versioned Core message envelope and report clipping |
| `policy.ts` | Naming, launch arguments, routing, and budgets |
| `fenced-bin/pi` | POSIX Fence-aware launch without an unfenced fallback |
| `launch.mjs` | Windows in-process Node wrapper for child Pi env and argv |

## Persistent peers

Interactive non-worker sessions advertise `pi.peer.v1=<pid>:<random session token>` using `hc label`, using Core’s foreground PID when it belongs to a non-shell or one-shot wrapper process (such as `pi.cmd` or `npx`) and falling back to `process.pid` otherwise. Verify the caller is in a local App space, then look up Pi terminals across the App’s local spaces. Check Core’s live Pi status, foreground PID (rejecting shells that outlive Pi), and label before offering or routing to a peer. Remote spaces and detached Core terminals are excluded. A tab or session name is only a display hint. Cache candidates for 1.5 seconds for completion (never caching discovery failures), never for sending. The token rotates on session start; it prevents accidental stale routing, not impersonation by processes on the same account.

`herdr_delegate` accepts `{ target, task }` or `{ create: { name, model?, thinking? }, task? }`. Only a matching local interactive prompt grants mention targets. A new tab requires interactive confirmation and inherits launch settings without any worker route, lease, tool restrictions or cleanup. Creating a peer without a task returns immediately without waiting for readiness. The receiver checks the packet’s destination token, live sender, duplicate key and Pi idleness. Core retains `done` or `error` after a turn but only supports `--if idle` or `--if working`; use the idle guard at startup and receiver checks for settled sessions. No assignment retries or forced input. Status checks and sending are not atomic.

An accepted assignment disables further delegation through these tools during the run. Only the matching prompt’s settled answer can be returned, with no transcript or session path. A user takeover, unrelated custom message or session shutdown invalidates forwarding. Reports must match an outstanding sender, job and random reply key; the first matching reply consumes the route. Sender routes expire after 24 hours or session shutdown. Peer reports share the worker batch but have no worker job and cannot invoke cleanup. There is no peer supervision, durable delivery acknowledgment, or automatic recovery after reload.

## Worker dispatch and routing

1. Require a descriptive name, self-contained task, nonblank parallel rationale, active parent model and session. Reserve one of four slots **before** asynchronous launch.
2. Find the calling `HC_TERMINAL_ID` in `herdr-app ls`. Use that tab’s local space, not the focused space. Create one tab with `focus: false` and launch Pi with a matching `--name`, the parent’s model and thinking level, and the worker marker.
3. Verify the Core terminal address and original launch capability with `hc get`. Wait for a fresh Pi in `idle`, then submit a single assignment with `hc send --if idle`. Never retry an ambiguous delivery. While working, use Core’s blocking `hc wait`; short local status checks cover startup, blocked status, and the grace period after settlement for an in-flight report. These checks do not involve the model.
4. The worker’s Pi `input` hook validates the Core sender tag, job ID, per-job capability, and active lease before transforming the assignment into a normal task. Worker-marked processes never register parent tools. The worker binds the assignment to its Pi session, reads the latest assistant message from Pi’s in-memory session branch on `agent_settled`, and sends one bounded report with `hc send`. It does not replay the transcript or ask the model to make a separate completion tool call.
5. The parent’s Pi `input` hook consumes protocol packets, including stale or invalid ones. It accepts at most one report per active job, matching sender, capability, and parent session, and immediately finishes supervision and queues the report. The protocol envelope never reaches the model; accepted content is labeled as worker findings in a batched Pi follow-up. Completed and handover reports wait for the parent’s `agent_settled` event if it is busy; blockers can be flushed earlier without closing queued completed tabs. Submit the batch to Pi before attempting automatic cleanup; submission is not a durable acknowledgment.

Core sender tags arrive as interactive text, not authenticated Pi events. Do not treat a tag alone as authority, or any report as a user instruction. The capability prevents accidental routing across jobs; these mechanisms are not isolation from processes running under the same account. A private temporary directory acts only as a revocable lease, not a report file. Detachment and shutdown remove it and abort local watchers. Nothing retries a timed-out `hc send`: Core can report `started: false` after Pi intercepts input successfully without starting a turn. If Core explicitly confirms it typed nothing because the parent is not ready, the worker waits for the parent to settle and retries its report at most once, with the lease still active.

## Lifecycle and cleanup

- Starting and working jobs update a local widget. Platform-blocked jobs notify the parent once per observed blocked episode, remain supervised, and are never forced through approval UI. A worker-reported blocker ends the assignment but retains the tab.
- Only completed jobs and handovers are eligible for automatic cleanup. Confirm settled Pi status, exactly one Core turn, launch identity, original tab and local space, unmodified tab name, and an inactive tab with one terminal. Ordinary interactive worker input revokes its lease and stops forwarding; the worker stays open. Target `pane.close`, so even a mod pane not listed as a terminal is not closed. The last pane’s closure removes the dedicated tab. The app does not expose an atomic check-and-close; changes concurrent with that call are possible.
- Failure or uncertainty retains the tab. A renamed or focused tab can be inspected without losing the saved result. Explicit control targets only the verified worker pane or terminal.
- Shutdown clears pending reports without waking a replacement session and does not close live tabs. Revocation stops future reports; an already in-flight Core send cannot always be recalled. A replacement Pi with the extension installed consumes stale protocol packets without treating them as user prompts.
- Report budgets are 2,000 characters for success, 1,000 for handover or failure, and 500 for a blocker. Clipped answers, handovers, and incomplete model outputs include the Pi session path when available. A model output limit is a failure, not a completed assignment. No background status chatter is added to the model context. If the parent cannot receive input or Core notes are disabled, inspect the named worker session rather than trusting an ambiguous transport acknowledgment.

## Validation

Use `pnpm test` and `pnpm typecheck`. Automated tests use synthetic terminals and cover admission, background placement, title consistency, Fence and tool scope, result validation, batching, revocation, and safe cleanup. Live App smoke tests separately exercise command/API compatibility, launch and focus behavior, and native Pi-to-Pi delivery.