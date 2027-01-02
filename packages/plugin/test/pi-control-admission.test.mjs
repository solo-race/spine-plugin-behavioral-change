import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createNodeSpineRuntime } from "@spinejit/spine-sdk/node";

// Override only to validate an isolated build / the installed production host.
const dist = process.env.SPINE_TEST_DIST
  ? pathToFileURL(`${process.env.SPINE_TEST_DIST}/pi/`)
  : new URL("../dist/pi/", import.meta.url);
const { createPiExtension } = await import(new URL("extension.js", dist));
const { PiSamplingLifecycle, PiSpineToolLimitError } = await import(new URL("lifecycle.js", dist));
const { PiSourceBindings } = await import(new URL("messages.js", dist));
const { runToolCall } = await import(process.env.SPINE_TEST_AGENT_CORE ?? "@earendil-works/pi-agent-core");

const INPUTS = {
  spine_open: { goal: "scope" },
  spine_close: { memory: "done" },
  spine_next: { goal: "next", memory: "done" },
  spine_spawn: { tasks: [{ summary: "child a", prompt: "work a" }, { summary: "child b", prompt: "work b" }] },
};

function fixture(t, { inactive = false, fault = false, failStage = false } = {}) {
  const handlers = new Map(), listeners = new Map(), tools = new Map();
  const entries = [], commands = [];
  let aborts = 0, nextCall = 0, runtimeCreations = 0;
  const pi = {
    events: {
      on(name, fn) { const list = listeners.get(name) ?? []; list.push(fn); listeners.set(name, list); },
      emit(name, data) { for (const fn of listeners.get(name) ?? []) fn(data); },
    },
    registerFlag() {}, getFlag() { return false; }, registerCommand() {},
    registerTool(tool) { tools.set(tool.name, tool); },
    getActiveTools() { return [...tools.values()].filter(tool => tool.exposure !== "hidden").map(tool => tool.name); },
    setActiveTools() {},
    on(name, fn) { const list = handlers.get(name) ?? []; list.push(fn); handlers.set(name, list); },
    appendEntry(customType, data) { entries.push({ customType, data }); },
  };
  if (inactive) pi.events.on("spinetree:mode", query => { query.mode = "st"; });
  const ctx = {
    cwd: "/tmp", mode: "print", hasUI: false, isIdle: () => true,
    abort() { aborts++; }, ui: { setWidget() {}, notify() {} },
    sessionManager: {
      getSessionId: () => "control-admission", getBranch: () => [], getHeader: () => null,
      getSessionFile: () => undefined,
    },
  };
  createPiExtension({
    runtimeFactory: {
      create(thread) {
        runtimeCreations++;
        const runtime = createNodeSpineRuntime({ thread, features: ["jit", "spawn"] });
        const execute = runtime.client.execute.bind(runtime.client);
        return { ...runtime, client: { async execute(command) {
          commands.push(command);
          if (failStage && command.type === "stage_execution") throw new Error("controlled transport failure");
          return execute(command);
        } } };
      },
    },
    ...(fault ? { onSessionReady() { throw new Error("controlled readiness failure"); } } : {}),
  })(pi);
  async function emit(name, event = name === "context" ? { type: "context", messages: [] } : {}) {
    let result;
    for (const fn of handlers.get(name) ?? []) result = await fn(event, ctx);
    return result;
  }
  t.after(() => emit("session_shutdown"));
  return {
    emit, tools, entries, commands, ctx,
    get aborts() { return aborts; }, get runtimeCreations() { return runtimeCreations; },
    faults() { return entries.filter(entry => entry.customType === "spine.fault.v1"); },
    async call(name, input = INPUTS[name], mutate) {
      const toolCall = { id: `call-${++nextCall}`, name, arguments: structuredClone(input) };
      const assistantMessage = { role: "assistant", content: [{ type: "toolCall", ...toolCall }], stopReason: "toolUse", timestamp: 1 };
      let reached = 0, admission;
      const result = await runToolCall(toolCall, {
        assistantMessage,
        context: { messages: [], tools: [...tools.values()] },
        async beforeToolCall({ args }) {
          reached++;
          mutate?.(args); // Pi does not revalidate earlier tool_call handlers' mutations.
          return admission = await emit("tool_call", { toolName: name, toolCallId: toolCall.id, input: args });
        },
        async afterToolCall({ isError }) {
          await emit("tool_result", { toolCallId: toolCall.id, isError });
        },
      });
      await emit("tool_execution_end", { toolName: name, toolCallId: toolCall.id, result: result.result, isError: result.isError });
      return { ...result, admission, reached };
    },
  };
}

