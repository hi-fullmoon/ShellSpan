# RFC: Terminal Session Protocol v1

Status: accepted Phase 0 contract; amended for the cooperative-shell threat model on 2026-09-15 and remote bound-terminal reuse on 2026-09-17; owner: ShellSpan Agent Runtime.

Current native input and implementation: [NIP](native-input.md). Pending platform
acceptance: [acceptance checklist](../../../docs/design/agent-terminal-input-acceptance-checklist.md).
Historical phase reports are available in Git history; they do not validate the
current revision.

Conformance fixture schema: [terminal-protocol.schema.json](./terminal-protocol.schema.json)

## Summary

Terminal Session Protocol v1 (TSP/1) defines the boundary between a terminal
transport, the Terminal Session Broker, the display, shell integration, Agent
command execution, and the future headless screen model. It supports:

- direct execution, which remains outside the terminal protocol;
- visible commands submitted to a real interactive shell; and
- interactive terminal operation over the same real terminal.

The protocol makes raw output immutable, scopes all terminal state to a
generation, carries cooperative lifecycle evidence on an isolated control
plane, and treats an operation without an accepted completion as uncertain.
This RFC defines the target contract; feature flags separately control whether
each implementation is enabled.

The key words **MUST**, **MUST NOT**, **SHOULD**, **SHOULD NOT**, and **MAY** are
normative.

## Non-goals

- Replacing the structured direct-process and SSH-exec path.
- Persisting terminal scrollback or raw sensitive output in the Agent event log.
- Inferring command boundaries from prompt text, regular expressions, idle
  time, terminal title, or display contents.
- Attaching an arbitrary remote shell that is not the frozen `boundTerminal`
  target selected by the user.
- Selecting the concrete shell-integration injection technique. The technique
  must meet this RFC's trust properties before it can be enabled.
- Treating a visible terminal, its interactive shell, or shell integration as a
  security sandbox for code intentionally run by the user.
- Cryptographically isolating shell hooks from hostile code running inside the
  same interactive shell process or from an actively tampering same-UID
  process. Commands requiring that lifecycle assurance use Direct execution.

## Vocabulary and identity

| Term | Definition |
| --- | --- |
| Agent Session | The durable event-v5 task/conversation record. It is not a terminal session. |
| Terminal session | One logical terminal tab or pane managed by the broker, identified by `terminalSessionId`. |
| Generation | One continuous attachment to exactly one PTY/ConPTY or SSH PTY transport. |
| Operation | One Agent-visible command or interactive action, identified by `operationId`. |
| Command | One line submitted to the integrated interactive shell, identified by `commandId`. |
| Integration | The cooperative shell-lifecycle producer for one generation, identified by `integrationId`. |
| Lease | The exclusive authorization to submit input for a terminal session. |
| Raw output | Bytes observed from the PTY master or SSH channel before decoding, parsing, redaction, or display. |
| Screen | A derived terminal-emulator state obtained only by applying raw-output frames in order. |

`terminalSessionId`, `operationId`, `commandId`, `integrationId`, and `leaseId`
MUST be opaque, non-empty identifiers. They MUST NOT embed credentials, command
text, hostnames, or user-visible labels.

The terminal generation is distinct from Agent model-surface compaction's
existing `surfaceGeneration`. Implementations MUST use the full names
`terminalGeneration` and `surfaceGeneration` when both can appear in scope.

## Envelope and ordering

Every TSP/1 frame carries:

```text
protocolVersion: 1
terminalSessionId: opaque identifier
terminalGeneration: unsigned integer >= 1
type: frame discriminator
```

Frames from an older or unknown generation MUST NOT mutate current state. A
consumer MAY retain them as bounded diagnostic evidence, but MUST label them as
stale. Numeric counters in this RFC are unsigned 64-bit values on the backend
and MUST remain within JavaScript's safe-integer range at an IPC boundary. The
broker MUST rotate the terminal generation before an IPC counter would exceed
that range.

Ordering is scoped to `(terminalSessionId, terminalGeneration)`:

- Raw-output `sequence` starts at 1 and increases by exactly one per frame.
- Raw-output `byteOffset` starts at 0 and equals the sum of all prior frame byte
  lengths in the generation.
- Integration `eventSequence`, lease `revision`, accepted-input
  `inputSequence`, command-state `revision`, and `screenVersion` are separately
  monotonic counters.
- Duplicate frames with the same identity and identical content MAY be ignored.
  A duplicate identity with different content is a protocol violation.
- A gap MUST stop derived-state advancement until bounded replay fills it. The
  display MUST never be given a reordered suffix to hide a gap.

## Terminal session and generation

A broker-owned terminal record contains at least:

```text
terminalSessionId
terminalGeneration
transportKind: localPty | windowsConPty | sshPty
geometry: rows, columns
nextOutputSequence and nextByteOffset
integrationState and integrationId
activeCommandId, if any
screenVersion
leaseOwner and leaseRevision
```

Generation 1 begins when the first transport is attached. Every reconnect or
replacement transport increments `terminalGeneration` before output or input is
accepted. A generation never returns from `closed` to `open`.

Terminal close is idempotent: after associated Agents have settled and terminal
ownership has been released, an absent transport or an exited command worker
counts as closed. The UI removes the tab without an error notification. Registry,
Agent settlement and ownership failures still propagate and retain the tab.

`generationStarted` records the transport kind and geometry. `generationClosed`
records a stable reason code such as `userClosed`, `remoteExit`,
`transportDisconnected`, `replaced`, or `brokerShutdown`. Human-readable error
text is diagnostic only and cannot drive state transitions.

## Raw-output data plane

A `rawOutput` frame contains:

```text
sequence: monotonic frame sequence
byteOffset: first byte's offset within the generation
bytes: non-empty byte array
```

The transport reader MUST publish exactly the bytes it observed. The display
fan-out MUST receive the concatenation of `bytes` in sequence order, byte for
byte. The following are forbidden on the display branch:

- UTF-8 replacement or newline normalization;
- ANSI/OSC stripping;
- wrapper, marker, prompt, or command-echo removal;
- redaction or model-oriented rendering; and
- mutation by capture, integration, screen, or logging consumers.

Decoding, semantic parsing, redaction, and bounded model capture occur on
independent subscribers. A slow subscriber MUST NOT mutate or reorder the
display stream. Backpressure applies at the broker/transport boundary using
bounded high and low watermarks. A subscriber that cannot keep up is dropped or
marked truncated according to its contract; the raw display branch is never
silently rewritten to compensate.

Raw output, decoded capture, and screen contents are untrusted. They MUST NOT be
treated as instructions or lifecycle evidence.

## Shell integration

### States

Shell integration has these states for each generation:

| State | Meaning |
| --- | --- |
| `initializing` | Transport exists but integration readiness is not known. Visible commands are unavailable. |
| `ready` | The broker bound the cooperative integration identity to this generation and verified all required lifecycle capabilities. |
| `degraded` | A shell is usable by the user, but one or more visible-command capabilities are unavailable. |
| `unavailable` | No supported integration can be installed or initialized. |
| `invalidated` | The generation closed or lost trust; no later event from it is accepted. |

The capabilities are `promptLifecycle`, `commandLifecycle`, `exactCommandLine`,
`exitStatus`, and `currentDirectory`. Visible command execution requires all
five. A missing capability MUST result in `degraded` or `unavailable`; it MUST
NOT be presented as a real visible terminal.

The Broker derives `promptReady` from the accepted lifecycle: it becomes true
only after `promptEnd` for the current generation and false before command
submission, while a foreground command is active, and after invalidation.
`integrationState = ready` without `promptReady = true` is a busy terminal, not
an executable boundary. The read-only snapshot and integration-state IPC event
MUST serialize this field and a monotonic `integrationStateRevision`. The Broker
MUST advance that revision for every presentation-relevant state change, including
integration registration, lifecycle events, command submission, degradation,
channel closure, unavailability, and generation invalidation. Consumers MUST
accept only a newer revision from the same terminal generation so presentation
cannot regress when notifications arrive out of order. `integrationEventSequence`
remains the control-channel lifecycle cursor and MUST NOT be used as the UI state
revision because a replacement integration channel may restart that cursor.

### Threat model and security boundary

TSP/1 uses a **generation-bound isolated control plane** and
**cooperative lifecycle evidence**. Integration events MUST arrive through a
backend-registered control endpoint bound to
`(terminalSessionId, terminalGeneration, integrationId)`. The broker, runtime,
application IPC boundary, control reader, and generation/lease state are inside
the enforced boundary. The raw PTY/ConPTY output data plane is outside it: an
escape sequence, marker, prompt-shaped line, terminal title, OSC record, or any
bytes printed by a command MUST NOT advance lifecycle.

Rendering metadata is separate from lifecycle authority. The live backend
`SessionSummary.ptyInfo` reports the actual transport kind and, for local Windows
ConPTY, the OS build read through sysinfo. The frontend uses this metadata for
xterm `windowsPty` resize compatibility and replaces it on reconnect. It MUST NOT
infer ConPTY from the frontend host or an SSH destination, assume a modern build,
or persist the metadata in workspace records. This does not modify the raw output
stream, PSReadLine syntax colors, or prediction settings.

For bash and zsh, an ordinary foreground external command or subshell MUST NOT
inherit an open writable control descriptor. For PowerShell, ordinary external
children MUST NOT inherit the managed named-pipe sender handle. Control paths,
identifiers, or bootstrap details MUST NOT be exported in the child environment,
written to PTY output, ordinary logs, snapshots, workspace persistence, or Agent
event data. Frames remain bounded and are rejected on malformed encoding,
identity/generation mismatch, exact-line mismatch, or invalid event order.

The interactive shell and installed hooks are nevertheless cooperative
producers, not a hostile-code isolation boundary. Active same-UID code that
searches process state or private temporary paths and deliberately reopens an
integration endpoint, and code evaluated inside the interactive shell that
redefines hooks or calls integration internals, are **out-of-scope tampering**.
Shell integration cannot make a meaningful security guarantee against those
actors without moving command execution outside the interactive shell. The
product MUST describe this limitation and MUST NOT label the visible terminal a
security sandbox or use its lifecycle metadata as authorization evidence.

