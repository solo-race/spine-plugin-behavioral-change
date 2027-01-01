import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../../..", import.meta.url));
const cli = resolve(root, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
const extension = fileURLToPath(new URL("../dist/pi/extension.js", import.meta.url));
const provider = fileURLToPath(new URL("./fixtures/fork-join-provider.mjs", import.meta.url));
import { PiSpawnBudget } from "../dist/pi/spawn-budget.js";

test("shared quota rejects whole batches and honors inherited depth", async () => {
  const budget = PiSpawnBudget.root();
  assert.throws(() => budget.reserve(1), /2–3/);
  assert.throws(() => budget.reserve(4), /2–3/);
  const slots = budget.reserve(3);
  assert.throws(() => budget.reserve(2), /capacity/);
  const child = PiSpawnBudget.inherit(slots.map(s => budget.childFlag(s))[0].split("=").slice(1).join("="));
  assert.throws(() => child.reserve(2), /depth/);
  await budget.release(slots);
  assert.equal(budget.reserve(2).length, 2);
  const deep = PiSpawnBudget.root({ maxAgents: 5, maxDepth: 2 });
  const peers = deep.reserve(2);
  const descendant = PiSpawnBudget.inherit(deep.childFlag(peers[0]).split("=").slice(1).join("="));
  const nested = descendant.reserve(2);
  assert.throws(() => deep.reserve(2), /capacity/);
  await descendant.release(nested);
  assert.equal(deep.reserve(2).length, 2);
});

for (const scenario of ["normal", "cancel", "child-failure"]) test(`real Pi RPC fork-join: ${scenario}`, { timeout: 25000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "spine-rpc-test-"));
  const agent = join(dir, "agent");
  await mkdir(agent);
  const log = join(dir, "calls.jsonl");
  const child = spawn(process.execPath, [cli, "--mode", "rpc", "--no-extensions", "--extension", extension,
    "--extension", provider, "--provider", "spine-fixture", "--model", "fixture", "--session", join(dir, "parent.jsonl")],
    { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agent, SPINE_FIXTURE_LOG: log, SPINE_FIXTURE_FAILURE: scenario === "child-failure" ? "1" : "0" }, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill("SIGTERM"));
  let stderr = "";
  child.stderr.on("data", data => { stderr += data; });
  const events = [];
  createInterface({ input: child.stdout }).on("line", line => {
    try { events.push(JSON.parse(line)); } catch {}
  });
  const send = message => child.stdin.write(JSON.stringify(message) + "\n");
  const until = async predicate => {
    for (let i = 0; i < 400; i++) {
      if (await predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.fail(JSON.stringify(events.slice(-8)) + "\n" + stderr);
  };
  const records = async () => {
    try { return (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse); } catch { return []; }
  };
  send({ id: "prompt", type: "prompt", message: "Use two independent workers." });
  await until(async () => (await records()).some(r => r.id !== "parent" && r.point === "request"));
  send({ id: "status", type: "get_state" });
  await until(() => events.some(e => e.id === "status" && e.success));
  if (scenario === "cancel") {
    send({ id: "abort", type: "abort" });
    await until(() => events.some(e => e.id === "abort" && e.success));
    const all = await records();
    assert.equal(all.filter(r => r.id === "parent" && r.point === "request").length, 1);
    return;
  }
  send({ id: "steer", type: "steer", message: "User steering while waiting." });
  await until(() => events.some(e => e.id === "steer" && e.success));
  await until(() => events.some(e => e.type === "agent_end"));
  const all = await records();
  const parent = all.filter(r => r.id === "parent" && r.point === "request");
  assert.equal(parent.length, 2, JSON.stringify(all));
  const joined = parent[1].transcript;
  assert.match(joined, /alpha memory/);
  if (scenario === "normal") assert.ok(joined.indexOf("alpha memory") < joined.indexOf("beta memory"));
  else assert.match(joined, /outcome=\\"errored\\"/);
  assert.match(joined, /User steering while waiting/);
  assert.ok(parent[1].at >= Math.max(...all.filter(r => r.id !== "parent" && r.point === "done").map(r => r.at)));
});
