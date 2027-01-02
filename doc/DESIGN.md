# Design notes

This repository is the source of the **SDK-backed** Pi/DSH Spine plugin. Daily
Pi should `pi install` `packages/plugin` from here. EvoClaw vendor copies must
be cut from a git commit of this repo, not a second tree. The separate native
Pi implementation is outside this package. Pi loads the compiled `dist` entry;
TypeScript source changes require the SDK, host, then plugin builds described
[below](#pi-extension). WASM rebuilding is required only for Rust/core changes.

This repository is the portable Spine product boundary for Node agent hosts.
It packages one Rust semantic kernel behind a narrow WASM ABI, a TypeScript SDK,
one shared transaction controller, and explicit Pi and DeepSeek Harness plugin
entrypoints.

The canonical semantics remain in CacheTree's `doc/FormularDef.md`. The sole
current `spine-core` implementation remains in SpineCodex and is identified by
`core-source.json`; this repository never carries a copied reducer.

## Protocol pairing

The portable interface is `spine-sdk/v3`; its current context recipe is
`spine.context.plan.v2`. Recipes contain current ordered cells, while complete
historical memory stays in the semantic tree and typed archive. The recipe no
longer duplicates all historical memory alongside its visible cells.

Upgrade the TS SDK and packaged WASM together, rebuild dependent hosts, and
restart existing processes. Mismatched v1/v2 envelopes are rejected. Existing
Codex/Pi typed session records replay into v2 plans without rewriting the log;
saved v1 recipe snapshots are not accepted as v2. See the
[ABI contract](ABI.md#current-plans-and-durable-history).

## Packages

- `crates/spine-wasm`: stateful, coarse Rust/WASM transaction binding.
- `packages/sdk`: `@spinejit/spine-sdk`, versioned DTOs and the ESM runtime.
  Its `./host` entry is the layer every host plugin shares: the transaction
  controller, the host adapter contract, Spawn coordination, tool input
  decoding and the model-visible text of Spine items. `spine.toml` in this
  package is the SpineConfig every host passes as `configToml`.
- `packages/host`: `@spinejit/spine-host`, the minimal Pi Plugin Host contract
  for ownership, dependency order, namespaces, lifecycle, immutable event
  observation, private storage, and session requests.
- `packages/plugin`: `@spinejit/pi-spinejit`, the Pi plugin (`./pi` entrypoint).
- `packages/dsh`: `@spinejit/dsh-spinejit`, the DeepSeek Harness plugin, being
  rewritten against current DSH. The previous adapter is archived in
  `archive/dsh_adapter_v0_20261027/`.
- `archive/spinetree_plugin_20261027/`: the former `@spinetree/plugin`
  SpineTree coordination plugin, archived on 2026-10-27 together with its
  release gate. It depended on the old blocking Spawn and is no longer built.
- `fixtures/conformance`: host-neutral semantic traces.
- `tests`: native/WASM, recovery, and cross-host equivalence gates.

Pi and DeepSeek Harness history identifiers are transport metadata. They never
become Spine scope parents. Host adapters map typed evidence, persistence,
context publication, lifecycle, and child execution; they do not reduce Spine
state.

## Pi Plugin Host contract

Pi remains the outer host. `@spinejit/spine-host` is a thin contract inside
that host, not another process or runtime. `@spinejit/pi-spinejit` is the
single `spine.canonical` owner for Scope transitions, sampling, projection,
compaction, recovery, and Spawn. The host rejects duplicate owner slots and
namespaces, gives each plugin private storage, and orders activation by
manifest dependencies. The current contract only implements owner claims;
event observation and session requests are host services, not separate
capability kinds.

### Pi session requests

The optional `@spinejit/spine-host/pi` export provides
`createPiSessionAdapter(resolveSession)`. Supply a resolver for caller-owned
PiClient `SessionLease` objects, indexed by Pi session ID:

```ts
import { SpinePluginHost } from "@spinejit/spine-host";
import { createPiSessionAdapter, type PiSessionLease } from "@spinejit/spine-host/pi";

// Populate this map with active leases acquired by the application.
const leases = new Map<string, PiSessionLease>();
const host = new SpinePluginHost({
  sessions: createPiSessionAdapter(sessionId => leases.get(sessionId)),
});
```

The application owns PiClient connection, authentication, lease acquisition,
disposal and reconnection. The adapter checks the session ID and active lease,
then awaits `prompt(text)` or `steer(text)`. Successful resolution returns
`accepted: true`; a missing/inactive lease or a Pi command's `busy` or
`session_locked` error returns `accepted: false`. Other errors propagate
unchanged. The adapter adds no transport or connection lifecycle.

## Pi extension

`@spinejit/pi-spinejit` declares `./dist/pi/extension.js` in `pi.extensions`.
The same compiled module is exposed by `@spinejit/pi-spinejit/pi/extension`
and is included by the package's `files` list. Local directory and packed
installation therefore use the same entry through Pi's loader and host virtual
module support.

For Pi SDK development, run these commands from this repository's root:

```bash
npm run build -w @spinejit/spine-sdk
npm run build -w @spinejit/spine-host
npm run build -w @spinejit/pi-spinejit
pi install /absolute/path/to/spine-plugin/packages/plugin
```

Rebuild after TypeScript changes, then `/reload` or restart Pi and start a new
session. Install dependencies before building; the plugin depends on the matching
SDK/host packages and Pi 1.1.0 rather than bundling them. See the
[package guide](../packages/plugin/README.md#pi-sdk-installation-and-updates).

It registers the four canonical tools (all but `spine_spawn` with
`enableSpawn: false`) and the `/spine-tree` command, and
uses `@spinejit/spine-sdk/node` for the packaged WASM runtime.
The Pi default tool catalog and session runtime use the compiled
`PI_SPINE_CONFIG` from `packages/plugin/src/pi/config.ts`. The source owns
the default Pi JIT text, node text, and tool descriptions, independently of
the shared SDK `spine.toml` used by DSH. Edit the Pi config source, rebuild
the TypeScript plugin, and reload/restart Pi. No WASM rebuild is needed for
prompt changes. A custom runtime factory owns its runtime config.
The shared parameter schema comes from the packaged WASM; the Pi extension
overrides the Spawn array count to 2–3 tasks and admission checks both count
and process-tree capacity. `before_agent_start` extends Pi's assembled
system prompt through the configured runtime.

### Pi request scope and admission

In SDK mode `context` still binds sources, folds the conversation and starts
the sampling. Pi 1.1 restores its system/tool state (coalescing system history
when the conversation changes). Only then does `context_with_system` replace
or remove the named `spine.scope` section. It never starts a sampling or
writes the projected messages back. The committed cursor selects a live task,
not the last visible receipt. Its parent and the creating sampling's start
boundary come from the projection; the corresponding source entry anchors
the update before the entire assistant group. A call ID alone is insufficient.
The summary is escaped label data, omitted on fallback to the leading system.
An inherited assignment uses the child header's numeric birth, never peer or
assignment text. Root otherwise needs only the global JIT. See the
[Pi guide](../packages/plugin/README.md#provider-message-ordering) for forced prompts.

Pi's native transcript selects the wire role. Projection errors latch a fault
and abort: throwing alone would let Pi continue. Pi may still enter the stream
with an aborted signal and schedule a separate cache replay. The
`cache_warming_decision` handler stops warming a faulted SDK session; Pi gives
later explicit overrides the last word. Healthy warming reuses a captured
request without starting or committing another sampling.

The controls are `model-only` and use Pi's sequential execution mode. The
assistant's `message_end` supplies ordered call identities before schema
validation. Admission checks the final saved version at this sampling's
source boundary in case a later handler replaced it. If a response mixes
transitions with Spawn or contains multiple Spawns, Spine rejects every
Spawn before reservation.
Close must stand alone. Open and Next may accompany ordinary tools. Pi skips
`tool_call` on schema failure. A later veto skips execution and `tool_result`,
but Pi still emits `tool_execution_end`. Spine matches this event by call ID
and tool name, after result hooks and before `message_end` can rewrite the
transcript. Only confirmed failure frees the position for another candidate.
Cancellation ends the sampling without undoing a successful Open, Next or
Close. Unfinished calls fail. Cancellation before Spawn settles releases its
reservation; after it settles, the batch stands and each child returns an
arrival, even if aborted.

Some providers send only the tool text, not Pi's `isError` flag. If an
execution fails, Spine replaces its own success text in the matching
`message_end` result before observation and persistence. It preserves
extension diagnostics and removes a rolled-back Spawn's acceptance details.
The result message never decides whether the operation succeeded.

Pi exposes no trusted Plan state here. Task boundaries remain a model
decision, not a tool-count rule.

Branch policy groups reading, analysis, and verification for one result. Open a
direct child when it needs independent work and can return a useful result;
answer sections and unchanged checks do not by themselves require new branches.
Root-first-open, direct ownership, completion before close/next, and sampling
semantics remain in effect. A user reply alone does not complete an obligation.

Runtime preserves user evidence and child memories. Parent memory adds new
synthesis, changed conclusions, remaining work, and evidence unique to that
branch, rather than copying child memories. Keep facts that would otherwise
leave with the branch's raw history. Node IDs can identify visible memory but
are not a history-retrieval API.

### Pi tree, materialization and recovery

In interactive Pi TUI mode Spine renders a folded SpineCodex-style pretty tree as an
`aboveEditor` widget keyed by `spine-tree`, with one blank row below the tree
to separate it from the input border, refreshed only when the display
signature changes. A running Spawn child shows `◐` in the tree until its result arrives.
`/spine-tree [node-id]` navigates this same bottom tree and reads node memory
above it (`packages/plugin/src/pi/navigation/`; until 2026-10-29 the separate
`@spinejit/spinetree-navigation` package, archived in
`archive/spinetree_navigation_20261029/`). It works in regular TUI mode,
without modifying Pi or moving the execution cursor. It opens with the cursor's
path and children expanded, as the bottom tree shows them.

The core is the sole widget owner. Navigation requests a copied read-only
snapshot through the versioned `spinejit:tree-view:v1` Pi event when the command
runs and temporarily contributes a bounded view. View failures
stay inside the UI error boundary. Background publications update the default
tree while the browser holds its snapshot; releasing the view displays the latest
tree. This is an in-process extension contract, not a security sandbox.

Core-plan freshness skips repeated WASM previews when no source or sampling
state has changed. It does not cache the current Pi message view. Ordinary
requests and compact summaries synchronously materialize messages from the
published plan, the relevant branch snapshot, and existing source bindings.
Host context edits therefore take effect without inventing a source or commit;
closed scopes still expose only what they keep, their returned memory and, until
their parent closes, the call that closed them. The publication path
also materializes messages, so this change does not establish a speedup.

Before recording an execution or starting Spawn children, the SDK calls the
pure `spine-core` validator through the WASM binding. The plugin does not copy
the canonical byte/count policy; it only shapes a child's result into an arrival
the core accepts (an oversized memory becomes an errored arrival). Pi's own child process stdout/stderr capture remains
owned by Pi and is outside this plugin boundary.

In SDK mode Spine folds the messages the `context` hook receives, not a fresh
copy of the branch, so edits by earlier handlers survive. The hook carries no
entry IDs, so the `message_end` hook returns each user, assistant and tool result
message with a `spineMessageId`, which Pi saves and later hands to `context`.
Spine removes it when it materializes a message. Matching uses that ID, then a tool
call ID, then unchanged role, timestamp and text, each for the whole request before
the next; nothing is inferred from position. An unmatched message is sent once,
where the handler put it, without a label or reasoning, and never decides about the
others, even when it repeats what a checkpoint folded. A matched message does not say
which calls it still has, so each call is traced on its own: by its result, even
under a new ID, or without a result by an ID that only one of Pi's messages used. A
result belongs to the last message before it with its call ID, because a provider can
use its IDs again in each response. A message folds only if all its calls are known
to be its own. Node, memory and birth text is rendered from the call that wrote it as
that call is now, after a saved `context_edit` or a handler's edit. The
`sampling_commit` saved after a reply names that call by its operation and
`origin.execution_ref`, so a refused call
beside it never counts, even under the same ID. A retained node of
a host checkpoint records only the entry, because the commit stays in the session
behind it; a checkpoint from before that record keeps the text it holds. When a call
that changed the tree is missing and another one cannot be traced, it
can be the same call rewritten. That request is materialized from the epoch's
sources in place, without folds, reasoning or the missing call's text, and the
message sampled from it is saved with `spineWithoutReasoning`, so a folded request
does not replay its reasoning. Uncertainty never stops the agent. The
[package guide](../packages/plugin/README.md#context-handler-order) lists what
neither handler order covers.
A co-loaded SpineTree L1 artifact may select st mode at session startup
instead; SDK tools are then hidden
and all SDK context/compaction/navigation hooks are inactive. Discovery and the
fixed per-session mode contract are described in the
[package guide](../packages/plugin/README.md#spinetree--sdk-session-modes).

In the default `"spine"` mode the extension intercepts
`session_before_compact`, asks Pi's model registry for the summary, persists a
typed compact barrier and replacement messages, then publishes the new
projection before allowing Pi to append its acknowledgement entry. A native
compaction entry is accepted during recovery only when paired with the durable
Spine compact entry and marked `fromHook`; an unpaired or non-hook native
compaction fails closed.

In `"host"` mode Pi writes the checkpoint first. Spine then records the folded
messages that survive Pi's saved cut. A synthetic message needs a position for
the next cut but has no editable Pi entry of its own. A checkpoint without a
matching Spine barrier replays from Pi's projection of the retained range.

For Spine-owned compaction, the summary input, tools, preparation and retained
messages share the event's branch snapshot. If the branch changes while the
summary is pending, Spine cancels the compact and preserves the new tail.
Reload shutdown cancels an active operation before disposing the old runtime.
Offline real-Pi checks cover a pending context request; they do not establish
safety for every external asynchronous interleaving.

The current Pi entry and `pi-compact-fallback` 0.2.1 share the
`pi:compaction-owner:v1` check. In `"spine"` mode the extension checks ownership
at `session_start`, after the mode responder is available. A competing owner produces a clear
`Pi compaction plugin conflict` error; experiment launchers must treat that as
an invalid configuration. St mode makes no SDK ownership claim. Subscriptions
belong to the extension runtime and are cleared on reload. Old fallback 0.2.0
bundles and old Spine builds are not covered. Rebuild and reload both entries;
a running process retains its loaded extension. Do not stack compaction owners
that do not implement this protocol.

Archive `durabilityId` is the persist key `archiveRecordId(record)`:
`attempt_id.value` on `sampling_started` and `commit_id.value` on
`sampling_commit`. `record_digest` is not the persist key; recovery accepts it
only as same-day compatibility when that field is present and equals
`durabilityId`. Overflow retry removes only the final retryable
`error`/`length` assistant from replacement context. If Pi signals an abort
after Spine commits but before it receives Pi's acknowledgement, the extension
faults and aborts the live session.
Assistant responses with `stopReason: "deferred"` are rejected because the
sampling contract only admits completed, failed, or cancelled terminals.
Committed input-token accounting records `input + cacheRead + cacheWrite` when
Pi provides safe non-negative values for all three components.
Session-start and session-tree recovery is generation guarded: a stale async
replay is disposed instead of replacing the runtime selected by the latest
session transition, and a new tree transition clears a prior lifecycle fault.

### Pi Fork-Join Spawn (behavioral fork)

Pi keeps the original staged tool boundary: `spine_spawn` stages at
`tool_call` and acknowledges on execution; subprocesses cannot start before
the sampling commits their births. Pi 1.1 awaits `turn_end` to join the entire batch
before returning to the provider loop. All terminal results are appended as
typed `spine.arrival` custom-message boundary drafts in original input order.
The parent resumes once, independent of the steering queue delivery mode.
Ordinary Pi RPC remains asynchronous: status and steer requests can be
handled while waiting; steer is queued for the parent's next request, not
forwarded to the children. Abort cancels the running children through their
existing process abort signals and does not request another parent sampling.

The Pi-specific prompt derives from SpineCodex-MXC bb42f70a's original
Spine configuration, adapting dotted tool names and the Pi close-alone
rule. The shared SDK TOML, Rust/WASM, and DSH behavior are unchanged.
Sequential Open/Close/Next nesting is not agent recursion. At the depth
limit, children omit the Spawn declaration and advice; the budget still
enforces the limit. Before reservation, Pi also checks uniqueness of trimmed
peer names and excludes NUL from the child argument. The existing SDK limits
bound the complete assignment (including identity, peer list and fixed text);
the Pi tests exercise that argument through Node, not a Codex wire limit.

Every batch reserves all child slots atomically before staging. Defaults:
four live/reserved agents including the root, two to three tasks per
invocation, one level of agent descendants. The root's SDK
`spawnLimits: { maxAgents, maxDepth }` is passed to all children via an
inherited process-tree budget identity. A child without a reservation
cannot obtain a fresh quota. Reservations are released on terminal process
outcomes, including failures; orphan descendants with a live recorded
PID remain counted, and unclaimed descendants whose ancestor disappeared
are revoked. Admission lock contention fails closed, with sequential work
recommended. This is a cooperative plugin limit, not an OS security sandbox
or a machine-wide resource manager. A hard crash inside the brief filesystem
ledger critical section can leave a stale lock; reservations then fail
closed rather than overcommit. Process-tree budgets are not shared with
ordinary MultiAgent tools, which remain available and independent.

Each child receives the parent's sampling-start session prefix and a
differentiated task assignment at its birth. Child session paths include the
parent session and birth sampling entry identity, not just the dotted birth
id. The last valid reply of the child's own trajectory is its terminal
memory; the same rule reads completed child logs after restart. A session
with a missing terminal result is explicitly aborted/errored, never silently
re-executed. Already persisted arrivals are deduplicated on replay, even
when not yet joined in a subsequent sampling. Recovery uses the same
UTF-8 memory and diagnostic bounds as live arrivals: oversized success
becomes an explicit error, never a truncated success. Existing corrupt
logs written by older versions are not rewritten automatically. In the TUI only, a live
failed attempt may offer explicit Continue/Retry/Abandon inside the same
reservation; RPC and headless recoveries never wait for an unattended dialog.
After restart uncertain effects are reported, not relaunched automatically.

Per-child start and terminal progress emits non-model-visible
`spine.spawn.status.v1` entries as soon as the event occurs. If a status
append fails, Spine aborts the turn, stops and waits for the children, and
leaves their results for restart rather than appending arrivals or a fault.
Pi 1.1 advances the leaf before writing; Spine restores the prior leaf so
other turn entries do not refer to the missing record. A short write can
also swallow the next extension's receipt. Before Pi commits those drafts,
Spine appends a newline only if the same file grew at a line boundary by
an exact byte prefix of the failed status entry. It never truncates the
log or edits an unknown tail. If the tail cannot be isolated, Spine reports
the error and requires reopening the session from disk: Pi's in-process
`/reload` retains the index and may still show a lost receipt. On replay,
before applying any compaction window, Spine rejects
an active branch whose first entry refers to a missing parent and reports
that ID without writing a fault to the disconnected branch.

Pi retains the failed entry in memory, so Spine also vetoes `/tree` navigation to that entry
before Pi can attach a summary or label. Existing child
session records remain the result source. A fold matching failure emits the
durable `spine.fold_degraded.v1` custom entry and the ordinary warning
surface instead of depending only on stderr. Pi's RPC exposes custom entry
appends and UI notifications. Consumers can recognize the diagnostic by its type; Control Plane
009c475 does not forward Pi custom entry appends or notify events, so a
separate Control Plane change is required to expose these remotely through
that bridge. No Control Plane changes are part of this fork.
Pi 1.1.0's host exec may not escalate a successfully sent SIGTERM to SIGKILL
if the child ignores it (the host checks the signal-sent flag rather than
actual exit). The plugin does not free a live slot or return a joined result
before the child actually exits. This upstream host limitation is distinct
from the immediate cancellation binding in the Pi turn boundary.

Compaction remains refused while births have not arrived. The immediate
Spawn tool receipt contains no child ids because their identity is assigned
at commit. The local native Pi engine and offline fixture prove the
fork-join runtime contract; improvement of real model decomposition,
sampling economy, and cross-model long-task behavior needs a live A/B
evaluation. No provider calls were made by the tests.

### Phase A comparison

Use the [single-extension trial](../packages/plugin/README.md#pi-sdk-installation-and-updates)
with separate builds of `09b5fd06a745628076f3351baffd6df2ad89d52b` and this
branch. In `pi-scope-wire.test.mjs`, the common UTF-8 prefix of successive
JSON message/input arrays measured 3701 / 5114 / 3726 bytes for DeepSeek
Flash and 3801 / 5076 / 3804 for Responses (`gpt-5.4-mini`): root → open,
unchanged scope with another tool, then nested open. The first uses one
leading system message, the second a mid-turn developer update. Ordinary
turns preserved the entire preceding array's items; switching scope can
invalidate earlier content. These are fixture bytes, not cache hits, token
savings or evidence of model initiative.

For a live comparison, alternate A/B across repeated independent new sessions,
restoring the same pre-fix project snapshot for each. Hold provider, model,
reasoning level, available tools and initial instructions fixed. Prefer the
original unmodified Control Plane task covering P1 (resource lock and slot
release on cancellation with a tool process still alive) and P2 (installed
build vs running Worker heartbeat identity). Give no Spine hints.

Record the first Open relative to substantive work, P1/P2 separation, delay
from identifying each independent issue to entering its correct child,
repeated exploration and invalid transitions. Count only nodes with independent
deliverables. Compare total samplings including children, reasoning tokens,
cache reads/writes, cost and verified engineering results; mark unavailable
metrics unknown. Report the spread and any lack of improvement.

## DeepSeek Harness extension

The previous adapter targeted an older DSH and the blocking Spawn receipt. It is
archived in `archive/dsh_adapter_v0_20261027/`. `packages/dsh` rewrites it
against DSH with its original asynchronous, per-arrival wake semantics (`0.2.0` validates actual
`0.4.0-rc.1` dependencies): the
model context is the DSH session surface, which the plugin edits into the Spine
plan with standard surface replacements, so a session log restores without the
plugin. Open, Close, Next, Spawn, compaction, user anchors and resume work, and
have been run with a real model on DSH `0.4.0-rc.1`. See [its README](../packages/dsh/README.md).

## Development source

The workspace builds against the sibling SpineCodex checkout at the path
recorded in `core-source.json`, which also names the exact SpineCodex
`revision`. `node scripts/verify-core-source.mjs` checks that Cargo uses that
path and that `codex-rs/spine-core` plus the workspace files it inherits
(`codex-rs/Cargo.toml`, `codex-rs/rust-toolchain.toml`) equal that revision,
with no untracked or ignored files. Pass a checkout root to verify another
SpineCodex checkout. `scripts/build-node-wasm.sh` runs the check before and
after its locked Cargo build. The checked-in WASM is therefore determined by
this repository's commit and the core revision; bit-for-bit builds across
toolchains or directories are not claimed.

After generating a Node-targeted `spine_wasm.js` with the exact locked
`wasm-bindgen-cli` version, verify native/WASM equivalence with:

```bash
npm run test:wasm-golden -- /absolute/path/to/spine_wasm.cjs
```