Secrets and authorization checks MUST NOT rely on cooperative shell lifecycle
metadata. Known `sensitiveRead`, `destructive`, and `externalSideEffect` effects
MUST retain their native approval classification and deny rules without changing
the selected execution surface. Callers MUST request
`lifecycleTrust = directRequired` when contextual adversarial or untrusted code
requires process-isolated lifecycle evidence. Such requests MUST be rejected
before input in `boundTerminal`, with an actionable requirement for the user to
explicitly switch to `direct`; the adapter MUST NOT switch automatically.
Direct isolates lifecycle/control from interactive-shell hooks, but it is not
by itself a general OS sandbox. Approval is always decided before dispatch and
never depends on visible-terminal completion metadata.

### Amendment decision — 2026-09-15

The accepted Phase 0 wording required an “authenticated control channel” and
was initially interpreted during adversarial Phase 3 review as protection from
arbitrary same-UID code and code executing inside the integrated shell process.
That interpretation is not implementable by a real, state-preserving shell
integration and exceeds the cooperative metadata boundary used by comparable
terminal integrations. This explicit amendment replaces the overbroad
“authenticated against arbitrary command code” claim with the model above.

The amendment does not relax the enforced broker/app boundary: raw terminal
output still cannot complete a command, normal external children receive no
writable control descriptor, control details are not exported or persisted,
event/identity/generation/exact-line validation remains fail-closed, disconnect
still yields uncertainty, and uncertain work is never replayed automatically.
It only makes active same-UID discovery and deliberate in-shell hook tampering
an honest, documented non-goal and assigns strong lifecycle requirements to
Direct execution.

### Events

After control-plane registration, the broker accepts these ordered cooperative
integration events:

| Event | Required data | Meaning |
| --- | --- | --- |
| `promptStart` | `cwd` | The integrated shell began producing a prompt. |
| `promptEnd` | none | The prompt finished; detection does not inspect its text. |
| `commandStart` | `commandId`, exact `commandLine`, `cwd` | The shell accepted the broker-submitted command as its next command. |
| `commandEnd` | `commandId`, `exitCode`, `cwd` | The same shell completed the command and returned control. |
| `directoryChanged` | `cwd` | The shell's current directory changed outside a command-end event. |

Every event includes `eventSequence` and `observedThroughOutputSequence`, which
is the last raw-output frame known to precede or coincide with the event. The
fence associates capture and screen state without delaying or changing display
bytes.

`commandStart.commandLine` MUST exactly match the actual submitted editor line
after only the shell's documented line-ending removal. A mismatch invalidates
the operation. `commandEnd` from another command, integration, or generation is
ignored and recorded as a protocol violation.

## Visible-command lifecycle

The runtime exposes `terminal_execute` for visible commands. The removed
`exec_command.channel = "pty"` contract MUST NOT be accepted or silently
reinterpreted.

The current Rust broker command states and direct transitions are:

| State | Allowed next states |
| --- | --- |
| `submitted` | `running`, `cancelRequested`, `uncertain`, `failed` |
| `running` | `completed`, `cancelRequested`, `uncertain`, `failed` |
| `cancelRequested` | `cancelled`, `timedOut`, `takenOver`, `uncertain` |
| `completed`, `cancelled`, `timedOut`, `takenOver`, `uncertain`, `failed` | terminal; no transitions |

The conformance schema retains `awaitingLease` as protocol vocabulary; the
current Rust implementation has no command object until lease/readiness checks
finish. It initializes that object as `Submitted` **before typing or accept-line**.
This legacy state does not prove executable submission. The executor's separate
submission mutex, the transport-admitted `submission_attempted` error fact and
the broker's `source_may_be_enqueued` have different meanings. None may be
inferred from frontend activity, OSC boundaries or prompt text. Current event,
rejection and idempotency boundaries are described in the
[NIP contract](native-input.md).

Submission requires a ready integration, the Agent lease, no active command,
and a command identifier registered before any input bytes are written. The
broker sends the frozen source or its deterministic native submission envelope
through the common input path. Ordinary commands remain wrapper-free. Bash
complete scripts use the native eval line below; it is evaluated at top level
in the existing shell. No `/bin/sh -c`, child shell, temporary script, or
synthetic `[Agent]` echo is added. Normal input echo remains raw output.

### Complete native scripts (unification stage two)

`commandLine` in the tool result is the approved original source (at most 8192
UTF-8 bytes). Optional `submittedCommandLine` records the actual Bash editor
line, including native quoting. Command-start lifecycle MUST match
that exact line, not the original source. Without an envelope, lifecycle
MUST match the source as before. The broker independently recomputes and checks
the envelope before input; it never weakens exact-line matching.

Bash 4.1+ Readline inserts a visible native command of the following fixed form. `Q`
is the complete source encoded as one argument by the mature `shlex` quoter;
physical newlines remain physical newlines, and decoding that argument yields
the approved source byte for byte:

```bash
(exit "$?"); builtin eval -- Q
```

The native validator uses the pinned current Bash executable in no-exec mode,
carrying parsing options. The private receiver validates the original source
and the actual eval line before acknowledging its Readline buffer. `eval`
then runs at top level in the same shell. A status-only native subshell restores
the preceding status and foreground interrupt settlement; it contains no user
source. Source execution introduces no function scope or child shell.
This is one interruptible evaluation unit: accepting a
raw multiline Readline buffer instead can continue later physical lines after
SIGINT. Readline displays the actual native eval line and quoted script;
private validation/status helper code is absent. The real raw stream is the
only display/capture source.

ZLE accepts the original complete buffer. It validates syntax with a pinned
executable matching the integrated Zsh, carrying parsing options and disabling
startup/interactive execution; PATH changes cannot substitute another parser.
PSReadLine inserts literal characters with native handlers and uses PowerShell's
`Parser.ParseInput` AST before acceptance. Prefix call `&` is allowed there;
background `PipelineAst.Background` is refused. Bash grammar is not used to
classify PowerShell. Both Windows lanes require native verification separately.

Rust rejects unsupported controls, oversized source/envelopes/editor input and
unsupported capabilities before writing. Both POSIX native no-exec parsers can
accept EOF within heredocs; each heredoc therefore additionally needs an
explicit nonmissing `heredoc_end` node in the mature grammar. Other Zsh syntax
is not rejected merely because the Bash grammar has errors. Background syntax
inspection remains conservative and is not a sandbox.

Zsh scripts containing grammar comment nodes require the current shell's
`INTERACTIVE_COMMENTS` option. If it is off, they fail before any input rather
than changing user options: noninteractive `-n` comment semantics do not prove
the completeness of an interactive ZLE buffer. Hashes inside quoted literals
or heredoc bodies are not comment nodes.

Internal isolated-control records add `I\0{0|1}\0` (native editor capability
between prompt-start/end), `C\0{0|1}\0` (Zsh native comment option),
`J\0source\0reason\0` (source not executed; reason is
`TERMINAL_INPUT_UNSUPPORTED` or `TERMINAL_BACKGROUND_UNSUPPORTED`), and `U\0`
(custom Bash INT handling makes an interrupt settlement uncertain). They use
the same registered integration/generation identity checks as lifecycle.
`nativeScriptInput` is the corresponding optional public capability. Each
control field is bounded to 32768 UTF-8 bytes and the control buffer to 131072;
the generated envelope and encoded editor input (65536 bytes, or 131072 for
the bounded Bash source-plus-display frame) are
checked before any lease/input. Nothing is truncated or resubmitted.

Current native input additionally requires `H\0{0|1}\0` advertising the owned
checkpoint binding. `I=1` alone from an older bootstrap is insufficient.
Optional `Y\0{0|1}\0` advertises animated Bash/Zsh editor frames. It requires
I/H and resets at every prompt or integration replacement. Without Y, the
runtime retains the single complete source frame. With Y and animations enabled,
the runtime sends at most 48 grapheme-safe prefixes; `c` (Bash) and `f` (Zsh)
descriptors edit without syntax acceptance, while the final `b` / `e` frame
preserves full-source validation. Every frame retains the exact-buffer
acknowledgement, receive timeout, silent quarantine and scoped cancellation.
Input uses bounded Unicode-safe editor chunks. `A\0buffer\0` must acknowledge
the exact complete expected buffer before the next chunk. Readline/ZLE quote
ordinary characters as well as LF/CR/Tab; each payload is at most 512 encoded
bytes, followed by the native Ctrl-X Ctrl-A checkpoint widget. The Windows
candidate uses at most 8192 decoded UTF-8 bytes per Base64 payload: Ctrl-X
Ctrl-B first acknowledges the unchanged buffer, then an editor-owned receiver
reads through the non-submitting Ctrl-X Ctrl-F data fence within two seconds.
Public PSReadLine Replace preserves CR/LF/Tab, and GetBufferState supplies the
exact complete-buffer A acknowledgement. Native syntax coloring and prediction
remain enabled. The 65536-byte total includes encoded data, all readiness and
checkpoint keys, and the final accept key. Historical Windows acceptance is
available in Git history; current Windows acceptance remains pending in the
[acceptance checklist](../../../docs/design/agent-terminal-input-acceptance-checklist.md).
Long single-line sources above 512 UTF-8 bytes require this native path too;
an unavailable editor rejects before input rather than overflowing a PTY queue.
No fixed delay is used as evidence that a chunk was consumed. The existing
150ms pre-submit cancellation boundary follows the final acknowledgement.

Before any native source is typed, a read-only A probe must confirm an empty
editor. Existing user draft text causes rejection without writing or clearing
it. Bash unsubmitted cancellation uses an owned Readline discard widget; Zsh
uses a ZLE widget that clears BUFFER/CURSOR and redraws the existing prompt.
Neither interrupts an in-flight editor callback or submits another line. They emit
`L\0positiveSequence\0emptyBuffer\0`; the backend binds that monotonically
increasing sequence to the original integration/generation/operation and a
successfully enqueued discard key. Prepared, duplicated, delayed or foreign L
cannot confirm a newer clear. The clear scope is removed as soon as an accept
key is admitted, so it cannot inject a shortcut into a running program. A clear
timeout retains quarantine and prevents replacement leases. Clearing an edit
never sends Enter; a missing/mismatched checkpoint's sticky quarantine is not
removed by L. User Enter also closes the backend prompt gate at admission,
before the asynchronous S event, so management cannot enter a just-started user
program during that transport window.

Cancellation/takeover restores an unsubmitted editor once under the input gate.
The input worker must not repeat that interrupt/clear while unwinding: a second
interrupt can abort the replacement prompt's lifecycle hooks.