for (const name of Object.keys(INPUTS)) {
  test(`Pi control admission: already faulted ${name} is an ordinary refusal, without aborting again`, async t => {
    const f = fixture(t, { fault: true });
    await f.emit("session_start");
    assert.equal(f.aborts, 1);
    const before = f.commands.length;
    const result = await f.call(name);
    assert.equal(result.reached, 1);
    assert.deepEqual(result.admission, { block: true, reason: "Spine durability is faulted: controlled readiness failure" });
    assert.equal(result.isError, true);
    assert.equal(result.result.terminate, undefined);
    assert.equal(f.aborts, 1);
    assert.equal(f.faults().length, 1);
    assert.equal(f.commands.length, before);
  });
}

for (const [name, input] of [["spine_open", {}], ["spine_spawn", { tasks: [] }], ["spine_spawn", { tasks: INPUTS.spine_spawn.tasks.slice(0, 1) }]]) {
  test(`Pi control admission: host schema rejects ${name} ${JSON.stringify(input)} before admission`, async t => {
    const f = fixture(t);
    await f.emit("session_start");
    await f.emit("context");
    const result = await f.call(name, input);
    assert.equal(result.isError, true);
    assert.equal(result.reached, 0);
    assert.match(result.result.content[0].text, /Validation failed/);
    assert.equal(f.aborts, 0);
    assert.equal(f.faults().length, 0);
    assert.equal(f.commands.some(command => command.type === "register_execution"), false);
  });
}

for (const name of ["spine_open", "spine_spawn"]) {
  test(`Pi control admission: SDK rejects mutated ${name} input without consuming admission or faulting`, async t => {
    const f = fixture(t);
    await f.emit("session_start");
    await f.emit("context");
    const result = await f.call(name, INPUTS[name], args => {
      if (name === "spine_open") args.goal = "";
      else args.tasks[0].summary = "";
    });
    assert.equal(result.reached, 1);
    assert.equal(result.isError, true);
    assert.match(result.admission.reason, /empty/);
    assert.equal(result.result.terminate, undefined);
    assert.equal(f.commands.some(command => command.type === "register_execution"), false);
    assert.equal((await f.call("spine_open")).isError, false);
    assert.equal(f.aborts, 0);
    assert.equal(f.faults().length, 0);
  });
}

test("Pi control admission: host coercion precedes strict SDK input validation", async t => {
  const f = fixture(t);
  await f.emit("session_start");
  await f.emit("context");
  assert.equal((await f.call("spine_open", { goal: 42 })).isError, false);
  assert.equal(f.commands.find(command => command.type === "stage_execution").operation.summary, "42");
  assert.equal(f.faults().length, 0);
});

for (const name of ["spine_close", "spine_next"]) {
  test(`Pi control admission: root ${name} business refusal does not fault or reserve an operation`, async t => {
    const f = fixture(t);
    await f.emit("session_start");
    await f.emit("context");
    const result = await f.call(name);
    assert.equal(result.isError, true);
    assert.match(result.admission.reason, /at the root/);
    assert.equal(result.result.terminate, undefined);
    assert.equal(f.commands.some(command => command.type === "register_execution"), false);
    assert.equal((await f.call("spine_open")).isError, false);
    assert.equal(f.aborts, 0);
    assert.equal(f.faults().length, 0);
  });
}

test("Pi control admission: inactive ST mode hides open and spawn equally; hooks leave SDK untouched", async t => {
  const f = fixture(t, { inactive: true });
  await f.emit("session_start");
  for (const name of ["spine_open", "spine_spawn"]) {
    assert.equal(f.tools.get(name).exposure, "hidden");
    assert.equal(await f.emit("tool_call", { toolName: name, toolCallId: name, input: INPUTS[name] }), undefined);
  }
  assert.equal(f.runtimeCreations, 0);
  assert.equal(f.entries.length, 0);
  assert.equal(f.aborts, 0);
});

