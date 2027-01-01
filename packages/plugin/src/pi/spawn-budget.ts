import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export interface PiSpawnLimits { maxAgents: number; maxDepth: number }
export const PI_SPAWN_MIN_TASKS = 2;
export const PI_SPAWN_MAX_TASKS = 3;
const DEFAULTS = { maxAgents: 4, maxDepth: 1 };
export const BUDGET_FLAG = "spine-budget";
interface Ledger { limits: PiSpawnLimits; slots: string[]; pids: Record<string, number>; retired?: string[] }
interface Identity { directory: string; slot: string }

// Only existing reservations wait for the ledger lock. New batches fail closed immediately.
async function retryLedgerLock<T>(operation: () => T): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return operation(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 100) throw error;
      await delay(10);
    }
  }
}

function stillRunning(pid: number): boolean {
  try { process.kill(pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
  if (process.platform !== "linux") return true;
  // kill(pid, 0) succeeds for unreaped children. The comm field can contain
  // spaces and parentheses; only the state after its last ')' is authoritative.
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const end = stat.lastIndexOf(")");
    return end < 0 || !stat.startsWith(" Z ", end + 1);
  } catch { return true; } // Unknown state: keep counting this descendant.
}

/** One shared process tree, not one quota per child process. */
export class PiSpawnBudget {
  private cleanupFault: unknown;
  private constructor(private readonly identity: Identity, readonly limits: PiSpawnLimits) {}
  static root(overrides?: Partial<PiSpawnLimits>): PiSpawnBudget {
    const limits = { ...DEFAULTS, ...overrides };
    if (!Number.isSafeInteger(limits.maxAgents) || limits.maxAgents < 1 ||
        !Number.isSafeInteger(limits.maxDepth) || limits.maxDepth < 0) throw new Error("Invalid Spine Spawn limits");
    const directory = mkdtempSync(join(tmpdir(), "pi-spine-budget-"));
    writeFileSync(join(directory, "ledger.json"), JSON.stringify({ limits, slots: ["root"], pids: { root: process.pid } }));
    return new PiSpawnBudget({ directory, slot: "root" }, limits);
  }
  static inherit(encoded: string): PiSpawnBudget {
    const identity = JSON.parse(encoded) as Identity;
    const ledger = PiSpawnBudget.read(identity.directory);
    const budget = new PiSpawnBudget(identity, ledger.limits);
    budget.update(current => {
      if (!current.slots.includes(identity.slot) || current.retired?.includes(identity.slot)) throw new Error("Spine Spawn child has no reserved slot");
      if (current.pids[identity.slot] !== undefined) throw new Error("Spine Spawn slot is already owned");
      current.pids[identity.slot] = process.pid;
    });
    return budget;
  }
  static inheritWithRetry(encoded: string): Promise<PiSpawnBudget> {
    return retryLedgerLock(() => PiSpawnBudget.inherit(encoded));
  }
  get depth(): number { return this.identity.slot.split("/").length - 1; }
  get depthExhausted(): boolean { return this.depth >= this.limits.maxDepth; }
  childFlag(slot: string): string {
    return `--${BUDGET_FLAG}=${JSON.stringify({ directory: this.identity.directory, slot })}`;
  }
  reserve(count: number): string[] {
    if (this.cleanupFault !== undefined) throw new Error("Spine Spawn budget cleanup failed; restart before reserving another batch", { cause: this.cleanupFault });
    if (!Number.isInteger(count) || count < PI_SPAWN_MIN_TASKS || count > PI_SPAWN_MAX_TASKS) {
      throw new Error("Spine Spawn requires 2–3 tasks per batch.");
    }
    if (this.depthExhausted) throw new Error("Spine Spawn maximum agent depth reached.");
    return this.update((ledger) => {
      this.reapOrphans(ledger);
      if (!ledger.slots.includes(this.identity.slot) || ledger.retired?.includes(this.identity.slot) ||
          ledger.pids[this.identity.slot] !== process.pid) throw new Error("Spine Spawn parent no longer owns its slot.");
      if (ledger.slots.length + count > ledger.limits.maxAgents) throw new Error("Spine Spawn batch exceeds shared live-agent capacity.");
      const reserved = Array.from({ length: count }, () => `${this.identity.slot}/${randomUUID()}`);
      ledger.slots.push(...reserved);
      return reserved;
    });
  }
  async release(slots: readonly string[]): Promise<void> {
    try {
      await retryLedgerLock(() => {
        this.update((ledger) => {
          ledger.slots = ledger.slots.filter(slot => !slots.includes(slot));
          for (const slot of slots) delete ledger.pids[slot];
          this.reapOrphans(ledger);
        });
        if (PiSpawnBudget.read(this.identity.directory).slots.length === 0) rmSync(this.identity.directory, { recursive: true, force: true });
      });
    } catch (error) {
      this.cleanupFault = error;
      throw error;
    }
  }
  /** Retry/Continue may replace a process only after its previous invocation exited. */
  clearOwner(slot: string): Promise<void> {
    return retryLedgerLock(() => this.update(ledger => {
      delete ledger.pids[slot];
      // A replacement attempt never inherits the old process's pending
      // reservations. Retire live descendants until their OS exit, but
      // revoke unclaimed/dead reservations now.
      const descendants = ledger.slots.filter(candidate => candidate.startsWith(slot + "/"));
      ledger.retired = [...new Set([...(ledger.retired ?? []), ...descendants])];
      this.reapOrphans(ledger);
    }));
  }
  async closeRoot(): Promise<void> {
    if (this.depth === 0) await this.release(["root"]);
  }
  private reapOrphans(ledger: Ledger): void {
    // Parent exit is not proof a grandchild has exited. Keep live descendants
    // counted until the OS confirms they are gone; revoke unclaimed slots
    // whose ancestor disappeared (a late child then fails admission).
    ledger.slots = ledger.slots.filter(slot => {
      if (slot === "root") return true;
      const parents = slot.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i+1).join("/"));
      if (!ledger.retired?.includes(slot) && parents.every(parent => ledger.slots.includes(parent) && !ledger.retired?.includes(parent))) return true;
      const pid = ledger.pids[slot];
      return pid !== undefined && stillRunning(pid);
    });
    for (const slot of Object.keys(ledger.pids)) if (!ledger.slots.includes(slot)) delete ledger.pids[slot];
    if (ledger.retired !== undefined) ledger.retired = ledger.retired.filter(slot => ledger.slots.includes(slot));
  }
  private static read(directory: string): Ledger {
    return JSON.parse(readFileSync(join(directory, "ledger.json"), "utf8")) as Ledger;
  }
  private update<T>(mutate: (ledger: Ledger) => T): T {
    const { directory } = this.identity;
    const lock = join(directory, "lock");
    mkdirSync(lock); // contention fails closed; never partially reserve a batch
    try {
      const ledger = PiSpawnBudget.read(directory);
      const result = mutate(ledger);
      const temp = join(lock, "ledger.json");
      writeFileSync(temp, JSON.stringify(ledger));
      renameSync(temp, join(directory, "ledger.json"));
      return result;
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }
}