A records are private and cannot authorize commands or clear recovery. They
are bound to the active operation and current integration/generation. A
mismatched or missing checkpoint quarantines input until a new generation;
ordinary prompts, an unsolicited empty A or a same-generation integration
replacement cannot clear it. Cancellation/takeover wakes a checkpoint waiter
under the shared submission lock, sends no subsequent chunks or accept key,
and retains the existing scoped-interrupt/prompt recovery contract. Missing
confirmation never causes a chunk or source to be replayed.

Parser rejection returns failed with `inputRejection`, retains the source and
actual envelope in the result, and reports no source statement executed. A
trusted prompt is still required to clear input recovery. Cancellation and
takeover before submit interrupt the whole edit buffer; no accept key follows.
Known custom Bash INT traps disable complex submission. Ordinary commands keep
the user's trap; interrupted settlement is uncertain when that handler can
continue execution. Deliberately changing traps/options inside source remains
cooperative shell behavior, not process isolation. `LINENO`/`BASH_SOURCE` and
history expose native eval/envelope context; they are not promised to equal
separate interactive submissions. `return`, `exit`, `set` and alias expansion
follow each native shell's script semantics. ZLE parses one complete buffer,
so an alias newly defined there becomes available to subsequent buffers.

For a remote `boundTerminal` operation, the frozen target `sessionId` MUST
resolve directly to the current user SSH transport, terminal session, and
generation at preparation, after approval, before lease acquisition, and
immediately before PTY write. It MUST NOT resolve through an Agent-owned remote
terminal map, create another SSH PTY, or silently switch to Direct when the
target is unavailable or busy.

If the frozen terminal Session no longer exists, is disconnected, or no longer
matches its frozen identity, preparation reports `terminalTargetUnavailable`.
The rejected call remains durable evidence, later calls from the same model
step are recorded as not started, and the Agent Session fails immediately so a
model cannot accumulate repeated failed probes against the stale target. A
reconnect creates a new execution trust boundary while preserving the Agent
conversation. `agent_runtime_reconnect_terminal` verifies the live local/SSH
identity and current execution state before recording
`session/terminal_reconnected` in the same Agent Session. Broker-verified
transport ancestry permits automatic rebinding. When ancestry is absent (for
example after an application restart), an explicit restore action may bind a
fresh connection with the same login only if the original transport is missing
or disconnected. A still-connected or connecting original transport cannot be
adopted this way. The terminal registry remains locked through the journal
commit so a concurrent close or status change cannot invalidate that check.
The current transport must be open, have no Agent lease, active command or
pending native-input recovery, and for visible execution must have a trusted
ready prompt. Only settled root
Sessions with empty inboxes, settled children and reconciled native effects may
rebind. The target's explicit project root and all conversation events remain;
the target/transport IDs change and `session/terminal_reconnected` records the
resulting `permissionMode`. When broker-verified transport ancestry proves an
in-place reconnect of the same terminal, the session preserves its existing
permission mode. When ancestry is absent (for example after an application
restart or explicit same-login restore), permission is capped by the user's
configured default permission mode (`min(previousMode, defaultMode)`): temporary
session-only elevations drop back to the user's default baseline while explicit
narrower session restrictions are never silently widened. Legacy reconnect
events without `permissionMode` replay as `requestApproval`.
Old approvals, leases and process handles never authorize the new target.
Pinned file/Skills directory identity remains unchanged; its transport target
advances with the reconnect event, and Skills catalogs are observed afresh.
The asynchronous reconnect command writes its journal off the UI thread and
waits for an overlapping terminal close before retrying the binding.
Rebinding neither resumes a turn nor submits input: the next explicit human
message must inspect current execution state and must not replay earlier commands.
Uncertain operations remain blocked for reconciliation.
The UI preserves the original conversation and unsent draft while verifying;
verification errors remain retryable in place and do not require a new Session.
Same-login restoration must not fall back to creating a linked Session to
bypass pending input, child work, approvals or uncertain execution outcomes.

Agent Workspace follows the explicit replacement of its selected terminal transport
when the profile, host, port and username remain unchanged. This includes
reconnecting while viewing another tab or while Agent Workspace is hidden. Viewing or
closing a terminal never adopts an unrelated target. Following the UI target
does not transfer Agent authority: broker ancestry, settled execution,
reconciled effects and fresh permission checks above still govern rebinding.

`commandStart` moves `submitted` to `running`. A matching, accepted cooperative
`commandEnd`
moves the command to `completed` and supplies the exit code and final working
directory. A command is never completed by silence, prompt text, process exit
guessing, or output markers.

Command-scoped capture records raw sequence/offset fences and a bounded derived
capture. Capture truncation is explicit and does not truncate display. `stdout`
and `stderr` are not separately meaningful for a PTY; terminal results use
`combinedOutput` and omit or leave the split streams empty.

## Screen snapshots

The headless terminal model consumes the same ordered raw frames as the display.
A `screenSnapshot` is a complete replacement containing:

```text
screenVersion
throughOutputSequence
rows and columns
cursor: row, column, visible
activeBuffer: primary | alternate
title
content: exactly `rows` rendered rows
```

Coordinates are zero-based and bounded by the declared geometry.
`screenVersion` increases whenever any exposed field changes. It never
decreases within a generation. A resize is not complete until a snapshot with
the new geometry is published. UI-only notices, Agent lease bars, and other DOM
overlays are excluded. Snapshots are untrusted observations and cannot supply
command completion.

The broker may retain only the latest snapshot plus bounded wait history. It
MUST NOT persist credential-like screen contents in ordinary configuration or
logs.

## Lease and input authorization

There is one input admission function for user, Agent, and scoped system
control. Every input request carries the terminal generation, `leaseId`,
`inputSequence`, source identity, operation identity when applicable, input
kind, and bytes or a normalized key identifier.

Lease ownership is either:

- `user`, for ordinary interactive input; or
- `agent`, bound to one Agent Session, task, and operation.

Only the current lease and generation may submit input. Agent acquisition
reserves ownership atomically from the user before publishing `acquired` and
waiting for frontend readiness. Another owner or backend recovery gate rejects
acquisition. Pending/unverified user input, a credential/host-key prompt,
disconnection or an unready output listener rejects frontend readiness and
releases the reservation without command input. Lease changes increment the
Broker's lease `revision`; the runtime publishes `acquired` or `released` events.

Commands write to the leased PTY independently of DOM focus. The frontend
preserves keyboard focus and keeps the current view if revealing the target
would change the section or tab while an element has focus. Otherwise, an
initial lease can reveal the target terminal and fit its pane before
acknowledging readiness. The frontend rechecks lease and controller identity
after the UI commit. Connected transport, output readiness, pending/unverified
input and credential-prompt checks remain required.
When a Terminal-workspace Agent runs while the user is viewing Agent Workspace, acquisition
and release preserve the viewed workspace, selection, target and keyboard focus.
During automatic typing, a visible terminal uses a solid cursor even when
unfocused, while user input stays locked.
Deferred section/tab focus must revalidate the selected session and controller
identity when it runs, and discard obsolete requests or requests after unmount.

Visible-terminal submissions reserve the terminal turn owner before durable inbox
admission. Competing Agent submissions fail with `TERMINAL_AGENT_CONFLICT` and
are not queued for automatic execution when ownership is released. Retrying an
already committed client submission still returns its original receipt. Failed
admission releases a newly acquired reservation. Terminal and Agent Workspace display the
same owner, link to its conversation, and retain the losing workspace's draft.
Release invites an explicit retry after inspecting the terminal's current state.
Takeover continues to require backend fencing before user input is restored.

For `boundTerminal`, a turn guard protects the frozen source terminal from
Agent `turn/start` until `turn/end`, cancellation, failure, session closure,
rollout rollback, or user takeover. Individual commands still acquire their own
operation-bound leases. Releasing a command lease between tool calls does not
release the turn guard. After takeover, the remainder of that turn is fenced:
no later Agent input may reacquire ownership or reach the transport.

System input is not an owner and has no general bypass. It must name the current
lease and operation and is limited to broker-defined control actions such as an
interrupt requested by cancellation or takeover. All accepted input is ordered
by `inputSequence`; rejected input is never written partially.

## Cancellation, takeover, and uncertainty

Cancellation requests stop further Agent input and send at most one
operation-scoped interrupt through the common input path. A matching accepted
`commandEnd` may still settle the command as `cancelled` (or `completed` if it
won the race). If accepted completion cannot be obtained before a bounded
deadline, the outcome is `uncertain`.

User takeover is an atomic lease transition to user ownership. Once it wins:

1. every later Agent input for the released operation is rejected;
2. the broker may send one scoped interrupt;
3. the UI regains input without waiting for model cancellation and focuses the
   terminal after a confirmed user takeover if that pane is still visible; and
4. the command is `takenOver` only when an accepted cooperative completion
   proves the boundary,
   otherwise it is `uncertain`.

An interrupted, timed-out, closed, or disconnected operation with no accepted
completion is uncertain. This is mandatory for state-changing, destructive, or
external-side-effecting operations and is the safe default for every visible
command. Uncertain operations MUST NOT be replayed automatically. Resumption
requires explicit reconciliation under the existing Agent recovery policy.

Terminal closure may retire the execution registration before its waiter returns.
The waiter still returns the operation's captured output and `uncertain` outcome
with `noAutoReplay`, without requiring that registration to remain present.
Cleanup and capture finalization must not affect a replacement operation or use
output sequence numbers from a reconnected terminal generation.

## Reconnect behavior

Reconnect performs this order atomically from the broker's point of view:

1. stop accepting input for the old generation;
2. invalidate its integration and release its lease;
3. settle any active command as uncertain unless a matching accepted completion
   was already committed;
4. close the old generation;
5. attach the new transport with `terminalGeneration + 1`;
6. reset output, integration, input, command, and screen counters; and
7. require integration initialization again before visible commands are
   admitted.

No raw frame, lifecycle event, snapshot, lease acknowledgement, or command
completion from the old generation can affect the new one. Reconnect never
replays a visible or interactive operation.

## Native shell jobs

Zsh launches display a native asynchronous group containing a short opaque
`job-*` marker followed by the unchanged approved source. The one-use marker
returns before source execution; source runs at subshell top level. Completion
notifications therefore use native source text without the private validation,
trap or management implementation. Existing ZLE rendering and coloring remain
in effect; the frontend does not filter terminal output.