for (const name of ["spine_open", "spine_spawn"]) {
  test(`Pi control admission: ${name} outside sampling is still a lifecycle invariant fault`, async t => {
    const f = fixture(t);
    await f.emit("session_start");
    const result = await f.call(name);
    assert.deepEqual(result.admission, { block: true, reason: "Spine lifecycle fault", terminate: true });
    assert.equal(f.aborts, 1);
    assert.equal(f.faults().length, 1);
    assert.match(f.faults()[0].data.errors.at(-1).message, /outside sampling/);
  });
}

for (const names of [["spine_spawn", "spine_open"], ["spine_open", "spine_spawn"]]) {
  test(`Pi control admission: concurrent ${names.join(" / ")} reserves only one operation`, async t => {
    const f = fixture(t);
    await f.emit("session_start");
    await f.emit("context");
    const results = await Promise.all(names.map(name => f.call(name)));
    assert.equal(results.filter(result => !result.isError).length, 1);
    assert.match(results.find(result => result.isError).admission.reason, /only one Spine tool call/);
    assert.equal(f.commands.filter(command => command.type === "register_execution").length, 1);
    assert.equal(f.commands.filter(command => command.type === "stage_execution").length, 1);
    assert.equal(f.aborts, 0);
    assert.equal(f.faults().length, 0);
  });
}

test("Pi control admission: reservation is synchronous even while registerExecution is suspended", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const commands = [];
  const lifecycle = new PiSamplingLifecycle({
    fault: null,
    async beginSampling() {},
    async registerExecution(key) { commands.push(key); await gate; },
    async stageExecution() {},
  }, new PiSourceBindings(), { schema: "spine.source.snapshot.v1", thread: "control-admission", epoch: 0, cells: [] });
  await lifecycle.beginSampling();
  const first = lifecycle.registerToolCall("first", "spine_spawn", INPUTS.spine_spawn);
  try {
    await assert.rejects(lifecycle.registerToolCall("second", "spine_open", INPUTS.spine_open), PiSpineToolLimitError);
  } finally { release(); }
  await first;
  assert.deepEqual(commands, ["first"]);
  assert.equal(lifecycle.fault, null);
});

test("Pi control admission: real SDK controller runtime errors remain fatal, not tool-input refusals", async t => {
  const f = fixture(t, { failStage: true });
  await f.emit("session_start");
  await f.emit("context");
  const result = await f.call("spine_spawn");
  assert.deepEqual(result.admission, { block: true, reason: "Spine lifecycle fault", terminate: true });
  assert.equal(f.aborts, 1);
  assert.equal(f.faults().length, 1);
  assert.deepEqual(f.faults()[0].data.errors.map(error => error.name), ["PiSamplingLifecycleError", "SpineControllerError", "Error"]);
  assert.match(f.faults()[0].data.errors.at(-1).message, /controlled transport failure/);
  const later = await f.call("spine_spawn");
  assert.match(later.admission.reason, /^Spine durability is faulted:/);
  assert.equal(later.result.terminate, undefined);
  assert.equal(f.aborts, 1);
});

test("Pi control admission: all conflicting Spawns are refused before reservation or staging", async t => {
  const { PiSpawnBudget } = await import(new URL("spawn-budget.js", dist));
  const reserve = t.mock.method(PiSpawnBudget.prototype, "reserve");
  const mixed = ["spine_open", "spine_close", "spine_next"]
    .flatMap(name => [["spine_spawn", name], [name, "spine_spawn"]]);
  for (const names of [...mixed, ["spine_spawn", "spine_spawn"], ["spine_spawn"]]) {
    const f = fixture(t);
    await f.emit("session_start");
    await f.emit("context");
    const input = structuredClone(INPUTS.spine_spawn);
    if (names.length === 1) input.tasks[1].summary = " child a ";
    const content = names.map((name, i) => ({
      id: "call-" + (i + 1), type: "toolCall", name, arguments: name === "spine_spawn" ? input : INPUTS[name],
    }));
    await f.emit("message_end", {message: {role: "assistant", content, stopReason: "toolUse", timestamp: 1}});
    for (const {id, name} of content) {
      if (name !== "spine_spawn") continue;
      const refused = await f.emit("tool_call", {toolName: name, toolCallId: id, input});
      assert.equal(refused?.block, true, names.join(","));
      assert.match(refused.reason, /separately|one spine_spawn|unique/i);
    }
    assert.equal(reserve.mock.callCount(), 0);
    assert.equal(f.commands.some(command => ["register_execution", "stage_execution"].includes(command.type)), false);
    assert.equal(f.aborts, 0);
  }
});

