import { randomUUID } from "node:crypto";
import { writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import {
  buildSessionProjection,
  convertToLlm,
  sessionEntryToContextMessages,
  type CompactionEntry,
  type CompactionResult,
  type ContextEvent,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type ProjectedSessionEntry,
  type SessionBeforeCompactEvent,
  type SessionBeforeCompactResult,
  type SessionCompactEvent,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type {
  CommitBindingRef,
  PluginManifest,
  PostCommitRecord,
  SpinePlugin,
} from "@spinejit/spine-host";
import {
  createNodeSpineRuntime,
  type NodeSpineRuntime,
} from "@spinejit/spine-sdk/node";
import {
  runSpawnChild,
  toArrival,
  SpineToolInputError,
  type FinishSamplingResult,
  type PublishedContext,
  type SpawnChildContext,
  type SpawnChildTerminal,
  type SpawnRecoveryPolicy,
} from "@spinejit/spine-sdk/host";
import { Type } from "typebox";

import { projectScope, scopeAnchor, type ScopeAnchor } from "./scope.js";
import { PI_SPINE_CONFIG } from "./config.js";
import { BUDGET_FLAG, PiSpawnBudget, PI_SPAWN_MIN_TASKS, PI_SPAWN_MAX_TASKS, type PiSpawnLimits } from "./spawn-budget.js";
import { watchParent } from "./parent-watch.js";
import type { ContextItem, SpawnArrival, SpawnTask, SpineProjection } from "@spinejit/spine-sdk";
import {
  buildChildContinuation,
  childSessionPath,
  inspectChildSession,
  latestChildSession,
  readChildSessionIdentity,
  readChildState,
  writeChildPrefixSession,
  type ChildBirthRef,
  type ChildSessionScope,
} from "./child-session.js";
import { createPiSpineAdapter } from "./index.js";
import {
  buildCompactBarrier,
  decodeSpawnTasks,
  operationFromPiToolCall,
  PiSamplingLifecycle,
  PiSamplingLifecycleError,
  PiSpineToolLimitError,
  PI_SPINE_TOOL_NAMES,
} from "./lifecycle.js";
import {
  arrivalMessage,
  isPiHostSystemMessage,
  materializePiContextCells,
  messageId,
  projectedText,
  retainProjection,
  sourceCharacterContent,
  withoutAnyReasoning,
  withoutSpineFields,
  type MaterializedPiContextCell,
  type PiAgentMessage,
  type PiSourceBindings,
  type PiToolCall,
  type WrittenBy,
} from "./messages.js";
import {
  canonicalizeExtensionPath,
  extractCliExtensionPaths,
  filterChildExtensionPaths,
  resolvePiInvocation,
} from "./invocation.js";
import { linesComponent } from "./tui-width.js";
import {
  PI_ARCHIVE_ENTRY_TYPE,
  PI_COMPACT_ENTRY_TYPE,
  type PiCompactionOwnership,
  type PiSpineArchiveEntry,
} from "./protocol.js";
import { LivePiBranch, needsPiReopen, planPiBranch, requirePiReopen, UnsafePiBranchError } from "./branch.js";
import {
  recoverPiSession,
  type PiReplaySource,
} from "./recovery.js";

import { SpineTreeDisplay } from "./tree-view.js";
import { SPINE_TREE_VIEW_REQUEST } from "./tree-view-contract.js";
import { registerSpineTreeNavigation } from "./navigation/index.js";
import { queryPiSpineMode, type PiSpineMode } from "./session-mode.js";
import {
  formatBirths,
  isSpineToolName,
  SpawnChildren,
  spineChildAssignmentText,
  spineToolRefusal,
  spineToolResult,
  unarrivedBirths,
  type SpineToolName,
} from "@spinejit/spine-sdk/host";
import { childBirths, enteredArrivals, undeliveredBirths } from "./spawn-delivery.js";
import { captureStatusAppend, isolateStatusFragment } from "./spawn-status.js";
import {
  renderSpawnAccepted,
  renderSpawnCall,
  spawnAcceptedDetails,
} from "./spawn-view.js";

const CHILD_FLAG = "spine-child";
const SPAWN_STATUS = "spine.spawn.status.v1";
const CHILD_COMPACTION_FLAG = "spine-child-compaction";
const PARENT_PID_FLAG = "spine-parent-pid";
/** Empirical upper bound for Pi's SIGTERM cleanup before the orphan is forced out. */
const ORPHAN_EXIT_GRACE_MS = 6000;
const EXTENSION_MODULE_PATH = fileURLToPath(import.meta.url);

export interface PiExtensionRuntimeFactory {
  create(thread: string): NodeSpineRuntime;
}

export interface PiChildInvocationContext {
  /** The child's birth node id, dotted. */
  readonly producer: string;
  readonly attempt: number;
  readonly mode: "initial" | "continue" | "retry";
  readonly sessionId: string;
  readonly sessionPath: string;
  readonly assignment: string;
  readonly task: SpawnTask;
}

export interface PiChildInvocation {
  readonly command: string;
  readonly args?: readonly string[];
  /** Additional extension modules passed in order; entries already in args are omitted and [] skips appending a default. */
  readonly extensionPaths?: readonly string[];
}

export type PiChildInvocationFactory = (
  context: PiChildInvocationContext,
) => PiChildInvocation | Promise<PiChildInvocation>;

export interface PiSamplingCommitPublication {
  readonly effectType: string;
  readonly binding?: CommitBindingRef;
}

type CompactionMessage = { readonly message: PiAgentMessage }
  & ({ readonly entryId: string } | { readonly coveredEntryIds: readonly string[] });

/**
 * One message the model would see now, and where it came from: a session
 * entry, or Spine in place of the entries it covers (none, when the call that
 * closed the node is still a message of its own). `message.details` says which
 * node Spine wrote it for, and whether it is the node, its memory or a birth.
 * `part` is the side of Pi's cut it falls on.
 */
export type FoldedMessage = CompactionMessage & {
  readonly part: "checkpoint" | "history" | "turnPrefix" | "kept";
};

/** What a compaction starts from. */
export interface CompactionView {
  /** Pi's own event: the cut, the reason and the signal. The lists in `preparation` are folded already. */
  readonly event: SessionBeforeCompactEvent;
  /** The whole folded context, in order. */
  readonly messages: readonly FoldedMessage[];
  /** `event.branchEntries` folded the same way, for a compactor that reads entries. Take a cut from `messages`, not from here. */
  readonly branchEntries: SessionEntry[];
}

/**
 * How to compact. Return Pi's own result to have Pi store it, `{ cancel: true }`
 * to keep the context as it is, or nothing to leave the compaction to Pi and
 * the extensions loaded after Spine, which see what was changed on `event`.
 * `"host"` is a compactor that does nothing.
 */
export type Compactor = (
  view: CompactionView,
  ctx: ExtensionContext,
) => SessionBeforeCompactResult | void | Promise<SessionBeforeCompactResult | void>;

export interface CreatePiExtensionOptions {
  /**
   * Controls who owns session compaction in SDK mode:
   * - `"spine"` (default): Spine owns compaction, summarizes context, and claims `pi:compaction-owner:v1`.
   * - `"host"`: Pi built-in compaction or another extension owns compaction; Spine supplies folded task-tree
   *   projection input and aligns its barrier to the persisted checkpoint on `session_compact`.
   * - a function: like `"host"`, but it decides how to compact Spine's folded view.
   */
  compaction?: PiCompactionOwnership | Compactor;
  /**
   * Whether the model may start Spawn children (default `true`). When `false`,
   * `spine_spawn` is neither registered nor mentioned in the prompt, a call to it
   * is blocked, and no child runs again after a restart. Saved trees still open.
   */
  enableSpawn?: boolean;
  /** Shared process-tree limits, inherited by children. */
  spawnLimits?: Partial<PiSpawnLimits>;
  runtimeFactory?: PiExtensionRuntimeFactory;
  childInvocation?: PiChildInvocationFactory;
  onSessionReady?: (info: {
    sessionId: string;
    thread: string;
    epoch: number;
    scopeCursor: readonly number[];
    runtime: NodeSpineRuntime;
    entries: readonly SessionEntry[];
  }) => Promise<void> | void;
  onSamplingCommitPublication?: (info: { sessionId: string; commit: FinishSamplingResult; entries: readonly SessionEntry[] }) => Promise<PiSamplingCommitPublication | void> | PiSamplingCommitPublication | void;
  onSamplingCommit?: (info: { sessionId: string; commit: FinishSamplingResult; entries: readonly SessionEntry[] }) => Promise<void> | void;
}

export const SPINE_CANONICAL_PLUGIN_MANIFEST: PluginManifest = {
  schema: "spine-host/v1",
  id: "@spinejit/pi-spinejit",
  version: "0.1.0",
  owns: ["spine.canonical"],
  toolNamespace: "spine",
  commandNamespace: "spine",
};

export interface CreatePiSpinePluginOptions extends CreatePiExtensionOptions {
  pi: ExtensionAPI;
}

interface PendingSpineCompaction {
  readonly summary: string;
  readonly firstKeptEntryId: string | undefined;
  readonly tokensBefore: number;
  readonly removeAbortListener: () => void;
}

interface ActivePiSession {
  lifecycle: PiSamplingLifecycle;
  runtime: NodeSpineRuntime;
  children: SpawnChildren;
  arrivalBuffer: Map<string, SpawnArrival>;
  arrivalOrder: string[];
  startedBirths: Set<string>;
  latestContext: PublishedContext;
  // Pi executes controls sequentially. Keep the exact text we emitted until
  // the corresponding message_end, independent of subsequent result hooks.
  pendingReceipt?: { toolCallId: string; toolName: SpineToolName; text: string; failed: boolean };
  scopeAnchor?: ScopeAnchor | undefined;
  promptOptions?: { forceSystemPrompt?: string | undefined };
  branch: LivePiBranch;
  bindings: PiSourceBindings;
}

interface MutableSessionSlot {
  readonly spawnEnabled: boolean;
  budget?: PiSpawnBudget;
  reserved?: string[];
  mode: PiSpineMode | undefined;
  current: ActivePiSession | null;
  initialization: Promise<ActivePiSession> | null;
  generation: number;
  fault: unknown;
  notified: boolean;
  pendingSpineCompaction: PendingSpineCompaction | null;
  treeDisplay: SpineTreeDisplay;
  samplingLeaf: string | null;
  /** The last request was sent without new folds. */
  unfolded: boolean;
}

/** Creates a real Pi extension factory backed by the packaged Node/WASM SDK. */
export function createPiExtension(options: CreatePiExtensionOptions = {}): ExtensionFactory {
  return (pi) => activatePiExtension(pi, options);
}

export function createPiSpinePlugin(options: CreatePiSpinePluginOptions): SpinePlugin {
  return {
    manifest: SPINE_CANONICAL_PLUGIN_MANIFEST,
    activate(context) {
      activatePiExtension(options.pi, options, context?.effects?.publishCommitted);
    },
  };
}

export default createPiExtension();

function activatePiExtension(
  pi: ExtensionAPI,
  options: CreatePiExtensionOptions,
  publishCommitted?: (record: PostCommitRecord) => Promise<void>,
): void {
  const compactor = typeof options.compaction === "function" ? options.compaction : undefined;
  if (compactor === undefined && options.compaction !== undefined && options.compaction !== "spine" && options.compaction !== "host") {
    throw new Error(`Unsupported Pi Spine compaction mode: ${String(options.compaction)}`);
  }
  const getCompactionMode = (): PiCompactionOwnership => {
    // Whatever a compactor commits is Pi's checkpoint, as in host mode.
    if (compactor !== undefined) return "host";
    if (options.compaction !== undefined) return options.compaction as PiCompactionOwnership;
    const inherited = pi.getFlag(CHILD_COMPACTION_FLAG);
    if (pi.getFlag(CHILD_FLAG) === true && typeof inherited === "string" && inherited.length > 0) {
      if (inherited === "host") return "host";
      throw new Error(`Unsupported Pi Spine compaction mode: ${inherited}`);
    }
    return "spine";
  };
  // Ownership is decided at session_start, after every extension factory has
  // registered its synchronous mode responder. Load order cannot select mode.
  const compactionOwnerEvent = "pi:compaction-owner:v1";
  const spawnEnabled = options.enableSpawn !== false;
  const configToml = spawnEnabled ? PI_SPINE_CONFIG : withoutSpawnGuidance(PI_SPINE_CONFIG);
  const runtimeFactory = options.runtimeFactory ?? {
    create: (thread: string) => createNodeSpineRuntime({
      thread,
      features: ["jit", "spawn"],
      configToml: slot.budget?.depthExhausted ? withoutSpawnGuidance(configToml) : configToml,
    }),
  };

  pi.registerFlag(BUDGET_FLAG, { description: "Inherited Spine Spawn tree reservation", type: "string" });
  pi.registerFlag(CHILD_FLAG, {
    description: "Run as a private Spine Spawn child process (requires a reserved slot)",
    type: "boolean",
    default: false,
  });
  pi.registerFlag(CHILD_COMPACTION_FLAG, {
    description: "Compaction ownership inherited by a Spine Spawn child running the canonical extension module",
    type: "string",
  });
  pi.registerFlag(PARENT_PID_FLAG, {
    description: "PID of the Spine Spawn parent; the child exits when that process is gone",
    type: "string",
  });
  const slot: MutableSessionSlot = {
    spawnEnabled,
    mode: undefined,
    current: null,
    initialization: null,
    generation: 0,
    fault: null,
    notified: false,
    pendingSpineCompaction: null,
    treeDisplay: new SpineTreeDisplay(),
    samplingLeaf: null,
    unfolded: false,
  };
  registerSpineTools(pi, slot, configToml);
  const modes = new Map<string, PiSpineMode>();
  pi.on("session_start", async (_event, ctx) => {
    if (pi.getFlag(CHILD_FLAG) === true && slot.budget === undefined) {
      const inheritedBudget = pi.getFlag(BUDGET_FLAG);
      try {
        if (typeof inheritedBudget !== "string" || inheritedBudget.length === 0) throw new Error("Spine Spawn child is missing its reserved slot");
        slot.budget = await PiSpawnBudget.inheritWithRetry(inheritedBudget);
      } catch (cause) {
        rejectChildAdmission(cause instanceof Error ? cause.message : String(cause));
      }
    }
    const sessionId = ctx.sessionManager.getSessionId();
    const mode = modes.get(sessionId) ?? queryPiSpineMode(pi, ctx);
    modes.set(sessionId, mode);
    const previousMode = slot.mode;
    slot.mode = undefined;
    if (mode === "st") {
      // Inactive alone is insufficient: codemode/deferred tools remain callable.
      registerSpineTools(pi, slot, configToml, "hidden");
      releaseSession(slot);
    } else {
      slot.budget ??= PiSpawnBudget.root(options.spawnLimits);
      const compactionMode = getCompactionMode();
      if (compactionMode === "spine") {
        const claim: { owner?: string } = {};
        pi.events.emit(compactionOwnerEvent, claim);
        if (claim.owner !== undefined && claim.owner !== "@spinejit/pi-spinejit") {
          throw new Error(`Pi compaction plugin conflict: @spinejit/pi-spinejit cannot load with ${claim.owner}. Enable only one compaction plugin.`);
        }
      }
      // Only inherited depth is permanent. A busy ledger is never a reason
      // to hide tools from a later request.
      if (previousMode === "st" || slot.budget.depthExhausted) registerSpineTools(pi, slot, configToml);
    }
    slot.mode = mode;
  });
  pi.events.on(SPINE_TREE_VIEW_REQUEST, (request) => {
    if (slot.mode !== "sdk" || slot.current === null || slot.fault !== null) return;
    slot.treeDisplay.offer(request, slot.generation, slot.current.latestContext.projection);
  });
  registerSpineTreeNavigation(pi);
  registerLifecycleHandlers(
    pi,
    slot,
    runtimeFactory,
    getCompactionMode,
    options.onSessionReady,
    options.onSamplingCommitPublication,
    options.onSamplingCommit,
    compactor,
    publishCommitted,
    options.childInvocation,
  );
  pi.events.on(compactionOwnerEvent, (query) => {
    if (slot.mode === "sdk" && getCompactionMode() === "spine") {
      (query as { owner?: string }).owner ??= "@spinejit/pi-spinejit";
    }
  });
}

/** The shared prompt names spine_spawn in one clause; what is left asks for serial work. */
function withoutSpawnGuidance(configToml: string): string {
  return configToml.replace("**USE** `spine_spawn` when enabled; otherwise **PROCESS THEM SEQUENTIALLY**", "**PROCESS THEM SEQUENTIALLY**");
}

function registerSpineTools(
  pi: ExtensionAPI,
  slot: MutableSessionSlot,
  configToml: string,
  exposure: "model-only" | "hidden" = "model-only",
): void {
  for (const tool of loadCanonicalSpineTools(configToml)) {
    const name = tool.name;
    if (!isSpineToolName(name)) throw new Error(`unknown Spine tool ${name}`);
    const execute = async (toolCallId: string, params: unknown) =>
      admittedToolResult(slot, toolCallId, name, params as Record<string, unknown>);
    if (name === "spine_spawn") {
      if (!slot.spawnEnabled) continue;
      const schema = tool.parameters as unknown as { properties: Record<string, Record<string, unknown>> };
      // The tool only acknowledges: the Spawn is staged at tool_call, and the
      // children start after this turn commits their births (turn_end).
      pi.registerTool({
        name: tool.name,
        exposure: slot.budget?.depthExhausted ? "hidden" : exposure,
        label: tool.label,
        description: tool.description,
        parameters: Type.Unsafe({ ...tool.parameters, properties: { ...schema.properties, tasks: { ...schema.properties.tasks, minItems: PI_SPAWN_MIN_TASKS, maxItems: PI_SPAWN_MAX_TASKS } } }),
        executionMode: "sequential",
        execute,
        renderCall(args, theme) {
          const record = isRecord(args) ? args : {};
          const tasks = Array.isArray(record.tasks) ? record.tasks : [];
          return renderSpawnCall(tasks.length, theme);
        },
        renderResult(result, _options, theme) {
          return renderSpawnAccepted(result.details, theme);
        },
      });
      continue;
    }
    pi.registerTool({
      name: tool.name,
      exposure,
      label: tool.label,
      description: tool.description,
      parameters: tool.parameters,
      // Pi 1.1 otherwise prepares the whole batch before executing any
      // candidate, so a later call cannot know whether the first failed.
      executionMode: "sequential",
      renderShell: "self",
      execute,
      renderCall() {
        return linesComponent([]);
      },
      renderResult(result, _options, theme, context) {
        if (context.isError) {
          const text = result.content[0];
          const message = text?.type === "text" ? text.text : `${tool.name} failed`;
          return linesComponent([theme.fg("error", message)]);
        }
        return linesComponent([]);
      },
    });
  }
}

function spawnRecoveryPolicy(
  ctx: ExtensionContext,
  pi: ExtensionAPI,
): SpawnRecoveryPolicy | undefined {
  if (
    ctx.mode !== "tui" || !ctx.hasUI ||
    pi.getFlag(CHILD_FLAG) ||
    typeof ctx.ui.select !== "function"
  ) {
    return undefined;
  }
  let tail: Promise<unknown> = Promise.resolve();
  return {
    choose(failure, signal) {
      const decision = tail.then(async () => {
        if (signal.aborted) return undefined;
        const choices = [
          ...(failure.continueable ? ["Continue"] : []),
          ...(failure.retryable ? ["Retry"] : []),
          "Abandon",
        ];
        const unavailable = failure.continueable || failure.continueReason === undefined
          ? ""
          : `; Continue unavailable: ${failure.continueReason}`;
        const choice = await ctx.ui.select(
          `Spine Spawn child ${failure.producer.join(".")} (${failure.task.summary}) ${failure.outcome}: ${failure.diagnostic.slice(0, 240)}${unavailable}`,
          choices,
          { signal },
        );
        if (choice === undefined || signal.aborted) return undefined;
        if (choice === "Abandon") return { action: "abandon" as const };
        const guidance = await ctx.ui.input(
          `${choice} guidance (optional)`,
          "Leave empty to continue without guidance",
          { signal },
        );
        if (guidance === undefined || signal.aborted) return undefined;
        return {
          action: choice.toLowerCase() as "continue" | "retry",
          ...(guidance.trim().length === 0 ? {} : { guidance: guidance.trim().slice(0, 4096) }),
        };
      });
      tail = decision.catch(() => undefined);
      return decision;
    },
  };
}

function loadCanonicalSpineTools(configToml: string): Array<{
  name: string;
  label: string;
  description: string;
  parameters: ReturnType<typeof Type.Unsafe>;
}> {
  const runtime = createNodeSpineRuntime({
    thread: "pi-tool-catalog",
    features: ["jit", "spawn"],
    configToml,
  });
  try {
    return runtime.toolCatalog().map((tool) => ({
      name: `spine_${tool.id}`,
      label: `Spine ${tool.id[0]?.toUpperCase() ?? ""}${tool.id.slice(1)}`,
      description: tool.description,
      parameters: Type.Unsafe(tool.parameters),
    }));
  } finally {
    runtime.dispose();
  }
}

function takePendingCompaction(slot: MutableSessionSlot): PendingSpineCompaction | null {
  const pending = slot.pendingSpineCompaction;
  slot.pendingSpineCompaction = null;
  pending?.removeAbortListener();
  return pending;
}

function releaseSession(slot: MutableSessionSlot): void {
  slot.generation += 1;
  takePendingCompaction(slot);
  slot.samplingLeaf = null;
  void releaseReservation(slot).catch(error => console.error("Spine Spawn reservation cleanup failed", error));
  disposeCurrent(slot);
  slot.initialization = null;
  slot.treeDisplay.reset();
}

function registerLifecycleHandlers(
  pi: ExtensionAPI,
  slot: MutableSessionSlot,
  runtimeFactory: PiExtensionRuntimeFactory,
  getCompactionMode: () => PiCompactionOwnership,
  onSessionReady?: CreatePiExtensionOptions["onSessionReady"],
  onSamplingCommitPublication?: CreatePiExtensionOptions["onSamplingCommitPublication"],
  onSamplingCommit?: CreatePiExtensionOptions["onSamplingCommit"],
  compactor?: Compactor,
  publishCommitted?: (record: PostCommitRecord) => Promise<void>,
  childInvocation?: PiChildInvocationFactory,
): void {
  let stopParentWatch: (() => void) | null = null;

  async function restoreBranch(ctx: ExtensionContext, hook: "session_start" | "session_tree"): Promise<void> {
    if (slot.mode !== "sdk") return;
    await guardHook(pi, slot, ctx, { hook, stage: "initialize_session" }, async () => {
      const compactionMode = getCompactionMode();
      const session = await beginSessionInitialization(slot, () =>
        initializeSession(pi, slot, ctx, runtimeFactory, compactionMode, onSessionReady));
      if (!session || session !== slot.current) return;
      recoverChildren(ctx, session);
      await joinChildren(session, ctx.signal);
      for (const arrival of drainArrivals(session)) deliverArrival(pi, slot, session, arrival, false);
      if (session === slot.current) renderSpineTree(ctx, slot, session);
    });
  }

  pi.on("session_start", async (_event, ctx) => {
    if (pi.getFlag(CHILD_FLAG) === true) {
      const parentPid = pi.getFlag(PARENT_PID_FLAG);
      if (typeof parentPid === "string" && parentPid.length > 0) {
        stopParentWatch ??= watchParent({
          expectedParent: Number(parentPid),
          ppid: () => process.ppid,
          onOrphaned(phase) {
            if (phase === "startup") rejectChildAdmission("parent already exited or changed");
            endOrphanedChild();
          },
        });
      }
    }
    await restoreBranch(ctx, "session_start");
  });
  pi.on("session_before_tree", ({ preparation }, ctx) => {
    // Pi can attach a summary or label to the target before session_tree runs.
    if (needsPiReopen(ctx.sessionManager)) return { cancel: true };
    const target = ctx.sessionManager.getEntry(preparation.targetId);
    if (target?.type === "custom" && target.customType === SPAWN_STATUS &&
        (target.data as { unpersisted?: boolean } | undefined)?.unpersisted) {
      return { cancel: true };
    }
  });
  pi.on("session_tree", (_event, ctx) => restoreBranch(ctx, "session_tree"));
  pi.on("session_shutdown", (_event, ctx) => {
    stopParentWatch?.();
    stopParentWatch = null;
    if (slot.mode !== "sdk") return;
    // Direct/RPC reload may run while a context handler is suspended. Cancel
    // while its host ctx is still active; after invalidation ctx.abort throws.
    if (!ctx.isIdle()) ctx.abort();
    slot.fault = abortError("Pi Spine session shut down");
    const budget = slot.budget;
    releaseSession(slot);
    delete slot.budget;
    if (budget?.depth === 0) void budget.closeRoot().catch(error => console.error("Spine Spawn budget cleanup failed", error));
  });
  pi.on("message_end", async (event, ctx) => {
    if (slot.mode !== "sdk") return;
    // Pi saves what this hook returns, so each `context` request can name the entry it came from.
    const { role } = event.message;
    const message = role !== "user" && role !== "assistant" && role !== "toolResult" ? event.message :
      Object.assign({ ...event.message }, {
        spineMessageId: randomUUID(),
        // Its reasoning follows a prefix that no folded request has.
        ...(role === "assistant" && slot.unfolded ? { spineWithoutReasoning: true } : {}),
      });
    await guardHook(pi, slot, ctx, { hook: "message_end", stage: "observe_message" }, async () => {
      const session = await requireSession(slot);
      // A user or custom steering/follow-up message can follow a context-only message that Pi
      // persisted without notifying extension handlers. Admit that durable tail
      // first so live source order agrees with replay. Pi persists this event later.
      if (event.message.role === "user" || event.message.role === "custom") {
        await observePersistedPiSources(session);
      }
      if (message.role === "toolResult") reconcileReceipt(session, message);
      await session.lifecycle.observeMessage(message as PiAgentMessage);
    });
    if (message !== event.message) return { message };
  });
  pi.on("context", async (event, ctx): Promise<{ messages?: ContextEvent["messages"] }> => {
    if (slot.mode !== "sdk") return {};
    try {
      const session = await requireSession(slot);
      await observePersistedPiSources(session);
      await session.lifecycle.previewContext();
      assertCurrentSession(slot, session);
      const branch = session.branch.read();
      const leaf = branch.entries.at(-1)?.id ?? null;
      const { messages, unfolded, anchor } = materializeFromBranch(session.latestContext, session.bindings, branch, event);
      session.scopeAnchor = anchor;
      if (unfolded && !slot.unfolded) {
        const notice = `Spine sent a request without folding it: ${unfolded} Load Spine before the extension that did this.`;
        pi.appendEntry("spine.fold_degraded.v1", {
          schema: "spine.fold_degraded/v1", reason: unfolded, sessionId: ctx.sessionManager.getSessionId(),
        });
        if (ctx.hasUI) ctx.ui.notify(notice, "warning");
        else console.error(notice);
      }
      slot.unfolded = unfolded !== null;
      // Pi calls the context hook exactly once per agent-loop model request, and every
      // such request ends in turn_end, so the hook opens the sampling. Provider
      // requests are not samplings: Pi's cache warmer replays the last one through
      // before_provider_request without a turn.
      // Pi entries are append-only. Pin the leaf before the assistant and tool
      // results arrive; only a new child needs the full path to that leaf.
      slot.samplingLeaf = leaf;
      await session.lifecycle.beginSampling();
      renderSpineTree(ctx, slot, session);
      return { messages: messages as ContextEvent["messages"] };
    } catch (cause) {
      // Shutdown already cancelled this operation, and its ctx is now stale.
      if (slot.current === null && isAbortError(slot.fault)) return { messages: [] };
      faultAndAbort(pi, slot, ctx, { hook: "context", stage: "preview_context" }, cause);
      return { messages: [] };
    }
  });
  pi.on("context_with_system", async ({ messages }, ctx) => {
    if (slot.mode !== "sdk" || slot.fault !== null) return;
    try {
      const session = await requireSession(slot);
      assertCurrentSession(slot, session);
      const birth = (ctx.sessionManager.getHeader?.() as { birth?: number[] } | null)?.birth;
      return { messages: projectScope(messages, session.latestContext.projection, session.scopeAnchor,
        birth, () => session.runtime.nodePrompt(), session.promptOptions?.forceSystemPrompt !== undefined) };
    } catch (cause) {
      // Pi reports a thrown hook error but proceeds with the old transcript.
      if (slot.current === null && isAbortError(slot.fault)) return;
      faultAndAbort(pi, slot, ctx, { hook: "context_with_system", stage: "project_scope" }, cause);
    }
  });
  // Pi may cache the aborted stream's context and replay it with a fresh
  // signal. Never warm an incomplete request after a lifecycle fault.
  pi.on("cache_warming_decision", () => {
    if (slot.mode === "sdk" && slot.fault !== null) return { action: "stop" };
  });
  pi.on("agent_settled", async (event, ctx) => {
    if (slot.mode !== "sdk" || slot.current === null || slot.fault !== null) return;
    const { children, latestContext } = slot.current;
    if (event.aborted) children.stop();
    children.settle(
      undeliveredBirths(unarrivedBirths(latestContext.projection), slot.current.branch.read().sources),
      event.aborted,
    );
    if (event.aborted) {
      for (const arrival of drainArrivals(slot.current)) deliverArrival(pi, slot, slot.current, arrival, false);
      return;
    }
    // Without a UI (print mode, Spawn children) Pi exits once the agent settles.
    // Hold it until a running child arrives; that arrival starts the next turn.
    if (!ctx.hasUI) await children.next();
  });
  pi.on("before_agent_start", async (event, ctx) => {
    if (slot.mode !== "sdk") return;
    const session = await requireSession(slot);
    await observePersistedPiSources(session);
    const options = event.systemPromptOptions;
    if (options === undefined) return;
    // Later handlers can also set forceSystemPrompt on these same options.
    session.promptOptions = options;
    // An earlier handler that returned { systemPrompt } makes Pi send that text
    // as the whole prompt and ignore appendSystemPrompt, so extend it instead.
    if (options.forceSystemPrompt !== undefined) {
      return { systemPrompt: session.runtime.extendSystemPrompt(event.systemPrompt) };
    }
    options.appendSystemPrompt = session.runtime.extendSystemPrompt(options.appendSystemPrompt ?? "");
    return undefined;
  });
  pi.on("tool_call", async (event, ctx) => {
    if (slot.mode !== "sdk") return;
    if (!isSpineToolName(event.toolName)) return;
    if (ctx.signal?.aborted) return { block: true, reason: "Spine sampling cancelled." };
    if (event.toolName === "spine_spawn" && slot.reserved !== undefined) {
      return { block: true, reason: "Only one Spine Spawn batch per response." };
    }
    let ownedReservation: string[] | undefined;
    try {
      const admission = controlToolAdmission(slot, ctx, event.toolCallId, event.toolName, event.input);
      if (admission !== undefined) return admission;
      if (event.toolName === "spine_spawn") {
        try {
          const tasks = decodeSpawnTasks(event.input);
          if (new Set(tasks.map(task => task.summary.trim())).size !== tasks.length) {
            return { block: true, reason: "Give each spine_spawn task a unique summary." };
          }
          // Pi sends one complete assignment as a single argv string.
          // The SDK already bounds the prompt, identity and all peer names,
          // but Node cannot transport a NUL anywhere in that argument.
          if (tasks.some(task => task.summary.includes("\0") || task.prompt.includes("\0"))) {
            return { block: true, reason: "Remove NUL characters from spine_spawn summaries and prompts." };
          }
          ownedReservation = slot.budget!.reserve(tasks.length);
          slot.reserved = ownedReservation;
        } catch (cause) {
          return { block: true, reason: (cause instanceof Error ? cause.message : String(cause)) + " Use sequential Spine branches." };
        }
      }
      await (await requireSession(slot)).lifecycle.registerToolCall(
        event.toolCallId,
        event.toolName,
        event.input,
      );
      return undefined;
    } catch (cause) {
      if (ownedReservation !== undefined && slot.reserved === ownedReservation) {
        try { await releaseReservation(slot); }
        catch (error) {
          faultAndAbort(pi, slot, ctx, { hook: "tool_call", stage: "release_reservation" }, error);
          return { block: true, reason: "Spine Spawn reservation cleanup failed", terminate: true };
        }
      }
      if (cause instanceof PiSpineToolLimitError) {
        return { block: true, reason: cause.message };
      }
      if (cause instanceof PiSamplingLifecycleError && cause.cause instanceof SpineToolInputError) {
        return { block: true, reason: cause.cause.message };
      }
      faultAndAbort(pi, slot, ctx, { hook: "tool_call", stage: "register_tool_call" }, cause);
      return { block: true, reason: "Spine lifecycle fault", terminate: true };
    }
  });
  // Pi emits the finalized execution outcome even for vetoes (no tool_result),
  // before any message_end handler can replace the transcript's result.
  pi.on("tool_execution_end", async ({ toolName, toolCallId, isError, parentToolCallId }, ctx) => {
    if (slot.mode !== "sdk" || slot.fault !== null || parentToolCallId !== undefined || !isSpineToolName(toolName)) return;
    await guardHook(pi, slot, ctx, { hook: "tool_execution_end", stage: "finish_tool_call" }, async () => {
      const session = await requireSession(slot);
      // Cancellation ends the sampling, not a confirmed Open/Next/Close.
      // Spawn only reserved slots; its children have not started yet.
      const succeeded = isError === false && (toolName !== "spine_spawn" || !ctx.signal?.aborted);
      const finished = await session.lifecycle.finishToolCall(toolCallId, succeeded, toolName);
      if (finished && !succeeded) {
        const receipt = session.pendingReceipt;
        if (receipt?.toolCallId === toolCallId && receipt.toolName === toolName) receipt.failed = true;
        if (toolName === "spine_spawn") await releaseReservation(slot);
      }
    });
  });
  pi.on("turn_end", async (event, ctx) => {
    if (slot.mode !== "sdk") return;
    const boundary = { hook: "turn_end", stage: "finish_sampling" };
    let arrivals: SpawnArrival[] = [];
    await guardHook(pi, slot, ctx, boundary, async () => {
      const session = await requireSession(slot);
      if (session !== slot.current) return;
      delete session.pendingReceipt;
      const commit = await session.lifecycle.finishTurn({
        message: event.message as PiAgentMessage,
        aborted: ctx.signal?.aborted === true,
      });
      if (session !== slot.current || commit === null || commit.type !== "committed") { await releaseReservation(slot); return; }
      const parentSignal = ctx.signal;
      const stopChildren = () => session.children.stop();
      parentSignal?.addEventListener("abort", stopChildren, { once: true });
      try {
        boundary.stage = "launch_children";
        launchChildren(pi, ctx, slot, session, commit.projection, getCompactionMode(), childInvocation);
        if (slot.fault !== null) return;
        if (parentSignal?.aborted) stopChildren();
        const commitInfo = {
          sessionId: ctx.sessionManager.getSessionId(),
          commit,
          entries: onSamplingCommitPublication || onSamplingCommit ? ctx.sessionManager.getBranch() : [],
        };
        boundary.stage = "sampling_commit_publication";
        const publication = await onSamplingCommitPublication?.(commitInfo);
        if (publication !== undefined) {
          if (publishCommitted === undefined) {
            throw new Error("Canonical committed publication requires an active Host owner boundary");
          }
          const rawRecord = commit.record;
          if (rawRecord.type !== "sampling_commit") {
            renderSpineTree(ctx, slot, await requireSession(slot));
            return;
          }
          const sampling = rawRecord.record;
          const operationId = [
            "spine.canonical",
            ctx.sessionManager.getSessionId(),
            sampling.commit_id.thread,
            sampling.epoch,
            sampling.commit_id.value,
          ].join(":");
          boundary.stage = "publish_committed";
          await publishCommitted({
            schema: "spine-tree-post-commit/v1",
            effectType: publication.effectType,
            receipt: {
              schema: "spine-tree-receipt/v1",
              receiptId: `receipt:${operationId}`,
              operationId,
              effectId: commit.transactionId,
              targetOwner: "spine.canonical",
              status: "committed",
              commitId: sampling.commit_id.value,
              ...(publication.binding === undefined ? {} : { binding: publication.binding }),
            },
            record: {
              schema: "spine.canonical.sampling-commit/v1",
              sessionId: ctx.sessionManager.getSessionId(),
              transactionId: commit.transactionId,
              record: sampling,
            },
            projection: commit.projection,
            ...(publication.binding === undefined ? {} : { binding: publication.binding }),
          });
        }
        boundary.stage = "sampling_commit_observer";
        await onSamplingCommit?.(commitInfo);
        boundary.stage = "render_tree";
        renderSpineTree(ctx, slot, await requireSession(slot));
        boundary.stage = "fork_join";
      } catch (cause) {
        stopChildren();
        throw cause;
      } finally {
        try {
          await joinChildren(session);
          if (slot.current === session && slot.fault === null) arrivals = drainArrivals(session);
        } finally {
          parentSignal?.removeEventListener("abort", stopChildren);
        }
      }
    });
    if (arrivals.length === 0) return;
    // The real Pi turn boundary persists the entire ordered result set before the next sampling.
    return {
      entries: [...(event.entries ?? []), ...arrivals.map((arrival) => {
        const message = arrivalMessage(arrival);
        return { type: "custom_message" as const, customType: message.customType,
          content: message.content as string, display: true, details: message.details };
      })],
      continue: ctx.signal?.aborted !== true && slot.fault === null,
    };
  });

  pi.on(
    "session_before_compact",
    async (
      event: SessionBeforeCompactEvent,
      ctx: ExtensionContext,
    ): Promise<{ cancel?: boolean; compaction?: CompactionResult } | undefined> => {
    if (slot.mode !== "sdk") return;
    let session: ActivePiSession;
    try {
      session = await requireSession(slot);
    } catch (cause) {
      faultAndAbort(pi, slot, ctx, { hook: "session_before_compact", stage: "require_session" }, cause);
      return { cancel: true };
    }
    // Compact requires every birth to have arrived; it runs again once they have.
    const pending = unarrivedBirths(session.latestContext.projection);
    if (pending.length > 0) {
      if (ctx.hasUI) ctx.ui.notify(`Spine compaction waits for spawned children ${formatBirths(pending)}`, "warning");
      return { cancel: true };
    }
    const compactionMode = getCompactionMode();
    const compact = compactor ?? (compactionMode === "host" ? leaveToHost : compactWithSpine);
    // A compactor may give later handlers another branch; the session is checked against Pi's.
    const { branchEntries } = event;
    const aborted = () => event.signal?.aborted === true;
    let result: SessionBeforeCompactResult | void;
    let retained: ReturnType<typeof retainedPiMessages>;
    try {
      const view = await compactionView(slot, session, event, ctx, compactionMode);
      if (aborted()) return { cancel: true };
      assertCurrentSession(slot, session);
      assertCompactionBranch(branchEntries, ctx);
      if (compactionMode === "host") foldPreparation(view);
      result = await compact(view, ctx);
      if (aborted() || result?.cancel === true) return { cancel: true };
      assertCurrentSession(slot, session);
      assertCompactionBranch(branchEntries, ctx);
      if (compactionMode === "host") return result ?? undefined;
      retained = retainedPiMessages(event);
    } catch (cause) {
      if (isPiCompactionHostAbort(event, cause)) return { cancel: true };
      notifyPiCompactionFailure(ctx, cause);
      return { cancel: true };
    }
    // Spine commits its own compaction before Pi stores it.
    const { compaction } = result as { compaction: CompactionResult };
    try {
      const replacementMessages: PiAgentMessage[] = [
        {
          role: "compactionSummary",
          summary: compaction.summary,
          tokensBefore: event.preparation.tokensBefore,
          timestamp: Date.now(),
        },
        ...retained.messages,
      ];
      const source = await session.lifecycle.sourceSnapshot();
      assertCurrentSession(slot, session);
      assertCompactionBranch(branchEntries, ctx);
      const barrier = buildCompactBarrier(source, replacementMessages.length);
      await session.lifecycle.compact(barrier, replacementMessages, [null, ...retained.entryIds]);
      if (slot.current !== session) return { cancel: true };
      // Only this signal identifies the operation. A delayed session_compact_failed
      // can belong to an earlier attempt that never reached Spine.
      const onAbort = () => {
        if (slot.pendingSpineCompaction !== expected) return;
        takePendingCompaction(slot);
        faultAndAbort(pi, slot, ctx, { hook: "session_before_compact", stage: "post_compact_abort" },
          new Error("Pi did not acknowledge the completed Spine compaction"));
      };
      const expected: PendingSpineCompaction = {
        summary: compaction.summary,
        firstKeptEntryId: retained.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
        removeAbortListener: () => event.signal.removeEventListener("abort", onAbort),
      };
      slot.pendingSpineCompaction = expected;
      renderSpineTree(ctx, slot, session);
      event.signal.addEventListener("abort", onAbort, { once: true });
      if (event.signal.aborted) {
        onAbort();
        return { cancel: true };
      }
      return { compaction };
    } catch (cause) {
      if (slot.current !== session) return { cancel: true };
      if (!takePendingCompaction(slot) && session.lifecycle.fault === null && isPiCompactionHostAbort(event, cause)) {
        return { cancel: true };
      }
      faultAndAbort(pi, slot, ctx, { hook: "session_before_compact", stage: "compact" }, cause);
      return { cancel: true };
    }
  });
  pi.on("session_compact", async (event: SessionCompactEvent, ctx: ExtensionContext) => {
    if (slot.mode !== "sdk") return;
    const compactionMode = getCompactionMode();
    if (compactionMode === "host") {
      await guardHook(pi, slot, ctx, { hook: "session_compact", stage: "commit_host_compaction" }, async () => {
        const session = await requireSession(slot);
        const branch = ctx.sessionManager.getBranch();
        const resolved = resolveHostCompactionBranch(branch);
        const before = resolved.branch.slice(0, resolved.compactionIndex);
        const { sources } = planPiBranch(ctx.sessionManager.getSessionId(), before, compactionMode);
        await session.lifecycle.observePersistedSources(sources);
        bindBranchEntries(session.bindings, sources);
        await session.lifecycle.previewContext();
        const source = await session.lifecycle.sourceSnapshot();
        assertCurrentSession(slot, session);
        const replacements = hostCompactionReplacements(session, before, sources, resolved.compactionEntry);
        const barrier = buildCompactBarrier(source, replacements.messages.length);
        await session.lifecycle.compact(barrier, replacements.messages, replacements.entryIds);
        if (resolved.compactionIndex + 1 < resolved.branch.length) {
          await observePersistedPiSources(session);
        }
        renderSpineTree(ctx, slot, session);
      });
      return;
    }
    const expected = takePendingCompaction(slot);
    if (expected !== null) {
      const mismatch = spineCompactionMismatch(expected, event, ctx.sessionManager.getBranch());
      if (mismatch !== null) {
        faultAndAbort(pi, slot, ctx, { hook: "session_compact", stage: "validate_interception" }, new Error(mismatch));
      }
      return;
    }
    if (slot.fault !== null) return;
    faultAndAbort(pi, slot, ctx, { hook: "session_compact", stage: "validate_interception" }, new Error("Pi native compaction completed without Spine interception"));
  });
}

/** `"host"`: Pi or a later extension compacts. */
const leaveToHost: Compactor = () => {};

/** Pi's own two lists hold the folded context, for whoever compacts from them. */
function foldPreparation({ event: { preparation }, messages }: CompactionView): void {
  const part = (name: FoldedMessage["part"]) =>
    messages.flatMap((item) => item.part === name ? [item.message] : []) as unknown as typeof preparation.messagesToSummarize;
  preparation.messagesToSummarize.splice(0, Infinity, ...part("history"));
  if (preparation.isSplitTurn) preparation.turnPrefixMessages.splice(0, Infinity, ...part("turnPrefix"));
}

/** `"spine"`: one summary of the whole folded context. */
async function compactWithSpine({ event, messages }: CompactionView, ctx: ExtensionContext): Promise<SessionBeforeCompactResult> {
  const model = ctx.model;
  if (model === undefined) throw new Error("Pi compaction requires an active model");
  const tools = currentPiToolDeclarations(event.branchEntries);
  const previous = event.preparation.previousSummary === undefined
    ? ""
    : `\n\nPrevious summary:\n${event.preparation.previousSummary}`;
  const response = await ctx.modelRegistry.complete(
    model,
    {
      ...(tools.length > 0 ? { tools } : {}),
      messages: [
        ...convertToLlm(messages.map((item) => item.message) as unknown as Parameters<typeof convertToLlm>[0]),
        {
          role: "user",
          content: [{
            type: "text",
            text: `Create a concise structured continuation summary for this session.${previous}`,
          }],
          timestamp: Date.now(),
        },
      ],
    },
    {
      maxTokens: model.maxTokens,
      signal: event.signal,
      cacheRetention: "none",
      sessionId: randomUUID(),
    },
  );
  if (event.signal?.aborted === true || response.stopReason === "aborted") {
    throw abortError("Pi compaction summarization aborted");
  }
  if (response.stopReason === "error") {
    const detail = typeof response.errorMessage === "string" ? response.errorMessage.trim() : "";
    throw new Error(detail.length > 0 ? detail : "Pi compaction model returned stopReason=error");
  }
  const summary = response.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
  if (summary.length === 0) throw new Error("Pi compaction model returned an empty summary");
  // Without a kept entry Pi records the compaction itself as the first kept entry: nothing before it is kept.
  const compaction = {
    summary,
    firstKeptEntryId: retainedPiMessages(event).firstKeptEntryId,
    tokensBefore: event.preparation.tokensBefore,
  } as CompactionResult;
  const usage = response.usage as CompactionResult["usage"];
  if (usage !== undefined) compaction.usage = usage;
  return { compaction };
}

type PiToolDeclaration = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

function currentPiToolDeclarations(branchEntries: readonly SessionEntry[]): PiToolDeclaration[] {
  const tools = new Map<string, PiToolDeclaration>();
  for (const entry of branchEntries) {
    for (const message of sessionEntryToContextMessages(entry)) {
      if (!isPiHostSystemMessage(message)) continue;
      const system = message as {
        toolsRemoved?: readonly { name: string }[];
        toolsAdded?: readonly PiToolDeclaration[];
      };
      for (const removed of system.toolsRemoved ?? []) tools.delete(removed.name);
      for (const added of system.toolsAdded ?? []) tools.set(added.name, added);
    }
  }
  return [...tools.values()];
}

/**
 * The raw messages a Spine compaction keeps after its summary. The summary covers the whole
 * model context, so a finished turn keeps nothing; an unfinished turn (tool calls running, a
 * failed response Pi retries) keeps its own messages from where it began, never earlier
 * than Pi's kept range, so the turn can go on. Older raw history would bring back nodes
 * that closed and folded.
 */
function retainedPiMessages(
  event: {
    branchEntries: readonly SessionEntry[];
    preparation: { firstKeptEntryId: string };
    willRetry?: boolean;
  },
): { messages: PiAgentMessage[]; entryIds: (string | null)[]; firstKeptEntryId: string | undefined } {
  const projection = buildSessionProjection([...event.branchEntries]);
  const entries = projection.entries.map((entry) => ({
    id: entry.sourceEntry.id,
    messages: entry.messages.filter((message) => !isPiHostSystemMessage(message)) as PiAgentMessage[],
  }));
  const kept = entries.findIndex((entry) => entry.id === event.preparation.firstKeptEntryId);
  if (kept < 0) throw new Error("Pi compaction first-kept entry is missing from the active branch");
  const none = { messages: [], entryIds: [], firstKeptEntryId: undefined };
  const last = entries.flatMap((entry) => entry.messages).at(-1);
  if (last === undefined || (event.willRetry !== true && finishedTurn(last))) return none;
  let turn = 0;
  entries.forEach((entry, index) => {
    if (entry.messages.some((message) => message.role === "user")) turn = index;
  });
  const start = Math.max(kept, turn);
  const messages: PiAgentMessage[] = [];
  const entryIds: (string | null)[] = [];
  for (const entry of entries.slice(start)) {
    for (const message of entry.messages) {
      messages.push(message);
      entryIds.push(entry.id);
    }
  }
  return { messages, entryIds, firstKeptEntryId: entries[start]?.id };
}

function finishedTurn(message: PiAgentMessage): boolean {
  if (message.role !== "assistant") return false;
  const reply = message as { stopReason?: string; content?: unknown };
  if (reply.stopReason === "error" || reply.stopReason === "toolUse") return false;
  return !(Array.isArray(reply.content) && reply.content.some((part) => (part as { type?: string }).type === "toolCall"));
}

function observePersistedPiSources(session: ActivePiSession): Promise<void> {
  return session.lifecycle.observePersistedSources(session.branch.read().sources);
}

function branchMessages(entries: readonly ProjectedSessionEntry[]) {
  const messages = new Map<string, PiAgentMessage[]>();
  for (const { sourceEntry, messages: visible } of entries) {
    messages.set(sourceEntry.id, visible.filter(m => !isPiHostSystemMessage(m)) as PiAgentMessage[]);
  }
  return messages;
}

// A pending Pi acknowledgement can leave the branch without a usable replay plan.
// Keep the current links until we have the full sequence of sources again.
function bindBranchEntries(bindings: PiSourceBindings, sources: readonly PiReplaySource[] | null): void {
  if (sources) bindings.assignEntryIds(sources.map(source => source.entryId));
}

// Pi structured-clones the hook input (e.g. Buffer becomes Uint8Array).
function matchesPiCopy(message: unknown, incoming: unknown): boolean {
  return isDeepStrictEqual(message, incoming) || isDeepStrictEqual(structuredClone(message), incoming);
}

function toolCalls(message: PiAgentMessage): PiToolCall[] {
  return message.role !== "assistant" || !Array.isArray(message.content) ? [] :
    message.content.filter((part): part is PiToolCall => part.type === "toolCall");
}

/**
 * The call each reply changed the tree with, by entry, as Pi's list has it, or undefined if a refused one looks the same.
 * Spine refused any other call of the reply, which wrote nothing.
 */
function committedCalls(entries: readonly ProjectedSessionEntry[]): Map<string, PiToolCall | undefined> {
  const calls = new Map<string, PiToolCall | undefined>();
  let reply: { id: string; before: string[]; now: PiToolCall[] } | undefined;
  for (const { sourceEntry: entry, messages: [message] } of entries) {
    const saved = entry.type === "message" ? entry.message as PiAgentMessage : undefined;
    if (saved?.role === "assistant") reply = { id: entry.id, before: callIds(saved), now: message ? toolCalls(message as PiAgentMessage) : [] };
    if (entry.type !== "custom" || entry.customType !== PI_ARCHIVE_ENTRY_TYPE) continue;
    const { record } = entry.data as PiSpineArchiveEntry;
    const execution = record.type === "sampling_commit" ? record.record.executions[0] : undefined;
    if (!execution || !reply) continue;
    const { id, before, now } = reply;
    const same = now.filter(call => call.name === `spine_${execution.operation.type}`);
    const named = same.filter(call => call.id === execution.origin.execution_ref);
    // A saved edit stays in its message, so there the one call with a new id is enough.
    const found = named.length > 0 ? named : same.filter(call => !before.includes(call.id));
    if (found.length > 0) calls.set(id, found.length === 1 ? found[0] : undefined);
  }
  return calls;
}

function callIds(message: PiAgentMessage): string[] {
  return message.role === "toolResult" ? [message.toolCallId] : toolCalls(message).map(call => call.id);
}

function messageKind(message: PiAgentMessage): string {
  return message.role === "custom" ? `custom:${message.customType}` : message.role;
}

/** What identifies a message, best first: Spine's id, a tool call id, being unchanged, or the little that is left. */
function messageKeys(message: PiAgentMessage): string[][] {
  const kind = messageKind(message);
  const id = messageId(message);
  const ids = id === undefined ? [] : [`id ${id}`];
  const at = `${kind} at ${message.timestamp}`;
  // Pi rebuilds the other roles from its own record, which cannot hold an id.
  const rebuiltByPi = message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult";
  return [
    ids,
    callIds(message).map(call => `${kind} call ${call}`),
    [`${at} ${sourceCharacterContent(message)}`],
    rebuiltByPi ? [at] : ids,
  ];
}

/** Where each key is found. A key that two messages share identifies neither. */
function indexKeys(messages: readonly string[][][]): Map<string, number> {
  const byKey = new Map<string, number>();
  messages.forEach((keys, index) => {
    for (const key of new Set(keys.flat())) byKey.set(key, byKey.has(key) ? -1 : index);
  });
  return byKey;
}

/** The index of the message that made each result's call, or -1. Some providers use a call id again in a later message. */
function indexCallers(messages: readonly PiAgentMessage[]): number[] {
  const last = new Map<string, number>();
  return messages.map((message, at) => {
    if (message.role === "toolResult") return last.get(message.toolCallId) ?? -1;
    callIds(message).forEach(id => last.set(id, at));
    return -1;
  });
}

/** The calls that one of Pi's messages made under one id, which can be two. */
interface KnownCalls {
  place: number;
  calls: PiToolCall[];
}

/**
 * Which of Pi's calls each call of a request is, by message. Its result tells, even under a new id. Without a result, an
 * id tells if only one of Pi's messages used it. Nothing else does: not the place, nor the message the call is in.
 */
function traceCalls(
  known: readonly PiAgentMessage[],
  incoming: readonly PiAgentMessage[],
  places: readonly number[],
): (KnownCalls | undefined)[][] {
  const made = known.map((message, place) => {
    const ids = new Map<string, KnownCalls>();
    for (const call of toolCalls(message)) ids.set(call.id, { place, calls: [...ids.get(call.id)?.calls ?? [], call] });
    return ids;
  });
  const byId = new Map<string, KnownCalls | undefined>();
  for (const ids of made) ids.forEach((calls, id) => byId.set(id, byId.has(id) ? undefined : calls));
  const knownCallers = indexCallers(known);
  const answered = new Map<string, KnownCalls | undefined>();
  indexCallers(incoming).forEach((caller, at) => {
    if (caller < 0) return;
    const [id] = callIds(incoming[at]!);
    const result = known[places[at]!];
    const calls = result && made[knownCallers[places[at]!]!]?.get(callIds(result)[0]!);
    const key = `${caller} ${id}`;
    answered.set(key, answered.has(key) && answered.get(key) !== calls ? undefined : calls);
  });
  const traced = incoming.map((message, at) => toolCalls(message).map(({ id }) =>
    answered.has(`${at} ${id}`) ? answered.get(`${at} ${id}`) : byId.get(id)));
  // More calls than Pi made cannot all be Pi's.
  const claims = new Map<KnownCalls | undefined, number>();
  for (const calls of traced.flat()) claims.set(calls, (claims.get(calls) ?? 0) + 1);
  return traced.map(list => list.map(calls => calls && claims.get(calls)! > calls.calls.length ? undefined : calls));
}

/** The index in Pi's list of each incoming message, or -1, and which of Pi's calls it has. */
function matchMessages(known: readonly PiAgentMessage[], incoming: readonly PiAgentMessage[]) {
  const keys = incoming.map(messageKeys);
  const knownKeys = known.map(messageKeys);
  const byKey = indexKeys(knownKeys);
  const again = indexKeys(keys);
  const places = incoming.map(() => -1);
  const taken = new Set([-1]);
  // One kind of key at a time for the whole request, so a weak match takes no message that a better one names.
  for (let kind = 0; kind < 4; kind += 1) {
    keys.forEach((kinds, at) => {
      if (places[at]! >= 0) return;
      // Parts of a split message can share its id. The call id tells which part is the call.
      const usable = kinds[kind]!.filter(key => kind > 0 || again.get(key) === at);
      places[at] = usable.map(key => byKey.get(key) ?? -1).find(index => !taken.has(index)) ?? -1;
      taken.add(places[at]!);
    });
  }
  const calls = traceCalls(known, incoming, places);
  // A message stands for one of Pi's only if all its calls are known to be from there. A result goes with its call.
  calls.forEach((list, at) => {
    if (list.some(call => call?.place !== places[at])) places[at] = -1;
  });
  indexCallers(incoming).forEach((caller, at) => {
    if (caller >= 0 && places[caller]! < 0) places[at] = -1;
  });
  // Folding can use weaker evidence (including a call id alone). Placement
  // of an instruction requires the unique saved message id or an unchanged,
  // unambiguous assistant message from an older session.
  function canAnchor(place: number): boolean {
    if (place < 0) return false;
    const at = places.indexOf(place);
    if (at < 0) return false;
    const unique = (key: string) => byKey.get(key) === place && again.get(key) === at;
    if (keys[at]![0]!.some(unique)) return true;
    return keys[at]![2]!.some(unique) && matchesPiCopy(known[place], incoming[at]);
  }
  return { places, calls, canAnchor };
}

/** What a request sends, and why Spine could not fold it, if it could not. */
interface MaterializedRequest {
  messages: PiAgentMessage[];
  anchor?: ScopeAnchor | undefined;
  unfolded: string | null;
}

/** Fold the messages earlier handlers left, not the branch, so nothing they removed comes back. */
function foldEditedRequest(
  published: PublishedContext,
  bindings: PiSourceBindings,
  entries: readonly ProjectedSessionEntry[],
  sources: readonly PiReplaySource[],
  incoming: readonly PiAgentMessage[],
): MaterializedRequest {
  const projected = branchMessages(entries);
  const known = entries.flatMap(({ sourceEntry: { id } }, pos) =>
    projected.get(id)!.map((message, slot) => ({ id, pos, slot, message })));
  const { places, calls, canAnchor } = matchMessages(known.map(item => item.message), incoming);
  // A call that changed the tree and is gone while an unknown one is there can be the same call, rewritten or moved.
  // Then nothing may repeat what it said, so this request opens no new fold.
  const committed = committedCalls(entries);
  const now = new Map<string, PiToolCall>();
  let unknown = false;
  incoming.forEach((message, at) => toolCalls(message).forEach((call, i) => {
    if (!(CONTROL_TOOLS as readonly string[]).includes(call.name)) return;
    const from = calls[at]![i];
    const same = from?.calls.filter(({ name }) => name === call.name) ?? [];
    const id = known[from?.place ?? -1]?.id ?? "";
    if (same.length !== 1) unknown = true;
    else if (same[0] === committed.get(id)) now.set(id, call);
  }));
  const rewritten = new Set(unknown ? [...committed.keys()].filter(id => !now.has(id)) : []);
  const publication = rewritten.size === 0 ? published : bindings.withoutFolds(published);

  const projectedMessages = new Map(entries.map(entry => [entry.sourceEntry.id, [] as PiAgentMessage[]]));
  const own: { after: number; message: PiAgentMessage }[] = [];
  let after = -1;
  incoming.forEach((message, at) => {
    const source = known[places[at]!];
    if (source === undefined) {
      own.push({ after, message: withoutSpineFields(message) });
      return;
    }
    after = source.pos;
    projectedMessages.get(source.id)![source.slot] = message;
  });
  // Reasoning is only valid behind the prefix it was sampled behind, and nothing says which one an unknown message had.
  withoutAnyReasoning(own.map(item => item.message)).forEach((message, i) => { own[i]!.message = message; });
  own.sort((a, b) => a.after - b.after);

  const currentCalls = new Map([...committed, ...now]);
  const cells = materializeWithEdits(publication, bindings, entries, sources, projectedMessages, currentCalls)
    .filter(({ writtenBy }) => !rewritten.has(writtenBy?.entryId ?? ""));
  // Without its entry, a source renders from Spine's own copy, which lacks the edit.
  if (cells.some(({ origin }) => origin.type === "unlinked" || (origin.type === "entry" && !projected.has(origin.entryId))) &&
    !matchesPiCopy(projected, projectedMessages)) {
    return {
      messages: withoutAnyReasoning(incoming.map(withoutSpineFields)),
      unfolded: "an extension changed messages, and this older session does not record which entries they are.",
    };
  }
  const locate = indexCompactionSources(sources, entries, cells, publication.projection);
  const messages: PiAgentMessage[] = [];
  let next = 0;
  let pos = -1;
  for (const cell of cells) {
    pos = Math.max(pos, locate(cell, pos)?.pos ?? pos);
    while (next < own.length && own[next]!.after < pos) messages.push(own[next++]!.message);
    messages.push(cell.message);
  }
  while (next < own.length) messages.push(own[next++]!.message);
  return rewritten.size === 0 ? {
    messages, unfolded: null,
    anchor: scopeAnchor(published.projection, sources, cells, currentCalls, id => canAnchor(known.findIndex(item => item.id === id))),
  } : {
    messages: withoutAnyReasoning(messages),
    unfolded: "an extension rewrote a Spine call, and Spine cannot tell which one it was.",
  };
}

/** Spine repeats what its calls say. It says it as the call is now, after edits by Pi or by an earlier handler. */
function materializeWithEdits(
  context: PublishedContext,
  bindings: PiSourceBindings,
  entries: readonly ProjectedSessionEntry[],
  sources: readonly PiReplaySource[],
  projectedMessages: ReadonlyMap<string, readonly PiAgentMessage[]>,
  // A call dropped from this request leaves the text as Pi has it, and one dropped from Pi's list as it is here.
  calls: ReadonlyMap<string, PiToolCall | undefined> = committedCalls(entries),
): MaterializedPiContextCell[] {
  const entryAt = new Map(sources.map(({ boundary, entryId }) => [boundary, entryId]));
  const nodes = new Map(context.projection.nodes.map(node => [node.id.join("."), node]));
  const births = new Map<string, number>();
  return materializePiContextCells(context, bindings, { projectedMessages }).map(cell => {
    const { origin, message } = cell;
    if (origin.type !== "projection" && origin.type !== "retained") return cell;
    let writtenBy = origin.type === "retained" ? origin.writtenBy : undefined;
    if (origin.type === "projection") {
      // What a call wrote starts at that call.
      const entryId = entryAt.get(projectedSpan(origin.item, nodes)?.start ?? -1);
      if (entryId) {
        const task = births.get(entryId) ?? 0;
        writtenBy = { entryId, task };
        if ("MemorySlot" in origin.item && "Birth" in origin.item.MemorySlot) births.set(entryId, task + 1);
      }
    }
    const content = projectedText(message, calls.get(writtenBy?.entryId ?? ""), writtenBy?.task ?? 0);
    return content === undefined ? { ...cell, writtenBy } : { ...cell, writtenBy, message: { ...message, content } as PiAgentMessage };
  });
}

function materializeFromBranch(
  published: PublishedContext,
  bindings: PiSourceBindings,
  { entries, sources }: ReturnType<LivePiBranch["forProjection"]>,
  request: ContextEvent | null,
): MaterializedRequest {
  const projection = buildSessionProjection(entries as SessionEntry[]);
  bindBranchEntries(bindings, sources);
  if (request) {
    const expected = projection.messages.filter(message => !isPiHostSystemMessage(message));
    const incoming = request.messages;
    if (incoming.length !== expected.length || expected.some((message, i) => !matchesPiCopy(message, incoming[i]))) {
      return foldEditedRequest(published, bindings, projection.entries, sources ?? [], incoming as PiAgentMessage[]);
    }
  }
  const calls = committedCalls(projection.entries);
  const cells = materializeWithEdits(published, bindings, projection.entries, sources ?? [], branchMessages(projection.entries), calls);
  return {
    messages: cells.map(cell => cell.message),
    unfolded: null,
    anchor: request && sources ? scopeAnchor(published.projection, sources, cells, calls) : undefined,
  };
}

async function initializeSession(
  pi: ExtensionAPI,
  slot: MutableSessionSlot,
  ctx: ExtensionContext,
  runtimeFactory: PiExtensionRuntimeFactory,
  compactionMode: PiCompactionOwnership,
  onSessionReady?: CreatePiExtensionOptions["onSessionReady"],
): Promise<ActivePiSession> {
  const sessionId = ctx.sessionManager.getSessionId();
  const { plan, live } = LivePiBranch.open(ctx.sessionManager, compactionMode);
  let runtime: NodeSpineRuntime | null = null;
  let runtimeThread: string | null = null;
  let latestContext: PublishedContext | null = null;

  try {
    const recovered = await recoverPiSession({
      plan,
      runtimeFactory(thread) {
        runtimeThread = thread;
        runtime = runtimeFactory.create(thread);
        return runtime.client;
      },
      async adapterFactory(client, bindings) {
        const adapter = await createPiSpineAdapter({
          enabled: true,
          runtime: client,
          host: {
            async claimOwnership(claim) {
              if (claim.context !== "exclusive-final" || claim.compaction !== "exclusive") {
                throw new Error("Pi Spine received an invalid ownership claim");
              }
            },
            async appendCustomEntry(type, entry) {
              pi.appendEntry(type, entry);
            },
            async materializeContext(context) {
              return materializeFromBranch(context, bindings, live.forProjection(), null).messages;
            },
            async replaceContext({ transactionId, contextPlan, projection }) {
              // Commit observers see the SDK objects. Keep a private snapshot of the plan
              // and tree, not the messages that each request rebuilds from its branch.
              const installed = structuredClone({ transactionId, contextPlan, projection });
              if (latestContext === null) {
                latestContext = installed;
              } else {
                Object.assign(latestContext, installed);
              }
            },
          },
        });
        if (adapter === null) {
          throw new Error("Pi Spine adapter unexpectedly disabled");
        }
        return adapter;
      },
    });
    if (runtime === null || latestContext === null) {
      throw new Error("Pi Spine recovery did not install runtime context");
    }
    const initialContext: PublishedContext = latestContext;
    const active: ActivePiSession = {
      lifecycle: new PiSamplingLifecycle(recovered.adapter, recovered.bindings, recovered.source, {
        contextReady: true,
      }),
      runtime,
      children: new SpawnChildren((arrival) => {
        active.arrivalBuffer.set(arrival.producer.join("."), arrival);
      }),
      arrivalBuffer: new Map(),
      arrivalOrder: [],
      startedBirths: new Set(),
      latestContext: initialContext,
      branch: live,
      bindings: recovered.bindings,
    };
    if (onSessionReady && runtimeThread !== null) {
      await onSessionReady({
        sessionId,
        thread: runtimeThread,
        epoch: recovered.source.epoch,
        scopeCursor: [...initialContext.projection.cursor],
        runtime,
        entries: ctx.sessionManager.getBranch(),
      });
    }
    return active;
  } catch (cause) {
    (runtime as NodeSpineRuntime | null)?.dispose();
    throw cause;
  }
}

function childRuntimeFlags(ctx: ExtensionContext): string[] {
  const flags: string[] = [];
  const model = ctx.model;
  if (model !== undefined) {
    flags.push("--provider", model.provider, "--model", model.id);
  }
  if (ctx.thinkingLevel !== undefined) {
    flags.push("--thinking", ctx.thinkingLevel);
  }
  return flags;
}

/** Suppress the optional SDK Spawn advice, never the same words inside a task or peer name. */
function childAssignment(task: SpawnTask, peers: readonly SpawnTask[], canSpawn: boolean): string {
  const assignment = spineChildAssignmentText(task, peers);
  if (canSpawn) return assignment;
  const advice = " Use spine_spawn only when this assignment itself has two or more independent parallel sub-assignments.";
  const index = assignment.lastIndexOf(advice, assignment.length - task.prompt.length - advice.length);
  return index < 0 ? assignment : assignment.slice(0, index) + assignment.slice(index + advice.length);
}

/** One attempt of one child: a fresh session from the birth prefix, or the same session continued. */
async function executePiChild(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  scope: ChildSessionScope,
  birth: ChildBirthRef,
  prefix: readonly unknown[] | null,
  peers: readonly SpawnTask[],
  task: SpawnTask,
  child: SpawnChildContext,
  sessionIds: Map<number, string>,
  compactionMode: PiCompactionOwnership,
  budgetFlag: string,
  canSpawn: boolean,
  childInvocation?: PiChildInvocationFactory,
): Promise<SpawnChildTerminal> {
  const producer = child.producer.join(".");
  const destPath = childSessionPath(scope, birth, child.attempt);
  let sessionId: string;
  let prompt: string;
  const assignment = childAssignment(task, peers, canSpawn);
  if (child.mode === "initial" || child.mode === "retry") {
    if (prefix === null) throw new Error(`Pi Spawn child ${producer} has no birth context to start from`);
    sessionId = await writeChildPrefixSession({
      cwd: ctx.cwd,
      destPath,
      entries: prefix,
      birth: child.producer,
      ...(scope.parentSessionFile === undefined ? {} : { parentSession: scope.parentSessionFile }),
    });
    sessionIds.set(child.attempt, sessionId);
    prompt = assignment;
  } else {
    try {
      const inspection = await inspectChildSession({
        cwd: ctx.cwd,
        destPath,
        expectedId: sessionIds.get(child.attempt) ?? await readChildSessionIdentity(destPath),
        assignment,
        compactionMode,
      });
      sessionId = inspection.id;
      prompt = inspection.assignmentPresent
        ? buildChildContinuation(child.guidance)
        : buildChildContinuation(child.guidance, assignment);
    } catch (cause) {
      const diagnostic = cause instanceof Error ? cause.message : String(cause);
      return {
        outcome: "errored",
        diagnostic,
        executionRef: `${producer}:attempt-${child.attempt}:missing-session`,
        recovery: { continueable: false, reason: diagnostic },
      };
    }
  }
  const activeExtensionPath = resolveActiveExtensionPath(pi);
  const defaultExtensionPath = activeExtensionPath ?? EXTENSION_MODULE_PATH;
  const invocation: PiChildInvocation = childInvocation === undefined
    ? piInvocation()
    : await childInvocation({
      producer,
      attempt: child.attempt,
      mode: child.mode,
      sessionId,
      sessionPath: destPath,
      assignment,
      task,
    });
  if (typeof invocation.command !== "string" || invocation.command.length === 0) {
    throw new Error("Pi Spawn child invocation requires a command");
  }
  const invocationArgs = invocation.args ?? [];
  const rawExtensionPaths = invocation.extensionPaths ?? [defaultExtensionPath];
  if (rawExtensionPaths.some((path) => typeof path !== "string" || path.length === 0)) {
    throw new Error("Pi Spawn child invocation extension paths must be non-empty strings");
  }
  const extraExtensionPaths = filterChildExtensionPaths(rawExtensionPaths, invocationArgs);
  const canonicalDefaultModule = canonicalizeExtensionPath(EXTENSION_MODULE_PATH);
  const usesCanonicalModule = [
    ...extractCliExtensionPaths(invocationArgs),
    ...rawExtensionPaths,
  ].some((path) => canonicalizeExtensionPath(path) === canonicalDefaultModule);
  const childCompactionArgs = compactionMode === "host" && usesCanonicalModule
    ? [`--${CHILD_COMPACTION_FLAG}=host`]
    : [];
  const tools = pi.getActiveTools().filter(name => canSpawn || name !== "spine_spawn");
  if (child.signal.aborted) return { outcome: "aborted", diagnostic: "child cancelled before invocation" };
  const result = await pi.exec(
    invocation.command,
    [
      ...invocationArgs,
      "--mode",
      "json",
      "-p",
      "--session",
      destPath,
      ...extraExtensionPaths.flatMap((path) => ["--extension", path]),
      `--${CHILD_FLAG}=true`,
      `--${PARENT_PID_FLAG}=${process.pid}`,
      budgetFlag,
      ...childCompactionArgs,
      // Never add tools to the parent's active set.
      ...(tools.length === 0 ? ["--no-tools"] : ["--tools", tools.join(",")]),
      ...childRuntimeFlags(ctx),
      prompt,
    ],
    { cwd: ctx.cwd, signal: child.signal },
  );
  const executionRef = `${producer}:attempt-${child.attempt}:${sessionId}`;
  // The child's own session is its result record, the same one recovery reads.
  const { open, terminal: end } = readChildState(destPath);
  // pi.exec kills the child only through child.signal: a cancelled child that had not ended is aborted.
  if (child.signal.aborted && end?.outcome !== "completed") return { outcome: "aborted", executionRef };
  const terminal: SpawnChildTerminal = end ?? {
    outcome: "errored",
    diagnostic: open > 0
      ? `Pi Spawn child exited while ${open} of its own children had not arrived`
      : "Pi Spawn child exited without a final reply",
  };
  if (result.code === 0) return { ...terminal, executionRef };
  // A failed exit says why; a completed child keeps its memory.
  const stderr = result.stderr.trim();
  const exit = stderr.length > 0 ? stderr : `Pi child exited with code ${result.code}`;
  return { ...terminal, diagnostic: terminal.diagnostic === undefined ? exit : `${terminal.diagnostic}; ${exit}`, executionRef };
}

const CONTROL_TOOLS = ["spine_open", "spine_close", "spine_next", "spine_spawn"] as const;

function controlToolAdmission(
  slot: MutableSessionSlot,
  ctx: ExtensionContext,
  toolCallId: string,
  toolName: SpineToolName,
  input: Record<string, unknown>,
): { block: true; reason: string } | undefined {
  if (toolName === "spine_spawn" && !slot.spawnEnabled) {
    return { block: true, reason: "spine_spawn is disabled (enableSpawn: false)" };
  }
  operationFromPiToolCall(toolName, input);
  const fault = slot.fault ?? slot.current?.lifecycle.fault ?? null;
  if (fault !== null) {
    const detail = fault instanceof Error ? fault.message : String(fault);
    return { block: true, reason: `Spine durability is faulted: ${detail}` };
  }
  if (slot.current === null) return undefined;
  const { sources } = slot.current.branch.read();
  const reason = slot.current.lifecycle.responseRefusal(toolCallId, toolName, sources) ?? spineToolRefusal(
    slot.current.latestContext.projection,
    toolName,
    enteredArrivals(sources),
    (ctx.sessionManager.getHeader() as { birth?: number[] } | null)?.birth ?? null,
    slot.current.lifecycle.responseCalls,
  );
  return reason === null ? undefined : { block: true, reason };
}

function childScope(ctx: ExtensionContext): ChildSessionScope {
  const parentSessionFile = ctx.sessionManager.getSessionFile();
  return {
    parentSessionId: ctx.sessionManager.getSessionId(),
    ...(parentSessionFile === undefined ? {} : { parentSessionFile }),
  };
}

async function releaseReservation(slot: MutableSessionSlot): Promise<void> {
  const slots = slot.reserved;
  delete slot.reserved;
  if (slots) await slot.budget!.release(slots);
}

async function joinChildren(session: ActivePiSession, signal?: AbortSignal): Promise<void> {
  const abort = () => session.children.stop();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    if (signal?.aborted) abort();
    while (session.children.running > 0) await session.children.next();
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

function drainArrivals(session: ActivePiSession): SpawnArrival[] {
  const results = session.arrivalOrder.flatMap(key => {
    const result = session.arrivalBuffer.get(key);
    if (!result) return [];
    session.arrivalBuffer.delete(key);
    return [result];
  });
  return results;
}

function birthsToStart(session: ActivePiSession, projection: SpineProjection) {
  const pending = unarrivedBirths(projection);
  if (pending.length === 0) return [];
  return childBirths(pending, session.branch.read().sources);
}

/** Starts the children whose births this commit made; the sampling prefix is their fixed birth context. */
function launchChildren(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  slot: MutableSessionSlot,
  session: ActivePiSession,
  projection: SpineProjection,
  compactionMode: PiCompactionOwnership,
  childInvocation?: PiChildInvocationFactory,
): void {
  const births = birthsToStart(session, projection).filter(birth => !session.startedBirths.has(birth.producer.join(".")));
  const reserved = slot.reserved;
  delete slot.reserved;
  const budget = slot.budget!;
  if (births.length === 0) { if (reserved) void budget.release(reserved).catch(error => console.error("Spine Spawn slot release failed", error)); return; }
  if (!reserved || reserved.length !== births.length) throw new Error("Spine Spawn committed without matching reserved slots");
  session.arrivalOrder = births.map(birth => birth.producer.join("."));
  for (const key of session.arrivalOrder) session.startedBirths.add(key);
  const slots = new Map(session.arrivalOrder.map((key, index) => [key, reserved[index]!]));
  const leaf = slot.samplingLeaf;
  let prefix: SessionEntry[] | undefined;
  const scope = childScope(ctx);
  const refs = new Map(births.map((birth) => [birth.producer.join("."), birth]));
  const recovery = spawnRecoveryPolicy(ctx, pi);
  function recordStatus(producer: readonly number[], status: "starting" | SpawnArrival["outcome"] | "cleanup_error", diagnostic?: string): void {
    if (slot.current !== session || slot.fault !== null) return;
    const manager = ctx.sessionManager;
    const snapshot = captureStatusAppend(manager);
    const { previous } = snapshot;
    const data = { producer, status, diagnostic };
    try {
      pi.appendEntry(SPAWN_STATUS, data);
    } catch (cause) {
      // Pi 1.1 advances its leaf before the synchronous write. Even on abort
      // Pi commits other extensions' turn drafts, so rewind their parent too.
      // Do not append a fault or arrivals here: recovery reads the child logs.
      slot.fault = new Error(`Spine Spawn status not persisted: ${status}`, { cause });
      console.error("Spine Spawn status not persisted", status, cause);
      try { isolateStatusFragment(manager, snapshot, SPAWN_STATUS, data); }
      catch (error) {
        requirePiReopen(manager);
        const message = "Spine Spawn could not isolate the failed status append; reopen the Pi session from disk";
        slot.fault = new UnsafePiBranchError(message, { cause: slot.fault });
        console.error(message, error);
      }
      // Rewinding leaves our payload in Pi's tree by reference, even across
      // /reload. Mark it so /tree can't select that missing parent later.
      Object.assign(data, { unpersisted: true });
      if (previous != null && "branch" in manager && typeof manager.branch === "function") {
        try { manager.branch(previous); }
        catch (error) { console.error("Spine Spawn could not restore the Pi leaf", error); }
      }
      session.children.stop();
      abortAndNotify(slot, ctx);
    }
  }

  session.children.launch(births, async (birth, peers, signal) => {
    const ref = refs.get(birth.producer.join("."))!;
    const sessionIds = new Map<number, string>();
    const reservation = slots.get(birth.producer.join("."))!;
    try {
      recordStatus(birth.producer, "starting");
      if (slot.fault !== null) return toArrival(birth.producer, { outcome: "aborted" }, true);
      const arrival = await runSpawnChild({
        producer: birth.producer,
        task: birth.task,
        signal,
        ...(recovery === undefined ? {} : { recovery }),
        executor: {
          async execute(task, child) {
            await budget.clearOwner(reservation);
            if (child.signal.aborted) return { outcome: "aborted", diagnostic: "child cancelled before invocation" };
            prefix ??= leaf === null ? [] : ctx.sessionManager.getBranch(leaf);
            if (leaf !== null && prefix.at(-1)?.id !== leaf) throw new Error("Pi Spawn birth context is unavailable");
            return executePiChild(pi, ctx, scope, ref, prefix, peers, task, child, sessionIds, compactionMode,
              budget.childFlag(reservation), budget.depth + 1 < budget.limits.maxDepth, childInvocation);
          },
        },
      }).catch(cause => toArrival(birth.producer, {
        outcome: "errored", diagnostic: cause instanceof Error ? cause.message : String(cause),
      }, signal.aborted));
      recordStatus(birth.producer, arrival.outcome);
      return arrival;
    } finally {
      try { await budget.release([reservation]); }
      catch (cause) {
        const diagnostic = cause instanceof Error ? cause.message : String(cause);
        recordStatus(birth.producer, "cleanup_error", diagnostic);
        console.error("Spine Spawn slot release failed", diagnostic);
      }
    }
  });
}

/** Register missing arrivals for Join without re-executing children or waking the parent. */
function recoverChildren(ctx: ExtensionContext, session: ActivePiSession): void {
  const births = birthsToStart(session, session.latestContext.projection);
  if (births.length === 0) return;
  const scope = childScope(ctx);
  session.arrivalOrder = births.map(birth => birth.producer.join("."));
  for (const key of session.arrivalOrder) session.startedBirths.add(key);
  for (const birth of births) {
    session.children.start(birth, async () => {
      // A recorded terminal wins. For a rejected read, SpawnChildren honors
      // concurrent cancellation and keeps the read error as the diagnostic.
      const latest = await latestChildSession(scope, birth);
      const terminal = latest === null ? null : readChildState(latest.path).terminal;
      return toArrival(birth.producer, terminal ?? {
        outcome: "aborted", diagnostic: "the parent session restarted before this child returned; inspect existing effects before retrying",
      });
    }, () => false);
  }
}

/** Admits each producer at most once: an arrival goes only to the session that bore it, while unarrived. */
function deliverArrival(
  pi: ExtensionAPI,
  slot: MutableSessionSlot,
  session: ActivePiSession,
  arrival: SpawnArrival,
  wake: boolean,
): void {
  if (slot.current !== session) return;
  const key = arrival.producer.join(".");
  if (!unarrivedBirths(session.latestContext.projection).some((birth) => birth.producer.join(".") === key)) return;
  pi.sendMessage(arrivalMessage(arrival), { deliverAs: "steer", triggerTurn: wake });
}

function assertCurrentSession(slot: MutableSessionSlot, session: ActivePiSession): void {
  if (slot.current !== session) throw new Error("Pi Spine session changed while preparing context");
  const fault = slot.fault ?? session.lifecycle.fault;
  if (fault !== null) throw new Error("Pi Spine extension is faulted", { cause: fault });
}

function assertCompactionBranch(branchEntries: readonly SessionEntry[], ctx: ExtensionContext): void {
  // A manual summary can await the provider while an idle custom message is
  // persisted. Cancel before the compact barrier rather than swallowing its tail.
  const branch = ctx.sessionManager.getBranch();
  if (branch.at(-1)?.id !== branchEntries.at(-1)?.id) {
    throw abortError("Pi session changed during compaction; no compact was committed");
  }
}

async function requireSession(slot: MutableSessionSlot): Promise<ActivePiSession> {
  if (slot.fault !== null) throw new Error("Pi Spine extension is faulted", { cause: slot.fault });
  if (slot.current !== null) return slot.current;
  if (slot.initialization !== null) return slot.initialization;
  throw new Error("Pi Spine session is not initialized");
}

async function beginSessionInitialization(
  slot: MutableSessionSlot,
  initialize: () => Promise<ActivePiSession>,
): Promise<ActivePiSession | undefined> {
  releaseSession(slot);
  const generation = slot.generation;
  slot.fault = null;
  slot.notified = false;
  const pending = initialize();
  slot.initialization = pending;
  try {
    const session = await pending;
    if (slot.generation !== generation) {
      session.runtime.dispose();
      return;
    }
    slot.current = session;
    slot.initialization = null;
    return session;
  } catch (cause) {
    if (slot.generation !== generation) return;
    slot.initialization = null;
    throw cause;
  }
}

interface PiHookBoundary {
  hook: string;
  stage: string;
}

async function guardHook(
  pi: ExtensionAPI,
  slot: MutableSessionSlot,
  ctx: ExtensionContext,
  boundary: PiHookBoundary,
  operation: () => Promise<void>,
): Promise<void> {
  try {
    await operation();
  } catch (cause) {
    faultAndAbort(pi, slot, ctx, boundary, cause);
  }
}

/** Diagnostic only: never archive payloads, model context, or arbitrary error properties. */
function faultErrors(cause: unknown): { name: string; code?: string; message: string }[] {
  const errors: { name: string; code?: string; message: string }[] = [];
  for (let depth = 0; depth < 4 && cause !== undefined; depth += 1) {
    const code = cause instanceof Error && "code" in cause && typeof cause.code === "string"
      ? cause.code.slice(0, 128) : undefined;
    errors.push({
      name: cause instanceof Error ? cause.name.slice(0, 128) : "NonErrorThrow",
      ...(code === undefined ? {} : { code }),
      message: (cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "Non-Error thrown value").slice(0, 2048),
    });
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return errors;
}

function faultAndAbort(
  pi: ExtensionAPI,
  slot: MutableSessionSlot,
  ctx: ExtensionContext,
  boundary: PiHookBoundary,
  cause: unknown,
): void {
  const firstFault = slot.fault === null;
  slot.fault ??= cause;
  if (firstFault && cause instanceof UnsafePiBranchError) {
    // A diagnostic appended here would itself descend from the broken chain.
    console.error(cause.message);
  } else if (firstFault) {
    const diagnostic = {
      schema: "spine.fault/v1",
      ...boundary,
      timestamp: Date.now(),
      errors: faultErrors(cause),
    };
    try {
      const projection = slot.current?.latestContext.projection;
      pi.appendEntry("spine.fault.v1", {
        ...diagnostic,
        sessionId: ctx.sessionManager.getSessionId(),
        transactionId: slot.current?.latestContext.transactionId ?? null,
        ...(projection === undefined ? {} : {
          cursor: [...projection.cursor],
          lastBoundary: projection.last_boundary,
        }),
      });
    } catch (persistenceError) {
      // Keep the original latch and cancellation even when the session store fails.
      console.error(JSON.stringify({ ...diagnostic, persistenceErrors: faultErrors(persistenceError) }));
    }
  }
  abortAndNotify(slot, ctx);
}

function abortAndNotify(slot: MutableSessionSlot, ctx: ExtensionContext): void {
  ctx.abort();
  if (!slot.notified && ctx.hasUI) {
    slot.notified = true;
    const message = slot.fault instanceof UnsafePiBranchError
      ? slot.fault.message : "Spine faulted; current Pi operation aborted";
    ctx.ui.notify(message, "error");
  }
}

function isPiCompactionHostAbort(event: SessionBeforeCompactEvent, cause: unknown): boolean {
  return event.signal?.aborted === true || isAbortError(cause);
}

function notifyPiCompactionFailure(ctx: ExtensionContext, cause: unknown): void {
  const message = cause instanceof Error && cause.message.trim() !== ""
    ? cause.message
    : "Pi compaction failed";
  ctx.ui.notify(message, "error");
}

// Pi catches session_start errors and handles SIGTERM asynchronously. Neither
// stops a rejected private child from starting its first request.
function rejectChildAdmission(diagnostic: string): never {
  try {
    writeSync(2, `Spine Spawn admission failed: ${diagnostic}\n`);
  } finally {
    process.exit(1);
  }
}

// Once running, let Pi stop tracked tools and abort the turn via session_shutdown.
function endOrphanedChild(): void {
  process.kill(process.pid, "SIGTERM");
  setTimeout(() => process.exit(1), ORPHAN_EXIT_GRACE_MS).unref();
}

function isAbortError(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && "name" in cause && cause.name === "AbortError";
}

function abortError(message: string): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function disposeCurrent(slot: MutableSessionSlot): void {
  slot.current?.children.dispose();
  slot.current?.runtime.dispose();
  slot.current = null;
}

function admittedToolResult(
  slot: MutableSessionSlot, toolCallId: string, toolName: SpineToolName, input: Record<string, unknown>,
) {
  const session = slot.current;
  if (!session) throw new Error("a Spine tool ran before its session published a context");
  const tasks = toolName === "spine_spawn" ? decodeSpawnTasks(input) : undefined;
  // AgentSession replaces ALL system messages after context_with_system
  // when an extension forces a prompt. If the mode changes later, projectScope
  // adjusts only the request copy, never the stored receipt.
  const text = tasks
    ? `Spine Spawn accepted ${tasks.length} tasks. This continuation waits for all results before resuming.`
    : spineToolResult(session.latestContext.projection, toolName, input,
        session.promptOptions?.forceSystemPrompt === undefined ? "" : session.runtime.nodePrompt());
  session.pendingReceipt = { toolCallId, toolName, text, failed: false };
  return { content: [{ type: "text" as const, text }], details: tasks ? spawnAcceptedDetails(tasks) : { staged: true } };
}

/** Native providers may only send the text, not Pi's isError flag. Replace
 * our own success text on rollback, leaving extension diagnostics intact. */
function reconcileReceipt(
  session: ActivePiSession, message: Extract<ContextEvent["messages"][number], { role: "toolResult" }>,
): void {
  const receipt = session.pendingReceipt;
  if (!receipt || receipt.toolCallId !== message.toolCallId || receipt.toolName !== message.toolName) return;
  delete session.pendingReceipt;
  if (!receipt.failed) return;
  const spawn = receipt.toolName === "spine_spawn";
  const failure = spawn
    ? "Spine Spawn failed. No children were started."
    : `${receipt.toolName} failed. The current node is still ${session.latestContext.projection.cursor.join(".")}.`;
  message.isError = true;
  // Pi normalizes null or omitted content only after all message_end handlers.
  const content = message.content ?? [];
  // Native serializers join text blocks with newlines. Only collapse an exact receipt.
  const splitReceipt = content.length > 1 && content.every(part => part.type === "text") &&
    content.map(part => part.text).join("\n") === receipt.text;
  message.content = splitReceipt
    ? [{ type: "text", text: failure }]
    : content.map(part => part.type === "text" && part.text.includes(receipt.text)
      ? { ...part, text: part.text.replaceAll(receipt.text, failure) }
      : part);
  if (spawn && isRecord(message.details) && message.details.schema === "spine.spawn.accepted/v1") {
    const { schema: _schema, tasks: _tasks, ...diagnostics } = message.details;
    if (Object.keys(diagnostics).length) message.details = diagnostics;
    else delete message.details;
  }
}

function resolveActiveExtensionPath(pi: ExtensionAPI): string | undefined {
  if (typeof pi.getAllTools !== "function") return undefined;
  let tools: ReturnType<ExtensionAPI["getAllTools"]>;
  try {
    tools = pi.getAllTools();
  } catch {
    return undefined;
  }
  if (!Array.isArray(tools)) return undefined;
  const ordered = [
    ...tools.filter((tool) => tool?.name === "spine_spawn"),
    ...tools.filter((tool) => tool?.name !== "spine_spawn" && PI_SPINE_TOOL_NAMES.includes(tool?.name as SpineToolName)),
  ];
  for (const tool of ordered) {
    const info = tool?.sourceInfo;
    const path = info?.path;
    if (typeof path !== "string") continue;
    const trimmed = path.trim();
    if (trimmed.length === 0 || trimmed.startsWith("<") || info?.source === "inline") {
      continue;
    }
    return trimmed;
  }
  return undefined;
}

function piInvocation(): { command: string; args: string[] } {
  return resolvePiInvocation({
    execPath: process.execPath,
    execArgv: process.execArgv,
    argv: process.argv,
  });
}

function renderSpineTree(ctx: ExtensionContext, slot: MutableSessionSlot, session: ActivePiSession): void {
  slot.treeDisplay.publish(ctx, slot.generation, session.latestContext.projection);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function compactionView(
  slot: MutableSessionSlot,
  session: ActivePiSession,
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  compactionMode: PiCompactionOwnership,
): Promise<CompactionView> {
  assertCurrentSession(slot, session);
  const sessionId = ctx.sessionManager.getSessionId();
  const branch = event.branchEntries;
  const replaySources = planPiBranch(sessionId, branch, compactionMode).sources;
  await session.lifecycle.observePersistedSources(replaySources);
  await session.lifecycle.previewContext();
  assertCurrentSession(slot, session);

  const sessionProjection = buildSessionProjection(branch as SessionEntry[]);
  const projectedEntries = sessionProjection.entries;
  const firstKeptIndex = projectedEntries.findIndex(
    (entry) => entry.sourceEntry.id === event.preparation.firstKeptEntryId,
  );
  if (firstKeptIndex < 0) {
    throw new Error("Pi compaction first-kept entry is missing from the active branch");
  }
  const boundaryStart = projectedEntries[0]?.sourceEntry.type === "compaction" ? 1 : 0;
  const turnStartIndex = event.preparation.isSplitTurn === true
    ? findProjectedTurnStartIndex(projectedEntries, firstKeptIndex, boundaryStart)
    : -1;
  const hasSplitTurn = event.preparation.isSplitTurn === true
    && turnStartIndex >= boundaryStart
    && turnStartIndex < firstKeptIndex;
  const historyEnd = hasSplitTurn ? turnStartIndex : firstKeptIndex;

  const placed = placeMessages(session, projectedEntries, replaySources);
  const messages = placed.map(({ pos, item }): FoldedMessage => ({
    part: pos < boundaryStart ? "checkpoint" : pos < historyEnd ? "history" : pos < firstKeptIndex ? "turnPrefix" : "kept",
    ...item,
  }));
  return { event, messages, branchEntries: foldedBranch(branch, projectedEntries, placed, event.preparation.firstKeptEntryId) };
}

// A fold's position decides which side of a cut it belongs to. Its covered
// entries need not include that position: spine_next can still speak for itself.
interface PlacedMessage {
  pos: number;
  item: CompactionMessage;
  withoutReasoning?: boolean;
  writtenBy?: WrittenBy | undefined;
}

function placeMessages(
  session: ActivePiSession,
  entries: readonly ProjectedSessionEntry[],
  sources: readonly PiReplaySource[],
  byEntry = branchMessages(entries),
): PlacedMessage[] {
  bindBranchEntries(session.bindings, sources);
  const cells = materializeWithEdits(session.latestContext, session.bindings, entries, sources, byEntry);
  const locate = indexCompactionSources(sources, entries, cells, session.latestContext.projection);
  const placed: PlacedMessage[] = [];
  const checkpoint = entries[0]?.sourceEntry.type === "compaction";
  let lastPos = checkpoint ? 1 : 0;
  // observePersistedSources and previewContext already included the durable
  // tail. Appending unused Pi messages here would undo a previous fold.
  for (const cell of cells) {
    const { message } = cell;
    if (isPiHostSystemMessage(message)) continue;
    if (checkpoint && message.role === "compactionSummary") {
      placed.push({ pos: 0, item: { entryId: entries[0]!.sourceEntry.id, message } });
      continue;
    }
    const location = locate(cell, lastPos);
    if (location === undefined) continue;
    lastPos = Math.max(lastPos, location.pos);
    placed.push({ ...location, writtenBy: cell.writtenBy });
  }
  return placed;
}

/** The branch as the model sees it, linked in one line. */
function foldedBranch(
  branch: readonly SessionEntry[],
  projected: readonly ProjectedSessionEntry[],
  placed: readonly PlacedMessage[],
  firstKeptEntryId: string,
): SessionEntry[] {
  const head = projected[0]?.sourceEntry;
  const checkpoint = head?.type === "compaction" ? head : undefined;
  // Only the visible plan speaks for conversation entries. In a retained
  // range the descriptor covering a hidden entry can already be summarized.
  const groups = new Map<string, CompactionMessage[]>();
  for (const { sourceEntry } of projected) {
    // An edit can delete the last message from an entry. Its raw form must
    // still be replaced by the (empty) group.
    if (sourceEntry.type !== "compaction" && sessionEntryToContextMessages(sourceEntry).some(m => !isPiHostSystemMessage(m))) {
      groups.set(sourceEntry.id, []);
    }
  }
  for (const { pos, item } of placed) {
    const at = projected[pos]!.sourceEntry;
    if (at === checkpoint) continue;
    const group = groups.get(at.id);
    if (group) group.push(item);
    else groups.set(at.id, [item]);
  }
  const folded: SessionEntry[] = [];
  const push = (entry: SessionEntry) => folded.push({ ...entry, parentId: folded.at(-1)?.id ?? null });
  for (const entry of branch) {
    // The copied messages already incorporate edits, before Spine added
    // anchors and removed reasoning tied to the old prefix.
    const appliedEdit = entry.type === "context_edit" && groups.has(entry.targetId);
    const group = appliedEdit ? [] : groups.get(entry.id);
    if (!group) {
      push(entry);
      continue;
    }
    // Both cuts address positions in this copy, not necessarily messages.
    // A fold can leave no message, or put memory before a surviving spine_next.
    const cut = entry.id === firstKeptEntryId || entry.id === checkpoint?.firstKeptEntryId;
    if (cut && group.length === 0) {
      push({ type: "custom", customType: "spine.folded_cut", id: entry.id, timestamp: entry.timestamp, parentId: null });
    }
    for (const [index, item] of group.entries()) {
      const useOriginal = cut ? index === 0 : "entryId" in item;
      const id = useOriginal ? entry.id : `spine-fold-${folded.length}`;
      if ("entryId" in item) {
        if (entry.type === "message") push({ ...entry, id, message: item.message } as SessionEntry);
        else if (entry.type === "custom_message" && item.message.role === "custom") {
          push({ ...entry, id, content: item.message.content } as SessionEntry);
        } else push({ ...entry, id });
      } else {
        const { customType, content, display, details } = item.message as Extract<PiAgentMessage, { role: "custom" }>;
        push({ type: "custom_message", id, parentId: null, timestamp: entry.timestamp, customType, content, display, details } as SessionEntry);
      }
    }
  }
  return folded;
}

/** The stretch of the session, both ends included, that a message Spine wrote stands for. */
function projectedSpan(
  item: ContextItem,
  nodes: ReadonlyMap<string, SpineProjection["nodes"][number]>,
): { start: number; end: number } | undefined {
  if ("MemorySlot" in item) {
    const slot = item.MemorySlot;
    if ("Summary" in slot) return slot.Summary.source;
    if ("Birth" in slot) return slot.Birth.source;
  }
  if ("SyntheticNode" in item) {
    const node = nodes.get(item.SyntheticNode.node_id.join("."));
    if (node !== undefined) return { start: node.start, end: node.end ?? Number.MAX_SAFE_INTEGER };
  }
  return undefined;
}

// A validated compact barrier has strictly increasing replacement boundaries;
// each later source advances by one. Edits may hide entries without renumbering them.
function lowerBound(sources: readonly { boundary: number }[], boundary: number): number {
  let low = 0;
  let high = sources.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (sources[mid]!.boundary < boundary) low = mid + 1;
    else high = mid;
  }
  return low;
}

function indexCompactionSources(
  sources: readonly PiReplaySource[],
  projected: readonly ProjectedSessionEntry[],
  cells: readonly MaterializedPiContextCell[],
  projection: SpineProjection,
) {
  const entryIndex = new Map(projected.map((entry, index) => [entry.sourceEntry.id, index]));
  const nodes = new Map(projection.nodes.map(node => [node.id.join("."), node]));
  const own = new Set<string>();
  for (const { origin } of cells) {
    if (origin.type === "entry") own.add(origin.entryId);
  }
  const positions: { boundary: number; pos: number }[] = [];
  const coverable: { boundary: number; entryId: string }[] = [];
  for (const { boundary, entryId } of sources) {
    if (entryId === null) continue;
    const pos = entryIndex.get(entryId);
    if (pos !== undefined) positions.push({ boundary, pos });
    // A message that still speaks for itself (e.g. spine_next) is never covered.
    if (!own.has(entryId)) coverable.push({ boundary, entryId });
  }

  return function locate(
    { origin, message, withoutReasoning }: MaterializedPiContextCell,
    fallback: number,
  ): PlacedMessage | undefined {
    if (origin.type === "unlinked") return undefined;
    if (origin.type === "entry") {
      const { entryId } = origin;
      const pos = entryIndex.get(entryId);
      return pos === undefined ? undefined : { pos, item: { entryId, message }, withoutReasoning };
    }
    if (origin.type === "retained") {
      const { at, coveredEntryIds } = origin;
      const pos = entryIndex.get(at);
      return pos === undefined ? undefined : { pos, item: { coveredEntryIds, message } };
    }
    const span = projectedSpan(origin.item, nodes);
    if (span === undefined) return { pos: fallback, item: { coveredEntryIds: [], message } };

    // Placement uses [start, end). A descriptor prefers its exact start,
    // otherwise the first mapped position in the span. Coverage includes end.
    const first = positions[lowerBound(positions, span.start)];
    const descriptor = "SyntheticNode" in origin.item;
    const pos = first && (first.boundary < span.end || (descriptor && first.boundary === span.start))
      ? first.pos : undefined;
    const covered = new Set<string>();
    for (let i = lowerBound(coverable, span.start); i < coverable.length; i++) {
      const source = coverable[i]!;
      if (source.boundary > span.end) break;
      covered.add(source.entryId);
    }
    return { pos: pos ?? fallback, item: { coveredEntryIds: [...covered], message } };
  };
}

function isTurnStartMessage(message: PiAgentMessage): boolean {
  switch (message.role) {
    case "user":
    case "bashExecution":
    case "custom":
    case "branchSummary":
    case "compactionSummary":
      return true;
    default:
      return false;
  }
}

function findProjectedTurnStartIndex(
  entries: readonly { sourceEntry: SessionEntry; messages: readonly unknown[] }[],
  entryIndex: number,
  startIndex: number,
): number {
  for (let index = entryIndex; index >= startIndex; index -= 1) {
    const entry = entries[index]!;
    if (entry.sourceEntry.type === "compaction") continue;
    if (entry.messages.some((message) => isTurnStartMessage(message as PiAgentMessage))) {
      return index;
    }
  }
  return -1;
}

function resolveHostCompactionBranch(
  branch: readonly SessionEntry[],
): { branch: readonly SessionEntry[]; compactionIndex: number; compactionEntry: CompactionEntry } {
  const latestIndex = findLatestUnanchoredCompactionIndex(branch);
  if (latestIndex >= 0) {
    return {
      branch,
      compactionIndex: latestIndex,
      compactionEntry: branch[latestIndex] as CompactionEntry,
    };
  }
  throw new Error("Pi session_compact did not find an unanchored persisted compaction entry");
}

function findLatestUnanchoredCompactionIndex(branch: readonly SessionEntry[]): number {
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index]!;
    if (entry.type === "custom" && entry.customType === PI_COMPACT_ENTRY_TYPE) {
      return -1;
    }
    if (entry.type === "compaction") {
      return index;
    }
  }
  return -1;
}

// Reserve an editable position without copying content, attachments or
// diagnostics. In particular, a deleted custom message is not a live arrival.
function omittedPosition(source: SessionEntry): PiAgentMessage | undefined {
  if (source.type === "custom_message") {
    return { role: "custom", customType: "spine.omitted", display: false, content: [], timestamp: 0 };
  }
  if (source.type !== "message") return;
  const message = source.message;
  switch (message.role) {
    case "user":
      return { role: "user", content: [], timestamp: message.timestamp };
    case "assistant":
      return { role: "assistant", content: [], api: message.api, timestamp: message.timestamp };
    case "toolResult": {
      const { toolCallId, toolName, isError, timestamp } = message;
      return { role: "toolResult", content: [], toolCallId, toolName, isError, timestamp };
    }
  }
}

function hostCompactionReplacements(
  session: ActivePiSession,
  before: SessionEntry[],
  sources: readonly PiReplaySource[],
  checkpoint: CompactionEntry,
): { messages: PiAgentMessage[]; entryIds: (string | null)[] } {
  const committed = buildSessionProjection([...before, checkpoint]).entries;
  const head = committed[0];
  const summary = head?.messages.find(m => m.role === "compactionSummary");
  if (!summary || head?.sourceEntry.id !== checkpoint.id) {
    throw new Error("Pi host compaction projection is not anchored on the persisted compaction entry");
  }
  const messages: PiAgentMessage[] = [summary as PiAgentMessage];
  const entryIds: (string | null)[] = [checkpoint.id];
  if (committed.length === 1) return { messages, entryIds };

  // Use Pi's actual retained range, not the cut proposed before the host ran.
  const kept = new Set(committed.slice(1).map(entry => entry.sourceEntry.id));
  const previous = buildSessionProjection(before).entries;
  const byEntry = branchMessages(previous);
  for (const { sourceEntry, messages } of previous) {
    if (messages.length || !kept.has(sourceEntry.id)) continue;
    const position = omittedPosition(sourceEntry);
    if (position) byEntry.set(sourceEntry.id, [position]);
  }
  for (const { pos, item, withoutReasoning, writtenBy } of placeMessages(session, previous, sources, byEntry)) {
    const at = previous[pos]!.sourceEntry.id;
    if (!kept.has(at) || item.message.role === "compactionSummary") continue;
    if ("entryId" in item) {
      // Carry the editable original, without the previous epoch's user labels.
      for (const message of byEntry.get(at)!) {
        // Unlike user anchors, the old reasoning stays invalid across epochs.
        messages.push(withoutReasoning && message.role === "assistant"
          ? { ...message, spineWithoutReasoning: true }
          : message);
        entryIds.push(item.entryId);
      }
    } else {
      // A synthetic message has a place in the branch but no editable Pi source.
      const retained = { at, coveredEntryIds: item.coveredEntryIds.filter(id => kept.has(id)), writtenBy };
      messages.push(retainProjection(item.message, retained));
      entryIds.push(null);
    }
  }
  return { messages, entryIds };
}

function spineCompactionMismatch(
  expected: PendingSpineCompaction,
  event: SessionCompactEvent | undefined,
  branch: readonly SessionEntry[],
): string | null {
  if (!isRecord(event)) {
    return "Pi compaction event is missing Spine compaction confirmation";
  }
  if (event.fromExtension !== true) {
    return 'Pi compaction completed without Spine extension result; use compaction: "host" to let the host manage compaction';
  }
  const latestInBranch = findLatestUnanchoredCompactionIndex(branch);
  const persisted: unknown = latestInBranch >= 0 ? branch[latestInBranch] : event.compactionEntry;
  if (!isRecord(persisted) || typeof persisted.summary !== "string") {
    return "Pi compaction entry is missing expected Spine compaction payload";
  }
  if (persisted.fromHook === false) {
    return 'Pi compaction entry was not produced by Spine hook; use compaction: "host" to let the host manage compaction';
  }
  if (persisted.summary !== expected.summary) {
    return 'Pi compaction summary was overwritten by another handler; use compaction: "host" to delegate compaction';
  }
  if (typeof persisted.tokensBefore === "number" && persisted.tokensBefore !== expected.tokensBefore) {
    return 'Pi compaction tokensBefore was overwritten by another handler; use compaction: "host" to delegate compaction';
  }
  if (persisted.details !== undefined) {
    return 'Pi compaction details were overwritten by another handler; use compaction: "host" to delegate compaction';
  }
  if (expected.firstKeptEntryId === undefined) {
    if (persisted.firstKeptEntryId !== undefined && persisted.firstKeptEntryId !== persisted.id) {
      return 'Pi compaction firstKeptEntryId was overwritten by another handler; use compaction: "host" to delegate compaction';
    }
  } else if (persisted.firstKeptEntryId !== expected.firstKeptEntryId) {
    return 'Pi compaction firstKeptEntryId was overwritten by another handler; use compaction: "host" to delegate compaction';
  }
  return null;
}