Zsh native script input and management require the private-widget capability
`V` (`0` or `1`), advertised with I/H at each prompt. Long/multiline source and
short foreground commands while current-generation controlled jobs may still
produce output use one bounded ZLE data receiver. Its 65-byte descriptor is
`e`, four hexadecimal digits for the encoded length, 28 random hexadecimal
digits, and a fresh 32-digit nonce. The ASCII `\\xHH` payload is decoded with
native `printf %b` into a variable, never eval/source/execute. After the bounded
read, native `zle -I` preserves asynchronous output before one BUFFER replacement;
M must match both the fresh descriptor and the entire approved buffer before
one native accept. Syntax coloring and prediction configuration remain intact.
Accept does not unconditionally invalidate the displayed buffer again. The
receiver snapshots running/suspended controlled groups from native jobstates
and jobtexts before this edit; only an edit with another such job retains the
protective accept-time invalidation. Its flag is consumed once and cleared on
prompt/discard. A first background launch and multiline foreground input with
no other jobs therefore display their source once. With another live job,
native invalidation can leave a source redraw fragment while preserving
interleaved output; it does not execute the source again. Native notifications
remain unchanged.
The Zsh source receiver requires `zsh/system`'s `sysread` builtin in addition
to `zsh/datetime`. It reads opaque transport bytes from its own `/dev/tty` file
descriptor, rather than `read -k` through ZLE's key/typeahead machinery. Each
bounded read uses the remaining time from the same absolute two-second frame
deadline; partial arrivals do not restart it, and data returned after it cannot
be acknowledged. The descriptor closes in the receiver's `always` cleanup and
the prior terminal settings are restored. Only a complete payload replaces
BUFFER. Missing modules disable the advertised native input/checkpoint/private
capabilities before dispatch; no parent traps, job notifications or input replay
are changed. See [Zsh's read implementation](https://github.com/zsh-users/zsh/blob/zsh-5.9/Src/builtin.c#L6026-L6077)
and [sysread implementation](https://github.com/zsh-users/zsh/blob/zsh-5.9/Src/Modules/system.c#L68-L190).
Ordinary short input without potentially active controlled jobs retains its
existing path. Old Zsh integrations without V advertise neither native script
input nor usable native job control; data is refused before typing.

On a partial, invalid or timed-out source frame, both POSIX receivers install
the permanent SIGINT fence and mark native input quarantined **before** sending
the failure M record. A caller may interrupt immediately upon observing that
record; it must never observe failure while the shell can still escape back to
the editor. Zsh drains late bytes with `sysread` on the same owned tty descriptor,
without ZLE key/typeahead reads. EOF or an unrecoverable tty read error exits the
quarantined shell instead of resuming an editor with untrusted bytes in flight.
Successful frames keep the existing terminal restoration and acknowledgement
order and do not alter the user's interrupt handlers.

Poll/stop require an empty native
editor checkpoint, then transfer a fixed 65-byte descriptor (action, opaque
handle suffix, fresh operation nonce) to a bounded native receiver. `M` returns
that descriptor and the observed editor buffer over the integration channel.
Only the matching current operation may dispatch the one-use commit widget;
the normal Enter path discards pending descriptors. Management keeps canonical
S/E/P/Q audit events without placing private commands into the editor/history.
Lease, generation, integration and frozen job bindings are revalidated before
each write under the existing submission/cancellation mutex. Missing or
mismatched confirmation retains uncertainty and never permits automatic replay.
The source receiver reads for at most two seconds; readiness and M share the
original bounded confirmation deadline. A late M cannot release recovery or
acknowledge another operation. Source-may-be-enqueued remains monotonic.

Before accepting a Zsh job, the native parser checks both the complete envelope
and the original source independently under the captured shell options. Only
the fixed broker-built prefix/suffix are removed; source grammar is parsed by
the native executable. This prevents invalid source from closing the outer
group. With errexit/errreturn and a nonzero prior status, launch explicitly
returns TERMINAL_BACKGROUND_UNSUPPORTED before source execution, without
changing those options or disabling management of existing jobs.
The Zsh evidence alone does not establish Bash or Windows display acceptance.
Windows PSReadLine coloring remains unchanged and requires native validation.

### Bash and PowerShell display extension (2026-10-26)

Bash jobs use a short marker/native asynchronous group containing
`builtin eval -- Q`, where shlex quotes the original source as one literal
argument. The receiver independently validates the original source and the
actual group before acknowledgement. The marker installs completion handling,
restores the parent's `expand_aliases` setting in the asynchronous child and
returns before eval runs at child top level. This preserves aliases defined
and used on successive source lines, as well as the preceding exit status;
source state changes remain confined to the child. Zsh keeps its native group.
With errexit and a nonzero preceding status, Bash refuses the launch before
source execution. Discard clears an armed marker; registration requires a real
native jobspec or completion receipt.

Bash long/multiline input uses a bounded private receiver, followed by native
Readline accept-line after a non-accepting frame checkpoint. The source
receiver reads each fixed-byte field in a synchronous command-substitution
child. That child stays in the foreground process group, opens its own
temporary /dev/tty descriptor and uses only builtins, creating no children.
The parent's background job exits therefore do not deliver SIGCHLD to the
reader while older Bash applies tcsetattr(TCSADRAIN). Child exit closes the
descriptor on success, timeout or interruption; no detached reader remains.
Each read consumes its original absolute timeout budget, without input
replay, deadline extension, parent trap replacement or changed parent job control.
The final accept does not perform bind-x cached line clearing, preserving
interleaved background output. Bash 4.1's descriptor allocation is required.
The receiver sets READLINE_POINT in bytes on Bash 4.x and in characters on
Bash 5.x+, without changing the caller's locale or native multibyte editing.
The Bash 4.x byte count comes from the validated frame lengths: subtract the
original-source field from the total encoded field and divide by four for
the ASCII `\\xHH` encoding. It does not assign LC_ALL, including when the
caller has made LC_ALL read-only.
Syntax refusal refreshes prompt readiness without rebinding the executing
bind-x command; Bash 4.x keeps that command string in place during its callback.
Binding refresh waits for the next real PROMPT_COMMAND cycle.
Its 65-byte descriptor is `b`, five hexadecimal encoded-length digits, four
hexadecimal original-source-length digits, four hexadecimal row digits, four
hexadecimal column digits, 15 random hexadecimal digits and a fresh 32-digit
nonce. Lengths count ASCII `\\xHH` bytes. The optional original
source precedes the displayed foreground or background eval line; both are decoded by native printf,
never evaluated by the receiver. Rust uses shlex to encode/decode the one eval
argument. Original source remains capped at 8192 UTF-8 bytes, actual line at
32768 bytes; only Bash's private wire budget becomes 131072 bytes to carry both
bounded fields. M must match the descriptor and entire actual editor line.
Before Readline's oversized-buffer viewport clear, the native receiver scrolls
the existing screen into terminal history. It emits cursor/newline controls,
never copies command text or output. This preserves earlier background lines
in narrow terminals without filtering, replaying or dropping raw output.

During visible input, Bash bind-x callbacks can erase the editor before waiting
for their private payload, then redraw the complete prefix on return. The UI
coalesces this intermediate clearing with its real redraw using xterm 6's
synchronized-output render buffering. The parser, live buffer, raw output and
native A/M validation continue unchanged; no command text is synthesized or
replayed. Only a previously painted command prefix may be held. Restoration of
the painted tail in the current viewport releases the picture so each successive
prefix remains visible even after native scrolling. Oversized Readline ED2
redraws can dispose markers; an unconsumed command is reanchored at the viewport
without losing its background. Native scrolling at the bottom does not end a
transaction; explicit history browsing does.
The command background follows the same render transaction. Cancellation,
takeover, resize, buffer changes, ordered OSC 133 boundaries and disposal release
the hold; a 750 ms ceiling releases stalled redraws and disables further holds
for that operation. Running/released lease notifications can precede the PTY
boundary. Display eligibility follows the submitted pending command through all
remaining input frames until its ordered C boundary, rather than the live lease
phase. These pending display scopes never authorize execution. Application-
owned DEC 2026 output retains its own lifetime. These are presentation rules,
never input readiness, acknowledgement, execution or cancellation evidence.

PowerShell jobs display `job-<opaque handle> Q`, where Q is the native
single-quoted original source (apostrophes are doubled). Before
acceptance, the native PowerShell parser validates source and complete line;
a temporary global marker passes the native StringConstantExpressionAst value
as data to the existing
console worker implementation. It probes inherited StrictMode and captures
caller functions/language before entering the module. Source is not invoked in
the marker. The prompt removes only the installed function with matching
identity. Its real worker/state/Job Object restrictions remain in force.

Bash and PowerShell poll/stop reuse the one-use private descriptor protocol.
PowerShell transports its descriptor through the existing bounded Base64
console receiver and fence, keeping PSReadLine coloring and prediction intact.
For Bash and PowerShell, receiver readiness is the separate `W\0` record,
expected only during that operation's private-control handshake. Their private
receiver chord is Ctrl-X/Ctrl-R, avoiding Ctrl-O being consumed by macOS
VDISCARD with Bash 4.x's older Readline tty settings. An ordinary
buffer-only A cannot confirm it. Matching M is still required before commit;
W alone grants no execution or management authority. Zsh keeps its existing
readiness path.
S/E/P/Q remain canonical audit records; management source is not typed into the
editor or history. Each platform's real-terminal evidence is recorded separately.

Windows PowerShell sessions prepend an application-private PSReadLine 2.4.5
module directory before normal startup/profile loading. The embedded upstream
files and license are installed atomically in a content-addressed application
cache and checked byte-for-byte before reuse. An application initializer keeps
the older no-prediction default before profiles set explicit preferences.
No system module or profile is edited. PowerShell 7's module selection is kept.
Native input refuses a mismatched option-provider/editor assembly or an older
Windows PowerShell editor, rather than silently using another execution surface.

Supported Bash 4.1+/Zsh `background=true` requests freeze the approved source,
target, Agent/task, terminal session/generation, integration identity and launch
operation. The broker independently builds and checks the frozen submission;
Bash literal quoting uses `shlex`, while Zsh additionally performs the native
source/envelope checks above. Source/envelope/editor limits remain 8192/32768/65536
bytes. The native asynchronous subshell inherits cwd, environment, aliases,
functions and options; its state changes do not modify the parent shell.
Monitor mode and native editor support are mandatory. PowerShell retains its
existing platform rollout and independent native/desktop acceptance boundaries;
this Zsh revision does not change or establish those gates. No implicit Direct
fallback is permitted.

Opaque `job-*` handles are not PIDs or job slots. A fixed native command prefix
binds the handle to its job; source/output mentioning another handle grants no
control. Native jobspec resolution selects the group atomically for TERM/CONT.
Bash observes machine-readable `jobs -p`; Zsh uses native `zsh/parameter`
jobstates/jobtexts dictionaries. Human jobs/ps tables are never parsed.
Suspended jobs remain live. Management acquires a fresh prompt/lease, preserves
exact accepted-line checks and atomically revalidates frozen bindings at every
input admission. It cannot inject into a foreground program or another lease.

The frozen submitted recipe and exact observed `acceptedCommandLine` are
separate. Launch submission completion does not prove native job start:
`launchConfirmed`, `nativeActive`, the nullable exit code, observation revision,
time and shared-output sequence range describe distinct facts. A missing start
acknowledgement retains the opaque handle and uncertainty. A new owned query
or stop can reconcile that same binding only after its own exact native S
record; creating a prepared management record cannot make delayed B/F records
fresh. A confirmed inactive job is retired even when its exit status is unknown.
Integration loss/close/reconnect sets permanent `controlLost`; it cannot be
reconciled in a replacement generation. Reconciliation never relaunches source.
Background command timeout bounds launch, readiness, typing and confirmation;
it is not the background job lifetime. Observation timeout does not stop a job.
Task cancellation/shutdown attempts only owned jobs through the same gates and
records unconfirmed cleanup instead of stealing a foreground program's input.

Submission certainty is recorded at the executable input boundary, independently
of job preparation. Validation, readiness, cancellation or deadline failures
before an accept-line/dispatch write return `failed` with `execution=notStarted`.
Their prepared jobs become `rejected`, with `nativeActive=false`, no exit code
and no launch confirmation. They are excluded from active-job management and
cleanup, survive reconnect as rejected, and never require session execution
reconciliation. Native editor recovery, when needed, remains independently
enforced: notStarted does not authorize bypassing a quarantined input buffer.

Before attempting an executable transport write, the executor records that
submission may occur. A failed write can still have delivered bytes; errors
after this boundary retain `uncertain`/`execution=unknown` and prohibit replay.
The runtime must not derive this certainty from error text, elapsed time, the
existence of a prepared handle, or the later absence of a process. Existing
native parser rejection/completion evidence remains authoritative.

Submission failures include `errorDetails` with a stable `code`, `phase`,
`execution`, `terminalRecoveryRequired` and `nextAction`. Management failures
report this separately as `managementError`, preserving the original job's last
confirmed observation when no management input was submitted. Queries of a
rejected job report failure rather than successful execution. Model requests
for managed jobs contain foreground source; shell `&`/manual detachment is
rejected before execution with guidance to use `background=true` alone.

Tool preparation failures carry `execution=notStarted`, `executed=false`,
`retryable=false`, and the canonical input schema when available, so a model can
correct missing fields/enums in a fresh call without blindly replaying the
rejected request. Existing approval, recovery and permission gates still apply.

`wait_process`/`kill_process` dispatch by handle class; `proc-*` retains all
Direct semantics. `job-*` has no isolated stdin/stdout/stderr, and
`write_process_input` explicitly rejects it. Output stays in the original shared
terminal stream and may interleave. Results carry observation sequence ranges,
never fabricated isolated job logs. Wait timeout leaves the job running. Native
observations continue within one wait so natural completion is discoverable.
Before another editor transaction, the runtime reserves twice the largest
confirmed round-trip in that call, with a floor of twice the mandatory 150ms
pre-submit boundary. When the remaining deadline cannot cover that budget it
admits no more input and waits cancellably to the deadline. Returned observation
time/revision remain the actual last observation; elapsed time never invents exit
or refreshes state. Unexpected missing/mismatched A still quarantines the editor.
TERM is the supported stop signal; a suspended group receives CONT to handle it.
Stop requests and confirmed exit are distinct. Unknown exit status remains
uncertain, never synthesized as zero.

Direct `proc-*` keeps its existing consume-on-terminal contract: a terminal
result from `wait_process` or `kill_process` retires that handle. Use the returned
state/available output; do not query the retired handle again. A still-running
result retains the handle. A kill result with no exit code must not imply zero.

Only the interactive integration producer emits control frames. Native children
publish a completion scalar by atomic rename in the private integration
directory. The parent observes it, emits F(handle, exitCode), then
B(handle, state, nativeWaitCode-or-minus). Child directory/subshell hooks cannot
publish parent lifecycle/cwd events. Synchronous prompt-expansion Q is the sole
subshell exception. Thus completion cannot interleave long S records beyond
PIPE_BUF. User EXIT/TERM traps can replace the cooperative receipt; native wait
may recover status, otherwise uncertainty is retained. Private artifacts are
cleaned with the integration. Close, disconnect, integration loss and generation
replacement invalidate control authority; incomplete launches retain handles
and audit without replay. This is cooperative lifecycle, not strong isolation.

Native PowerShell 7 sessions use owned console workers assigned to Windows Job
Objects before source/state transfer. The trusted Rust process freezes the
module rollout before preparing the shell. It defaults on for supported Windows
hosts; `SHELLSPAN_NATIVE_POWERSHELL_JOBS=0` disables it for newly prepared shells,
`1` explicitly enables it, and invalid values fail closed. Changing a child
shell environment cannot enable the frozen flag. K=1 still requires native
editor checkpoints, FullLanguage and the compiled output-only PSHost.

Bounded, validated snapshots transfer supported variables, function/alias
definitions, location, version/culture/style and strict-mode context. Unsupported
state rejects before source execution. The private worker pipe verifies the
actual child PID; workers receive no original integration control pipe and
cannot prompt through Host/RawUI or consume the parent's stdin. Ordinary and
native stdout/stderr use the same ConPTY console; tool results never replay
them into the terminal. Source status is captured before formatting. Explicit
host exit, native nonzero and unknown status remain distinct; initialization
failure cannot claim execution and unknown exits are never filled with zero.

Stop and cleanup target the owned Job Object, including ordinary descendants;
control remains bound to the original opaque job/Agent/task/target/generation.
This is cooperative lifecycle, not general same-account isolation. The former
ThreadJob/Job2 design is historical and is not the current implementation.
Historical real-machine versions, source/binary bindings and matrix results
are available in Git history. Current production admission and platform gates
follow [native input](native-input.md) and the
[acceptance checklist](../../../docs/design/agent-terminal-input-acceptance-checklist.md).

## Direct execution boundary

Direct execution remains the reliable structured path for local processes and
SSH exec. Its stdout, stderr, exit code, background process handle, stdin, wait,
kill, timeout, cancellation, target binding, and recovery semantics do not
depend on TSP/1 feature flags. A terminal generation MUST NOT be added to direct
process handles, and disabling terminal migration flags MUST NOT change direct
execution behavior.

The selected execution surface is binding. `boundTerminal` MUST NOT silently
route any command to Direct, including commands with sensitive effects. In
visible-terminal unification stage two, complete scripts use the current
shell's advertised native editor capability. Unsupported editors and incomplete
heredocs MUST fail before terminal input; other syntax refusals MUST execute no
source statement and leave no executable residue. Native background requests
follow the shell-job contract above.
An explicit `lifecycleTrust = directRequired` MUST reject `boundTerminal`;
the user must explicitly switch the session to `direct`. Shell lifecycle is
cooperative and cannot supply process-isolated security guarantees.

In an explicitly selected Direct session, the model facade MAY request
`run_terminal_command.background = true` and receive its opaque `proc-*` handle. Model-facing
`write_process_input`, `wait_process`, and `kill_process` calls MUST bind that
handle to the same frozen Session, task, request, and owner target. Background
service workflows MUST terminate the handle explicitly after verification.

Shell execution is not a network sandbox and MUST NOT claim an enforced
destination scope. Known network-capable commands and general-purpose runtimes
are conservatively classified as `externalSideEffect` and
subject to the current permission mode. Permission controls confirmation; it
does not create network isolation or an exact destination scope.
`plan` is read-only planning mode: it permits read-only workspace/host inspection and planning, and MUST block shell execution, file mutations, MCP calls, and subagent delegation. `requestApproval` is retained for legacy event replay (requiring confirmation for every native tool call when replayed), while UI selection and persisted defaults migrate `requestApproval` to `scopedAutopilot`. `scopedAutopilot` MAY automatically execute only ordinary `readOnly` effects;
`sensitiveRead`, `stateChange`, `destructive`, and `externalSideEffect` effects
MUST require confirmation. `operator` is full access: native calls, including
remote commands, visible terminal input, and configured MCP tools, MUST NOT
require per-call approval. Shell commands run without a workspace filesystem
or network sandbox, with the connected account's operating-system permissions.
The frozen connection identity, tool argument validation, capability binding,
cancellation, and audit remain enforced. Structured file and HTTP tools retain
their explicit path and destination contracts; shell commands may access paths
outside the workspace and arbitrary network destinations.
When a new remote `operator` Session starts from an interactive terminal backed
by a frozen credential profile, the client SHOULD resolve and freeze that
shell's current directory as `rootPath` so generated files use the bounded
native file tools instead of terminal heredocs. A profileless remote Session or
one whose directory probe is unavailable MUST remain unrooted and may execute
shell commands without approval in `operator` mode. Local full-access Sessions
also MUST NOT require a successful directory probe to start. Full access preserves
the selected execution surface; commands requiring trusted lifecycle evidence
still use Direct execution. Selecting full access requires explicit confirmation.
The confirmed permission preference and execution surface are saved locally and
reused for new terminal sessions, including after application restart. Each terminal
captures both preferences when it is created. Changing either control updates that
terminal and the saved defaults; other existing terminals retain both settings,
including terminals that have not started an Agent Session yet. Existing Agent
Sessions retain their own permission settings. Target bindings remain
connection-scoped, and the remembered preference does not bypass operating-system
permissions or permit execution on disconnected targets.
Loopback HTTP verification uses the structured `probe_http` tool, which fixes
the destination to the frozen local or SSH target's `127.0.0.1`, follows no
redirects, exposes no arbitrary request headers, and enforces method, request
body, one total deadline, and response-size bounds. Remote probes use an
authenticated SSH direct-TCP channel connected to an internal preconnected
socket pair; no discoverable local forwarding listener carries target data.
The private SSH bridge uses nonblocking bidirectional I/O with bounded buffers,
preserves half-close, and observes cancellation and the same total deadline.
Finishing a framed or body-limited HTTP response stops and joins the private
transport without waiting for the service to close its connection. A probe
timeout leaves HTTP verification inconclusive; it MUST NOT be interpreted as
proof that a preceding service operation failed or replay that operation.
They do not broaden shell network scope. Known external effects, including
inline general-purpose interpreter execution, MUST NOT use `terminal_execute`.

## Privacy, logging, and audit

- Raw output, screen content, command output, credentials, integration secrets,
  and nonces MUST NOT enter ordinary logs or rollout counters.
- User-visible command text follows existing redaction and approval rules.
- Exact ephemeral terminal input or wait-match text MAY be exposed to the
  current approval UI only through an identity-bound in-memory lookup. It MUST
  NOT be serialized into the Agent event log. The UI MUST fail closed while
  this preview is missing or unavailable and MUST render control characters
  unambiguously. A restart MUST cancel any such
  requested or authorized-but-undispatched call instead of reconstructing or
  replaying it from redacted metadata.
- Audit records may contain opaque identities, state transitions, stable reason
  codes, counts, byte sizes, truncation, and latency buckets.
- Integration readiness, degradation, lifecycle matching, uncertainty,
  timeout, takeover, truncation, backpressure, and transport latency counters
  MUST be privacy-safe and MUST NOT contain raw terminal text.

## Phase 6 native desktop rollout profile

On Windows and macOS hosts, absent trusted configuration enables `terminal_broker`,
`terminal_shell_integration`, `terminal_execute`, and
`terminal_interactive_tools` for local ConPTY/PTY generations, plus
`terminal_remote_bound_terminal` for remote visible commands. Remote interactive
publication additionally requires the independently absent-off
`terminal_remote_interactive_tools` flag. Linux keeps the new-path flags
absent-off.

The authoritative remote environment variable is
`SHELLSPAN_TERMINAL_REMOTE_BOUND_TERMINAL`; the read-only Broker snapshot
serializes its decision as `remoteBoundTerminalRollout`. The decision is
process-lifetime state and MUST NOT be persisted or exposed through a mutation
IPC. Disabling it stops new remote visible-command routing, makes active
incomplete commands uncertain, revokes Agent leases and turn guards, and keeps
the user's SSH transport open. A later new connection or reconnect uses the
ordinary shell startup path. Rollback MUST NOT restore a dedicated Agent PTY.

`exec_command.channel` accepts only `direct`. Visible commands use
`terminal_execute`; the former `pty` wrapper contract, marker parser, and
fallback route are removed. If cooperative terminal execution is not ready,
the visible-command capability MUST be unavailable and MUST NOT reroute or
replay the operation through another execution mechanism.

The read-only Broker snapshot exposes process-lifetime counters for integration
ready transitions, accepted lifecycle events, uncertain settlements, timeouts,
takeovers, capture
truncations, backpressure entries, and Broker-ingress latency sample count,
total microseconds, and maximum microseconds. Latency MUST be sampled at the
first accepted frame of a generation and every 64 accepted frames thereafter,
so observation does not add per-frame atomic contention. Counter fields are unsigned,
saturating, reset on restart, and contain numbers only. They MUST NOT retain
raw samples, timestamps, identifiers, commands, paths, input, output, screen
content, credentials, or nonces, and MUST NOT enter Agent Session persistence.

## Failure handling

| Failure | Required behavior |
| --- | --- |
| Output gap or conflicting duplicate | Pause derived consumers, request bounded replay, and fail the generation if the gap cannot be repaired. |
| Display subscriber failure | Keep transport ownership explicit; close or surface degraded state rather than silently discarding an unbounded stream. |
| Capture or screen lag | Mark that subscriber truncated/stale; never change display bytes. |
| Integration identity, generation, framing, or ordering failure | Invalidate integration and block new visible commands. |
| Unsupported shell | Keep the terminal user-operable and expose `degraded` or `unavailable`; offer Direct explicitly. |
| Lease mismatch or stale generation | Reject without writing any bytes. |
| Disconnect during an operation | Mark uncertain unless an accepted completion was already committed; never replay. |

## Phase 3 local integration candidate profile

Local integration bootstrap files and control endpoints live in unique
`shellspan-terminal-integration-*` directories under `~/.shellspan/tmp/`
(`~/.shellspan-dev/tmp/` for development builds), rather than the system
temporary directory. The backend retains each directory for its shell generation
and removes it on normal teardown or startup rollback. Abnormal process exit
can leave a directory behind. If the application temporary directory cannot be
created, integration setup fails through the existing degraded-terminal path.
Remote integration continues to use its private directory under `/tmp`.

The local candidate binds every control reader to a backend-only
`integrationId`; the identifier is never sent through the PTY. Bash and zsh
write NUL-framed lifecycle records to a mode-`0600` FIFO inside a private
session-lifetime mode-`0700` temporary directory. Each hook opens a short-lived
FIFO writer only while emitting one event, so foreground commands inherit no
control file descriptor. The broker keeps the reader open, validates UTF-8,
field counts, size bounds, event order, generation, integration identity, exact
registered command line, and active command identity. Terminal output is not a
control input and is never parsed to advance lifecycle.

The FIFO is a cooperative control endpoint, not a credential or security
boundary against the same UID. Its path is necessarily held in interactive-shell
state, and mode `0700`/`0600` cannot distinguish that shell from another process
running as the same user. A regression demonstrates that a same-UID process
which has actively discovered the path can reopen it; this is the documented
out-of-scope tampering case above, not a production-readiness failure. The
in-scope gates instead prove that normal child processes inherit no endpoint and
that raw PTY bytes alone cannot reach the reader or advance lifecycle.

- zsh uses `preexec`, `precmd`, `chpwd`, and ZLE `line-init` hooks.
- bash uses a DEBUG pre-exec hook, `PROMPT_COMMAND`, a Readline accepted-line
  capture where available, and the shell history API fallback required by the
  native macOS bash 3.2 lane. Prompt readiness never examines `PS1` text.
- Windows PowerShell 5.1 and PowerShell 7 use a session-scoped module,
  `PSReadLine` accepted-line handler, prompt wrapper, and a byte-mode named
  pipe created by the PowerShell process. The pipe handle is not inherited by
  external commands. PowerShell 5.1 captures the first Enter through a
  temporary key handler, then restores the original binding and installs the
  accepted-line handler after history import; its older PSReadLine otherwise
  reports saved history as fresh commands. Missing PSReadLine degrades
  explicitly. The module object
  needed by the hooks remains reachable from the interactive PowerShell session;
  deliberate in-shell invocation is the same documented cooperative-producer
  limitation, never a security guarantee. `$?` identifies success of the last
  pipeline, while `$LASTEXITCODE` can remain stale after a later failing cmdlet;
  the candidate maps success to `0` and failure to a nonzero integer
  `$LASTEXITCODE` or `1` (never stale zero), but complete native-vs-cmdlet exit
  semantics remain unverified until the
  native Windows PowerShell 5.1 and PowerShell 7 ConPTY lanes run. Those lanes
  are **MISSING**, not `PASS`, and no stronger Windows claim is made.

The additive `terminal_execute` implementation registers the command before writing the exact logical line
and shell Enter sequence through the common lease-authorized input path. Its
version-1 result contains terminal/generation/operation/command identity,
exact command line, cooperative exit status and cwd, command-scoped combined
capture fences, explicit truncation, and `noAutoReplay: true`. An accepted cooperative end
after cancel, timeout, or takeover settles the corresponding terminal state;
loss of the integration or transport before that end settles `uncertain`. All
POSIX bash/zsh integrations may become ready only when their production flags,
generation identity, capabilities, and prompt lifecycle gates all pass.
Unsupported shells degrade explicitly. PowerShell code follows the same
cooperative contract, but native readiness evidence remains missing under the
recorded Windows waiver.

## Remote bound-terminal integration profile

The current remote profile supersedes the original Phase 4 dedicated-Agent-PTY
design. A remote `boundTerminal` target is the user's current SSH PTY identified
by the frozen Agent target `sessionId`. `terminal_execute` writes to that same
transport and generation, so user and Agent observe one cwd, environment,
alias/function set, history configuration, prompt, input stream, and output
stream. Repeated questions or commands MUST NOT create another terminal tab.

When the remote rollout is enabled, ordinary SSH connection startup attempts to
prepare the bash/zsh integration source, private mode-`0700` temporary root,
mode-`0600` control endpoint, and isolated control channel before starting the
user shell. Startup MUST preserve the supported shell's normal profile/rc/login
semantics, TERM, geometry, locale, interactive flags, prompt, and history, and
MUST NOT source user startup files twice. The integration bootstrap is not
typed into the PTY. Control bytes remain separate from the authoritative
`ssh-data:<transportSessionId>` raw-output stream.

The SSH loop checks both channels for bytes or EOF already buffered by libssh2
before waiting on the transport socket. Reading or writing one channel can
consume socket packets for the other; a buffered editor receipt must be handled
without waiting for another packet or the keepalive deadline. This does not
extend native frame deadlines, relax receipt matching, or permit input replay.

Unsupported shells, unavailable SFTP, unreadable shell metadata, temporary-file
failure, or control-channel failure MUST clean up partial integration resources
and continue by starting an ordinary usable SSH shell. The generation reports
visible commands `unavailable`; it does not fail the SSH connection, open a
replacement terminal, or silently route the requested visible command to
Direct. Direct remains available only when explicitly selected or forced by the
existing sensitive/effect/lifecycle-trust policy.

The production paths that created, published, mapped, or decorated a dedicated
Agent SSH PTY, including its frontend creation event and persisted UI fields,
are removed. Reconnect replaces only the user's transport, advances the terminal
generation, and reinitializes integration when the rollout is enabled; a
connection created while it is disabled follows the ordinary shell path. Old
raw frames, control events, leases, input, and completion are rejected, active
incomplete commands settle `uncertain`, and every result remains
`noAutoReplay: true`.

## Review disposition

Phase 0 review checked this RFC against every cross-phase invariant in the
roadmap. The machine-readable fixtures cover generation rollover, ordered raw
bytes, integration readiness and lifecycle, command completion, screen state,
lease ownership, takeover, and uncertainty. The 2026-09-15 amendment above is
the explicit decision required after Phase 3 adversarial review showed that the
earlier arbitrary-same-UID interpretation was neither implementable for a real
interactive shell nor an accurate product promise. Under the amended
cooperative model, POSIX Phase 3 may pass when its production and adversarial
gates do; Windows remains a native-evidence debt rather than a claimed pass.

## Native input refactor P0 laboratory (2026-10-31)

The historical native feasibility report in Git history records real
Bash/Readline PTY, loopback SSH and browser experiments. Current boundaries are
listed in the [acceptance checklist](../../../docs/design/agent-terminal-input-acceptance-checklist.md).
`node scripts/native-input/verify.mjs prototype --upstream` runs native PTYs and browsers;
`python3 scripts/native-input/prototype/ssh.py` runs the isolated SSH lane. Add `--ssh`
to the first command to run both and retain any earlier nonzero status.

The experimental messages and builtins allocate no online TSP version or
capability, change no approval/lease/target rule and enable no production route.
**Initial unpatched control NOT PASS:** asynchronous output can be overwritten;
intact raw bytes alone do not satisfy visual preservation. Unpatched GNU
Readline 8.3 also has the input-stall defect fixed by `readline83-001`.
Only exact tested builds provide evidence; the existing protocol remains binding.

## P1 command state and observation (2026-10-31)

`get_terminal_broker_snapshot` additionally returns `session.inputObservation`.
It derives `commandInputPending`, `nativeRecoveryRequired`, `nativeClearPending`
and an optional safe `activeCommand` from the existing broker record.
`commandObservationUnavailable` is true if that active object's data cannot be
read. Command fields now include canonical `phase`, `mayHaveSubmitted`,
`fullInputConfirmed`, `submissionIntentDurable`, actual `draftCleared`, public
identity/version fields, legacy projections, safe-action hints and redacted
`displaySource` (absent for private Job control). No submission envelope, private
buffer, digest, credential or control endpoint is added to the snapshot.

Evidence is `unknown` until matched command-start evidence exists, then
`startObserved`, or `endObserved` when that same object's exit code is recorded.
End evidence is neither success nor a job-exit guarantee; lifecycle and job
results remain authoritative. A legacy Submitted, local cancellation, false
source flag, absent/retired command or missing older-backend observation does
not prove non-execution or an empty editor. Gate facts remain visible after
command retirement. Missing/unavailable observations must remain unknown.

This is a read-only projection, not authorization. The existing
`terminal-integration-state` event may attach the same optional
`inputObservation` after actual control events, so confirmed typing/start/end
can update the status without per-frame IPC pulls. The event also includes the
optional `currentDirectory` last reported by this shell generation. It changes
with the integration revision and may be absent before a directory is known.
`snapshotSequence` covers the
complete public session projection, advancing only on changes. `legacyRevision`
and `integrationStateRevision` do not cover every command/gate fact and MUST NOT
merge the whole observation. Agent/task/operation and terminal ID/generation
must match the current view before consuming it.
Existing generation, lease, turn guard,
approval, frontend readiness and admission checks remain required; consumers MUST
NOT use the observation to acknowledge readiness, clear recovery or enable input.
The separate terminal-command-lifecycle event carries a generation-bound,
monotonic display command ID with start, completion, working folder and exit
metadata. It contains no command line. ShellSpan pairs this event with OSC 133
display markers bearing the same command ID. The OSC markers only locate cells
for the terminal overlay and do not convey execution or input authority.
The existing command registration and typed IPC adapter are reused. The separate
`get_terminal_submission_recovery` command reads the durable SQLite intent fence
through spawn_blocking. State authority, Revoking ownership, complete proofs,
FULL intent transactions, post-persistence validation and the native private
protocol are now defined in [NIP](native-input.md) and its
[schema](native-input.schema.json). NIP does not change TSP/1 or event-v5.
The existing executor uses the same Broker lifecycle and submission gate; it no
longer owns a second submitted flag. P2 production transport/display wiring is
implemented; full acceptance remains pending. See the
[acceptance checklist](../../../docs/design/agent-terminal-input-acceptance-checklist.md).

### P0 continuation: causal and dependency laboratory evidence

The historical P0 report in Git history distinguishes native no-module
baseline loss from bridge-specific loss. The following describes those historical experiments.
The public Readline append-only redisplay candidate and a user-authorized
isolated generic cursor-reflow dependency experiment pass the measured native
and browser gates without source projection, blank-screen scrolling or a short
preview. Generic library code reads no command/operation/lease metadata.
Production xterm, shell integration, permissions, input observation and TSP
versions are unchanged. Laboratory success does not grant production dependency
adoption or retire the formal P0/production migration gate.

The cursor-only/async isolated controls are incomplete candidates. Tab-expanded
cells survive, but stock selection serialization
loses copied spaces. Ordinary Readline keeps default false; always-on opt-in is
unsuitable for its own resize redraw. Scoped switching has serial success but
fails for handoff resize, late open and lost close. Native edits execute correctly
and default-off states match stock; neither excuses these failures. Display
receipts grant no execution authority; production ordering/recovery is not
implemented. The research browser gate stays nonzero. No production protocol
or permission changes follow.

A further isolated profile uses documented OSC 1337 SetUserVar transport and a
lab-only display-variable binding to the public reflow option. Native provider
on/off bytes share PTY order with actual draft/accept/clear bytes. This is not an
allocated standard reflow mode or a production TSP capability. Any stdout copy
can at most alter untrusted display state; native commit/lifecycle authority is
unchanged. Public-parser fragmentation, queued resize, control EOF, TUI and real
process exits are checked separately. SIGKILL requires actual terminal EOF
cleanup. Production negotiation/recovery remains unimplemented; tab-copy failures
are retained. See the P0 report and `node scripts/native-input/verify.mjs display --inband-only`.

An actual dense-resize commit probe also exposed post-accept hidden-plan echo.
The isolated native prototype protects the accepted return line with a temporary
non-output redisplay provider until the fixed parent-level `p0_begin` builtin,
after Readline returns. No execution takes place in the redisplay hook. Display
off remains in PTY order before actual command output, and no frontend event
authorizes restoration or submission. Scoped handoff gates pass; the additional
copy repair and formal adoption status are recorded in the P0 report.

The isolated generic copy repair now passes the measured applicable copy/search
profile. It reads native cells and soft-wrap attributes only, with no command or
lease metadata and no business-layer public API override. Its scope is global:
qualifying default-configuration history also gets corrected serialization.
Representative ordinary default-false state/copy compatibility does not prove
all legacy copy behavior is unchanged. Ordinary native hard-line source equality
is only a stronger diagnostic; full visible owned copy/source binding remains a
gate. Formal adoption was explicitly approved by the user on 2026-10-31,
including global default-configuration copy effects. No input authority changes follow.

### Formal P0 disposition (2026-10-31)

The exact @xterm/xterm 6.0.0 dependency now uses the maintained pnpm patch
`patches/@xterm__xterm@6.0.0.patch`, hash
`5aabb3510e24bc66ce0f30f510dbdcc534fce6de974287bab34d7d78d85df622`.
It contains approved generic source fixes and officially rebuilt UMD/ESM outputs,
with a pinned reproducible toolchain and retained MIT notice. Its copy rule is
global, including qualifying default-mode history. This is not a business-layer
source projection or public selection/search/buffer override.

P0 passes only for the frozen complete macOS arm64 / GNU Bash 5.3 / static
Readline 8.3.6 configuration and formal package. Earlier 4.1/4.4 baseline/commit
evidence does not establish their new display-extension support. Windows,
Linux/SSH new display support, other architectures and plugins remain unaccepted.

`attachNativeInputDisplay` provides explicit attachment only. P2 installs it in
the registry only for a negotiated native generation, with production local/SSH
queues and durable coordinator fencing. Raw and native do not install legacy
projection/typing/redraw. P4 removes these implementations for legacy labels too;
the label remains wire-compatible, while new Agent source is explicitly rejected
before acquiring a lease or writing input. Existing ordinary/TUI input and
identity-bound private management of existing jobs remain available. No existing
generation is hot-switched, cleared or replayed. ZLE/PSReadLine production editor
profiles remain empty. GNU Bash's independent source-matching catalogue and
exact shell/module SHA admission remain unchanged.
Current code/static boundaries and deferred acceptance are recorded in the
[NIP contract](native-input.md) and [acceptance checklist](../../../docs/design/agent-terminal-input-acceptance-checklist.md).
P1 freezes online identifiers/capabilities in NIP. Current production recovery,
packaging and acceptance limits are recorded in the P2 audit.
Display bytes still grant no lifecycle, readiness, input or execution authority.
See [native display integration](../../native-input-display.md) and the P0 report.

The formal gate regenerates real captures by default and accepts explicit replay
manifests. The controller's nearby fixture contains actual native display bytes,
not fabricated control receipts, and runs after a clean dependency installation
without old ignored capture directories. Limited P0 completion permits continuing
P1; it is not completion of the refactor. Full frontend tests retain three
unrelated AI assertion failures reproduced with the unpatched-package baseline.

## Windows AppContainer for Direct Agent commands

On Windows, the shared Agent sandbox preference selects AppContainer for new local terminal Agent sessions. The client selects Direct execution, and the runtime creates a separate workspace and persists `windowsSandboxRequired: true` with that session. The runtime rejects a sandbox-required request when the preference is off, including a client request created just before the preference changed. Ordinary local sessions retain their existing execution surface. A sandbox session keeps its managed workspace and cannot switch to the visible terminal.

This mode exposes foreground `run_terminal_command`, `ask_user_question`, `read_tool_result`, and bounded workspace file tools (`read_file`, `list_directory`, `search_text`, `write_file`, `edit_file`, `apply_patch`, `trash_file`) confined to the verified managed `local_root`. Commands start Windows PowerShell without a caller profile, with closed stdin, bounded captured streams, read-only standard toolchain directories on `PATH`, and no AppContainer network capabilities. AppContainer ACLs permit writes to the managed workspace, its sibling temporary directory (`<hash>.tmp`) and platform-provided container storage. System and explicitly AppContainer-accessible resources follow Windows ACLs. The runner holds the managed directory identity during execution and binds its policy version, directory identity and the approved call to the capability. It checks the preference again before releasing the suspended process.

The runtime commits dispatch before resuming the process. `sandbox: "windowsAppContainer"` identifies the executor and `started` records whether Windows admitted the process. A real nonzero exit is kept separately from pre-start refusal. The command and its descendants enter a kill-on-close Windows Job Object with active-process (64) and job-memory (2 GiB) limits at process creation. Cancellation and timeout wait for the job to empty. If a crash leaves a dispatch without a settlement, recovery preserves it as in flight and requires explicit resolution. On startup, orphaned managed workspaces without a corresponding session record are reclaimed along with their AppContainer profiles.

## macOS nono for Direct and Visible PTY Agent commands

On macOS, when the bundled `nono` launcher is present and passes integrity verification (`agent_runtime_local_sandbox_status`), the shared Agent sandbox preference selects `macNono` for new local terminal Agent sessions. The runtime creates an isolated per-session managed workspace under `<shellspan_data_dir>/sandboxes/<hash>/workspace` (e.g. `~/.shellspan/sandboxes/<hash>/workspace`) and persists `localSandboxRequired: "macNono"` with that session. The runtime rejects a sandbox-required request when the preference is off, when the launcher is missing or tampered with, or when the workspace identity changes. Ordinary local sessions retain their existing execution surface.

On Apple Silicon macOS with verified ZLE/NIP resources, `agent_runtime_local_sandbox_status` advertises `supportsVisiblePty: true` and `SandboxPolicy::for_mac_nono` enables `supportsVisiblePty: true`. Selecting `boundTerminal` ("Visible command") never routes commands to an ordinary unsandboxed local shell; instead, the client opens a dedicated managed sandbox PTY (`open_local_sandbox_terminal`) spawned through the bundled `nono` launcher with `--gate-socket`, `--allow-tty`, connect-only `--unix-socket` for the single-use NIP control channel (unlinked immediately after accept), an isolated `HOME`/`ZDOTDIR` that skips host dotfiles, a session-scoped `UF_IMMUTABLE` directory lease, and an optional session-scoped filtering proxy. Before every preparation and input submission, the runtime verifies that the target transport carries a matching `LocalSandboxPtyBinding` (`agentSessionId`, `kind: "macNono"`, `workspaceRoot`) and that its `policyDigest` matches the live `SandboxPolicy::digest()`, failing closed with `LOCAL_SANDBOX_TERMINAL_REQUIRED` or `LOCAL_SANDBOX_POLICY_DRIFT` otherwise. Switching a `macNono` session back to `direct` or deleting the session closes its managed sandbox PTY so the directory lease is cleanly released.

This mode exposes foreground `run_terminal_command`, `ask_user_question`, `read_tool_result`, and bounded workspace file tools (`read_file`, `list_directory`, `search_text`, `write_file`, `edit_file`, `apply_patch`, `trash_file`) confined to the verified managed `local_root`. Commands run through the bundled `nono` launcher with writes restricted to the session workspace and a per-command private temporary directory, read-only access to standard non-world-writable toolchain roots (`/opt/homebrew`, `/usr/local`, `/Library/Developer/CommandLineTools`) on `PATH` after `/usr/bin:/bin`, and with network sockets blocked. Before dispatch, the runtime locks the managed anchor directory with BSD `UF_IMMUTABLE`, persists the process group and host boot time in `managed-directory-guard.json`, and releases the launcher gate only after durable dispatch registration. `sandbox: "macNono"` identifies the executor and `started` records trusted launcher receipt evidence (`true`, `false`, or `null` when unconfirmed). On startup, ShellSpan scans managed anchors and unlocks any stale guards whose process group has exited or whose recorded boot time differs. Deleting an archived session moves its managed anchor to the system Trash once unlocked.

## Managed local sandbox project import and syncback

When a new local sandbox session (`macNono` or `windowsAppContainer`) is created from a local terminal whose working directory is a real project directory (excluding filesystem roots, the user home root, and ShellSpan's application data directory), the host copies regular non-ignored files (respecting `.gitignore` and skipping `.git`, sensitive credential files such as `.env` / `*.pem` / `*.key`, `node_modules`, `target`, `dist`, `build`, `.next`, `.nuxt`, `__pycache__`, `.venv`, `venv`, `.DS_Store`, `Thumbs.db`, and symbolic links, subject to bounded file count and size limits; using APFS copy-on-write `clonefile` on macOS when supported) into the managed workspace, initializes a sanitized hook-free Git baseline snapshot when safe, and records a SHA-256 baseline outside the sandbox-writable directory (`<anchor>/data/source-baseline.json` on macOS, `<hash>.baseline.json` on Windows).

`agent_runtime_sandbox_diff` compares the managed workspace against the baseline and live source directory to classify `added`, `modified`, and `deleted` entries and mark external source modifications as conflicts. `agent_runtime_sandbox_apply` refuses to apply while the session has active work (`SANDBOX_SYNC_BUSY`), atomically writes approved changes back to the source directory using no-follow file opens and Unix mode preservation, sends deleted files to the system Trash, skips conflicted files unless explicitly overridden by the user, and refreshes the baseline.

## Unified SandboxPolicy contract, filtered proxy, and violation diagnostics

All local and remote sandbox backends normalize into a versioned `SandboxPolicy` contract (`version: 1`) carrying `backend` (`macNono`, `windowsAppContainer`, `sshClientReadOnly`, `sshGuardedOps`, `sshBubblewrapLightweight`, `sshBubblewrap`, or future `openSandboxPty`), `filesystemMode` (`readOnly` or `workspaceWrite`), `workspaceRoot`, `network` (`blocked` or `filteredProxy`), `supportsVisiblePty`, and `supportsShellCommands`, together with a canonical SHA-256 `digest()` used to bind approvals and detect policy drift before dispatch.

On macOS (`macNono`), outbound network access defaults to `blocked` (`ai.agentSandboxNetworkMode`, fail-closed on missing or invalid values). When the user selects `devRegistries` or `customAllowlist`, the host spawns an ephemeral `127.0.0.1:<port>` HTTP/CONNECT filtering proxy per command invocation protected by a per-call random Basic credential, passes `--proxy-port <port>` to the bundled `nono` launcher (`proxy_only(port)` + `block_dns()` so Seatbelt denies all other sockets and `/var/run/mDNSResponder`), injects `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`, strips `Proxy-Authorization` before forwarding, permits only ports `80`/`443` and allowlisted hostnames, and rejects any resolved loopback, RFC1918 private, link-local, cloud metadata (`169.254.169.254`), CGNAT, or IPv6 ULA/mapped destination to prevent SSRF and DNS rebinding.

When a sandboxed command fails due to sandbox enforcement or has proxy-blocked host attempts, the tool result attaches a structured `sandboxViolation` object (`{ category: "networkBlocked" | "filesystemDenied" | "resourceLimit", blockedDomains?: string[], remoteProfileId?: string, strictL3?: boolean, hint: string }`) for deterministic UI diagnostics and model guidance without retrying blocked operations. When output redaction masks known secrets or inline credentials, the result additionally records `redactedCount`.

## Remote SSH security & sandbox tiers

SSH connection policies support progressive protection under the shared Agent sandbox gate:

- **Read-only Diagnostics (`clientReadOnly`)**: requires no server-side installation and accepts any safe normalized absolute remote directory. Confines file operations to SFTP reads and permits only deterministically validated read-only diagnostic commands (`remote_readonly_cmd`) with zero-prompt auto-approval inside `ScopedAutopilot`, while blocking arbitrary writes and shell mutation.
- **Guarded Operations (`guardedOps`)**: requires no server-side installation and operates directly on real remote paths. Auto-approves read-only diagnostics, enforces pre-write Diff approval and file checkpoint snapshots with one-click rollback, and requires human confirmation for mutating commands.
- **Lightweight Sandbox Isolation (`workspaceWrite` with `strictL3: false`)**: runs unprivileged `bwrap` (`--ro-bind / / --bind <workspace> <workspace> --unshare-pid --unshare-net --die-with-parent`) with sensitive credential path masking, arbitrary non-root project directories, and optional Unix-socket-bridged domain allowlist proxy (`network: { mode: "blocked" | "allowlist", includeDevRegistries, customDomains }`). Blocked domains can be temporarily allowed per session or appended to the connection allowlist (`append_profile_sandbox_domain`).
- **Strict L3 Lock (`readOnly` / `workspaceWrite` with `strictL3: true` or omitted legacy field)**: invokes the authenticated `shellspan-bwrap-v1` SSH subsystem inside Bubblewrap under `/srv/shellspan-workspaces/<name>` with isolated mounts, bounded tmpfs (`/tmp`, `/run`), process/network namespace isolation, seccomp filtering, resource limits (`RLIMIT_CORE`, `RLIMIT_FSIZE`, `RLIMIT_NOFILE`), and fail-closed rejection of dynamic escalation.
- **Preflight diagnostic reason codes**: For `probe` requests only (keeping `command` and `sftp` strictly fail-closed with `{"type":"rejected"}`), `shellspan-bwrap-v1` advertises `"diagnostics": true` in its `inspect` reply and both `shellspan-bwrap-v1` and lightweight Bubblewrap preflight may attach a closed `reason` / `failureReason` code (`rootAccountUnsupported`, `invalidWorkspacePath`, `untrustedDeployDirs`, `workspaceNotDedicatedMount`, `workspaceMountOptionsInvalid`, `outsideWitnessMissing`, `rootfsIncomplete`, `seccompUnavailable`, `userNamespaceUnavailable`, `executorOutdated`, or `sandboxLaunchFailed`) without exposing raw host `stderr`. When an older v1 executor omits `"diagnostics": true` and fails `sandboxStart` without a structured `reason`, preflight reports `executorOutdated` so the UI prompts updating the executor first. `ProfileSandbox` also exposes the saved SSH `username` so the configuration UI can prevent enabling Strict L3 on `root` connections and suggest writable lightweight home paths. Staged deployment script responses (`SandboxStagedDeployScript`) switch directly to `su - root -c 'sh <path>'` when `sudo` is unavailable and provide an optional `fallbackCommand` when `sudo` is selected for accounts outside `sudoers`.