test("Pi control admission: a later veto returns the whole batch reservation before the next sampling", async t => {
  const { PiSpawnBudget } = await import(new URL("spawn-budget.js", dist));
  const reserve = t.mock.method(PiSpawnBudget.prototype, "reserve");
  const release = t.mock.method(PiSpawnBudget.prototype, "release");
  const f = fixture(t);
  await f.emit("session_start");
  for (let i = 0; i < 2; i++) {
    await f.emit("context");
    const name = "spine_spawn", id = "same", input = INPUTS[name];
    const message = {role: "assistant", timestamp: 1, stopReason: "toolUse",
      content: [{type: "toolCall", id, name, arguments: input}]};
    await f.emit("message_end", {message});
    assert.equal(await f.emit("tool_call", {toolName: name, toolCallId: id, input}), undefined);
    await f.emit("tool_execution_end", {toolName: name, toolCallId: id, isError: true});
    await f.emit("message_end", {message: {role: "toolResult", toolCallId: id, toolName: name,
      isError: true, content: [{type: "text", text: "blocked"}], timestamp: 2}});
    await f.emit("turn_end", {message});
    assert.equal(reserve.mock.callCount(), i + 1);
    assert.equal(release.mock.callCount(), i + 1);
    assert.deepEqual(release.mock.calls[i].arguments[0], reserve.mock.calls[i].result);
    assert.equal(f.aborts, 0);
  }
});

for (const name of ["spine_open", "spine_spawn"]) {
  test(`Pi control admission: abort after ${name} returns cancels the sampling but only rolls back Spawn`, async t => {
    const { PiSpawnBudget } = await import(new URL("spawn-budget.js", dist));
    const release = t.mock.method(PiSpawnBudget.prototype, "release");
    const f = fixture(t);
    await f.emit("session_start");
    await f.emit("context");
    const input = INPUTS[name], id = "move";
    const message = {role: "assistant", timestamp: 1, stopReason: "toolUse",
      content: [{type: "toolCall", id, name, arguments: input}]};
    await f.emit("message_end", {message});
    const call = { toolName: name, toolCallId: id, input };
    assert.equal(await f.emit("tool_call", call), undefined);
    const result = await f.tools.get(name).execute(id, input);
    f.ctx.signal = AbortSignal.abort();
    await f.emit("tool_execution_end", { ...call, result, isError: false });
    assert.deepEqual(f.commands.filter(c => c.type === "finish_execution"),
      [{ type: "finish_execution", key: id, succeeded: name === "spine_open" }]);
    assert.equal(release.mock.callCount(), name === "spine_spawn" ? 1 : 0);
    await f.emit("message_end", {message: {role: "toolResult", toolCallId: id, toolName: name,
      ...result, isError: false, timestamp: 2}});
    assert.deepEqual(await f.emit("tool_call", { ...call, toolCallId: "late" }),
      { block: true, reason: "Spine sampling cancelled." });
    await f.emit("turn_end", {message});
    assert.equal(f.commands.find(c => c.type === "prepare_finish").terminal, "cancelled");
    assert.equal(f.aborts, 0);
  });
}

test("Pi control admission: the complete assignment fits argv, but embedded NUL cannot travel", async t => {
  const { PiSpawnBudget } = await import(new URL("spawn-budget.js", dist));
  const { decodeSpineSpawnTasks, spineChildAssignmentText } = await import("@spinejit/spine-sdk/host");
  const { execFileSync } = await import("node:child_process");
  const tasks = decodeSpineSpawnTasks({tasks: ["a","b","c"].map(c => ({summary: c.repeat(4096), prompt: c.repeat(7168)}))});
  const assignment = spineChildAssignmentText(tasks[0], tasks);
  assert.equal(execFileSync(process.execPath, ["-e", "process.stdout.write(process.argv[1])", assignment], {encoding: "utf8"}), assignment);
  const reserve = t.mock.method(PiSpawnBudget.prototype, "reserve");
  const f = fixture(t);
  await f.emit("session_start");
  await f.emit("context");
  for (const key of ["summary", "prompt"]) {
    const input = structuredClone(INPUTS.spine_spawn);
    input.tasks[1][key] += "\0";
    const result = await f.call("spine_spawn", input);
    assert.equal(result.isError, true);
    assert.match(result.admission.reason, /NUL/);
  }
  assert.equal(reserve.mock.callCount(), 0);
  assert.equal(f.aborts, 0);
});
