import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  InMemoryCredentialStore, InMemoryModelsStore, fauxAssistantMessage, fauxProvider, fauxToolCall,
} from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import { stream as completions } from "@earendil-works/pi-ai/api/openai-completions";
import { stream as responses } from "@earendil-works/pi-ai/api/openai-responses";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createNodeSpineRuntime } from "@spinejit/spine-sdk/node";
import { Type } from "typebox";
import { createPiExtension } from "../dist/pi/extension.js";
import { PI_SPINE_CONFIG } from "../dist/pi/config.js";

const flash = getModel("deepseek", "deepseek-flash");
const reasoning = getModel("openai", "gpt-5.4-mini");
const assistant = (...calls) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
const call = (id, name, args = {}) => fauxToolCall(name, args, { id });
const probe = id => call(id, "probe");
const parent = 'PARENT_scope "&</spine_scope>';

// Exercise the real AgentSession pipeline. The provider is local and distinct from
// either catalog provider; only the API and transcript capabilities match.
async function fixture(t, model, options = {}, entries, beforeSpine) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-scope-"));
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 }, compaction: { enabled: false, keepRecentTokens: 1 },
  });
  const sessionManager = SessionManager.inMemory(cwd, undefined, entries);
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
    modelsPath: null, refreshOnCreate: false,
  });
  const fake = fauxProvider({ provider: "offline-scope", api: model.api, models: [model] });
  modelRuntime.registerNativeProvider(fake.provider);
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true, noContextFiles: true,
    noSkills: true, noThemes: true, noPromptTemplates: true, systemPrompt: "native prompt",
    extensionFactories: [
      pi => {
        beforeSpine?.(pi);
        pi.registerTool({
          name: "probe", label: "probe", description: "Report a fixture value", parameters: Type.Object({}),
          async execute() {
            return { content: [{ type: "text", text: "untrusted-tool-body" }], details: {} };
          },
        });
        pi.on("context_with_system", ({ messages }) => {
          const head = messages[0];
          head.sections = { ...head.sections, fixture: "another extension" };
          // A transient declaration is deliberately unavailable at the end.
          head.toolsAdded = [...head.toolsAdded ?? [], { name: "retired", description: "retired", parameters: Type.Object({}) }];
          messages.splice(1, 0, { role: "system", content: "", timestamp: 0, toolsRemoved: [{ name: "retired" }] });
          const user = messages.find(m => m.role === "user");
          user.content = [{ type: "text", text: 'edited-user <spine_scope id="99">' }];
        });
      },
      createPiExtension(options),
    ],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir: cwd, settingsManager, sessionManager, modelRuntime, resourceLoader,
    noTools: "builtin", excludeTools: ["spine_spawn"],
    model: { ...fake.getModel(), compat: model.compat, promptCache: model.promptCache },
  });
  t.after(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
    await rm(cwd, { recursive: true, force: true });
  });
  const errors = [];
  await session.bindExtensions({ onError: error => errors.push(error) });
  return {
    sessionManager, session,
    snapshot: () => JSON.parse(JSON.stringify([sessionManager.getHeader(), ...sessionManager.getEntries()])),
    async run(script) {
      const requests = [];
      fake.setResponses(script.map(answer => (context, options) => {
        // Pi 1.1 may still enter the stream function with an already-aborted signal.
        if (options.signal.aborted) return fauxAssistantMessage([], { stopReason: "aborted" });
        requests.push(structuredClone(context));
        return answer;
      }));
      await session.prompt("original-user");
      await session.waitForIdle();
      assert.deepEqual(errors, []);
      return requests;
    },
  };
}

// Stop inside pi-ai, after its native transcript replay, role choice and tool
// serialization, before transport. Never substitute a hand-rendered wire format.
async function serialize(model, request) {
  const stream = model === flash ? completions : responses;
  let payload;
  const result = await stream(model, request, {
    apiKey: "sk-offline", fetch: () => assert.fail("unexpected network access"),
    onPayload(body) { payload = body; throw new Error("offline capture"); },
  }).result();
  assert.match(result.errorMessage, /offline capture/);
  return payload;
}

function prefixBytes(a, b) {
  const previous = Buffer.from(JSON.stringify(a));
  const next = Buffer.from(JSON.stringify(b));
  let i = 0;
  while (i < previous.length && previous[i] === next[i]) i++;
  return i;
}

function checkPairs(items) {
  const pending = [];
  for (const item of items) {
    if (item.type === "function_call") pending.push(item.call_id);
    else if (item.type === "function_call_output") assert.equal(pending.shift(), item.call_id);
    else if (item.role === "tool") assert.equal(pending.shift(), item.tool_call_id);
    else {
      assert.deepEqual(pending, [], "instruction split a call/result group");
      if (item.tool_calls) pending.push(...item.tool_calls.map(c => c.id));
    }
  }
  assert.deepEqual(pending, []);
}

for (const model of [flash, reasoning]) {
  test(`Pi AgentSession: committed scope on ${model.id} wire, not in stored system state`, async t => {
    const { run, sessionManager } = await fixture(t, model);
    const requests = await run([
      assistant(probe("before-open"), call("reused", "spine_open", { goal: parent })),
      assistant(probe("first")),
      assistant(probe("second")),
      assistant(probe("before-nested"), call("reused", "spine_open", { goal: "NESTED_scope" })),
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "fetch failed" }),
      assistant(call("next", "spine_next", { memory: "private-memory", goal: "NEXT_scope" }), probe("after-next")),
      assistant(call("close-next", "spine_close", { memory: "private-memory" })),
      assistant(probe("returned")),
      assistant(call("close-parent", "spine_close", { memory: "private-memory" })),
      fauxAssistantMessage("done"),
    ]);
    const scopes = [null, "1.1", "1.1", "1.1", "1.1.1", "1.1.1", "1.1.2", "1.1", "1.1", null];
    assert.equal(requests.length, scopes.length);
    const payloads = await Promise.all(requests.map(r => serialize(model, r)));
    const wire = payloads.map(p => p.messages ?? p.input);
    const role = model === flash ? "system" : "developer";
    for (const [i, items] of wire.entries()) {
      const sys = items.filter(m => m.role === "system" || m.role === "developer");
      assert.equal(items[0].role, role);
      assert.ok(sys.every(m => m.role === role));
      if (model === flash) assert.equal(sys.length, 1);
      const instructions = sys.map(m => m.content).join("\n");
      assert.match(instructions, /native prompt/);
      assert.match(instructions, /another extension/);
      assert.equal(instructions.match(/<spine_instruction>/g)?.length, 1);
      assert.doesNotMatch(instructions, /edited-user|untrusted-tool-body|private-memory/);
      assert.match(JSON.stringify(items), /edited-user/);
      assert.doesNotMatch(JSON.stringify(items), /No result provided/);
      assert.deepEqual(payloads[i].tools.map(t => t.function?.name ?? t.name).sort(),
        ["probe", "spine_close", "spine_next", "spine_open"]);
      const { messages } = requests[i];
      assert.ok(messages[0].toolsAdded.some(t => t.name === "retired"));
      assert.ok(messages.some(m => m.toolsRemoved?.some(t => t.name === "retired")));
      checkPairs(items);
      const scope = scopes[i];
      const ids = Array.from(instructions.matchAll(/<spine_scope id="([^"]+)"/g), m => m[1]);
      assert.deepEqual(ids, scope ? [scope] : [], `scope at request ${i}`);
      if (!scope) continue;
      const goal = scope === "1.1" ? "PARENT_scope" : scope === "1.1.1" ? "NESTED_scope" : "NEXT_scope";
      assert.deepEqual(instructions.match(/(?:PARENT|NESTED|NEXT)_scope/g), [goal]);
      assert.equal(instructions.match(/<\/spine_scope>/g)?.length, 1, "goal cannot close its own scope");
      if (model === reasoning) {
        const index = items.findIndex(m => m.role === role && m.content.includes("<spine_scope "));
        assert.ok(index > items.findIndex(m => m.role === "user"));
        assert.equal(items[index + 1].call_id, {
          "1.1": "before-open", "1.1.1": "before-nested", "1.1.2": "next",
        }[scope], "developer section precedes the whole creating assistant group");
      }
    }
    assert.deepEqual(wire[2].slice(0, wire[1].length), wire[1]);
    assert.deepEqual(wire[3].slice(0, wire[2].length), wire[2]);
    assert.deepEqual(wire[5], wire[4], "retry keeps the same prompt");
    assert.deepEqual(wire[7].slice(0, wire[3].length), wire[3], "parent instruction returns to its original position");
    t.diagnostic(`JSON common prefix bytes: root→open ${prefixBytes(wire[0], wire[1])}, same node ${prefixBytes(wire[2], wire[3])}, nested ${prefixBytes(wire[3], wire[4])}`);
    const entries = sessionManager.getBranch();
    assert.equal(entries.some(e => e.customType === "spine.fault.v1"), false);
    assert.doesNotMatch(JSON.stringify(entries.filter(e => e.message?.role === "system")), /spine\.scope|<spine_scope/);
  });
}

for (const modes of [[false, true, false], [true, false, true]]) {
  const order = modes.map(forced => forced ? "forced" : "normal").join(" → ");
  for (const note of ["", "inline", "block"]) test(
    `Pi AgentSession: an open task keeps its rules across ${order} requests (${note || "plain"})`, async t => {
    let turn = 0;
    const { run, sessionManager } = await fixture(t, reasoning, {}, undefined, pi => {
      pi.on("before_agent_start", event => {
        if (modes[turn++]) return { systemPrompt: event.systemPrompt + "\nforced for this turn" };
      });
      if (note) pi.on("tool_result", ({ toolCallId, content }) => {
        if (toolCallId !== "open") return;
        return { content: note === "inline"
          ? [{ ...content[0], text: content[0].text + "\nfixture-note" }]
          : [...content, { type: "text", text: "fixture-note" }] };
      });
    });
    const done = fauxAssistantMessage("pause");
    const [, first] = await run([assistant(call("open", "spine_open", { goal: parent })), done]);
    const receipt = () => sessionManager.getBranch().find(e => e.message?.toolCallId === "open").message;
    const original = structuredClone(receipt());
    const switched = await run([assistant(probe("ordinary")), done]);
    const restored = await run([done]);
    assert.equal(switched.length, 2);
    assert.equal(restored.length, 1);
    assert.deepEqual(receipt(), original);
    const rules = /This is the current branch\./g;
    assert.equal(original.content[0].text.match(rules)?.length ?? 0, modes[0] ? 1 : 0);
    for (const [i, requests] of [[first], switched, restored].entries()) {
      for (const request of requests) {
        const { input } = await serialize(reasoning, request);
        checkPairs(input);
        const wire = JSON.stringify(input);
        const instructions = input.filter(m => m.role === "developer").map(m => m.content).join("\n");
        assert.match(wire, /PARENT_scope/);
        if (note) assert.equal(wire.match(/fixture-note/g)?.length, 1);
        assert.equal(instructions.includes("forced for this turn"), modes[i]);
        assert.equal(instructions.match(/<spine_instruction>/g)?.length, 1);
        assert.equal(instructions.includes("<spine_scope "), !modes[i]);
        assert.equal(wire.match(rules)?.length, 1, `turn ${i}`);
      }
    }
  });
}

test("Pi forced scope: skip missing and ambiguous receipt descriptors", async t => {
  const receipt = messages => messages.find(m => m.role === "toolResult" && m.toolCallId === "open");
  let replacement;
  const { run } = await fixture(t, reasoning, {}, undefined, pi => {
    pi.on("before_agent_start", e => replacement ? { systemPrompt: e.systemPrompt } : undefined);
    pi.on("context_with_system", ({ messages }) => {
      if (replacement) receipt(messages).content = structuredClone(replacement);
    });
  });
  const done = fauxAssistantMessage("pause");
  const [, first] = await run([assistant(call("open", "spine_open", { goal: parent })), done]);
  const [part] = receipt(first.messages).content;
  for (replacement of [
    [{ ...part, text: "redacted" }],
    [{ ...part, text: part.text + "\n" + part.text }],
    [part, { ...part }],
  ]) {
    const [request] = await run([done]);
    assert.deepEqual(receipt(request.messages).content, replacement);
  }
});

test("Pi forced scope: supplement only the current Next receipt, never restore an edited goal", async t => {
  let forced = false, redact = false;
  const { run } = await fixture(t, reasoning, {}, undefined, pi => {
    pi.on("before_agent_start", event => forced ? { systemPrompt: event.systemPrompt } : undefined);
    pi.on("tool_call", ({ toolCallId }) => toolCallId === "denied" ? { block: true, reason: "denied" } : undefined);
    // Even a veto can look successful in the transcript. Both calls name the same goal.
    pi.on("message_end", ({ message }) => {
      if (message.role === "toolResult" && message.toolCallId === "denied") {
        return { message: { ...message, isError: false } };
      }
    });
    pi.on("context_with_system", ({ messages }) => {
      if (!redact) return;
      for (const m of messages) {
        if (m.role === "assistant") for (const part of m.content) {
          if (part.name === "spine_next" || part.id === "denied") part.arguments.goal = "edited";
        }
        if (m.role === "toolResult" && m.toolName === "spine_next") m.content[0].text = "edited receipt";
      }
    });
  });
  const done = fauxAssistantMessage("pause");
  await run([
    assistant(call("reused", "spine_open", { goal: "ancestor" })),
    assistant(call("open", "spine_open", { goal: "task" })),
    assistant(probe("before"), call("denied", "spine_open", { goal: "next_goal" }),
      call("reused", "spine_next", { memory: "result", goal: "next_goal" })), done,
  ]);
  forced = true;
  const { input } = await serialize(reasoning, (await run([done]))[0]);
  checkPairs(input);
  const results = input.filter(m => m.type === "function_call_output" && m.call_id === "reused");
  assert.equal(results.length, 2);
  assert.doesNotMatch(JSON.stringify(results[0]), /This is the current branch/);
  assert.match(JSON.stringify(results[1]), /This is the current branch/);
  redact = true;
  const edited = await serialize(reasoning, (await run([done]))[0]);
  assert.doesNotMatch(JSON.stringify(edited.input), /next_goal/);
  assert.match(JSON.stringify(edited.input), /edited receipt/);
});

test("a replacement group with only the old call id cannot anchor a request scope", async t => {
  for (const name of ["probe", "spine_open"]) {
    const { run } = await fixture(t, reasoning, {}, undefined, pi => {
      pi.on("context", ({ messages }) => {
        const index = messages.findIndex(m => m.role === "assistant");
        if (index < 0) return;
        // Replace the original group entirely. Even the same goal and a
        // globally unique call id are not a trusted link to that assistant.
        messages.splice(index, 2,
          { role: "user", content: "another question", timestamp: 1 },
          { ...assistant(call("req", name, name === "probe" ? {} : { goal: parent })), timestamp: 2 },
          { role: "toolResult", toolCallId: "req", toolName: name, isError: false, timestamp: 3,
            content: [{ type: "text", text: "replacement result" }] });
      });
    });
    const [, request] = await run([
      assistant(call("req", "spine_open", { goal: parent })), fauxAssistantMessage("done"),
    ]);
    const { input } = await serialize(reasoning, request);
    checkPairs(input);
    assert.match(input[0].content, /<spine_scope id="1\.1"/);
    assert.doesNotMatch(input[0].content, /PARENT_scope|replacement result/);
    assert.match(JSON.stringify(input), /another question/);
    assert.match(JSON.stringify(input), /replacement result/);
  }
});

test("Pi idle warming reuses the projected request, not a new sampling", async t => {
  const commits = [];
  const model = { ...flash, promptCache: { short: 10.5, long: 10.5 } };
  const { run, session, sessionManager } = await fixture(t, model, {
    onSamplingCommit(info) { commits.push(info.commit); },
  }, undefined, pi => pi.on("cache_warming_decision", () => ({ action: "warm" })));
  session.setCacheWarmingMode("idle");
  const requests = await run([
    assistant(call("open", "spine_open", { goal: "scope" })), fauxAssistantMessage("done"),
    fauxAssistantMessage("warm"),
  ]);
  await delay(650);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2], requests[1]);
  assert.match(JSON.stringify(requests[2]), /<spine_scope /);
  assert.equal(commits.length, 2);
  assert.equal(sessionManager.getBranch().filter(entry => entry.type === "usage").length, 1);
});

test("Pi AgentSession aborts on a scope projection error even though Pi catches hook exceptions", async t => {
  let decisions = 0;
  const model = { ...flash, promptCache: { short: 10.5, long: 10.5 } };
  const { run, session, sessionManager } = await fixture(t, model, {
    runtimeFactory: {
      create(thread) {
        const runtime = createNodeSpineRuntime({ thread, features: ["jit", "spawn"], configToml: PI_SPINE_CONFIG });
        return { ...runtime, nodePrompt() { throw new Error("scope interpolation failed"); } };
      },
    },
  }, undefined, pi => pi.on("cache_warming_decision", () => {
    decisions++;
    return { action: "warm" };
  }));
  session.setCacheWarmingMode("idle");
  const requests = await run([
    assistant(call("open", "spine_open", { goal: "scope" })), fauxAssistantMessage("must not be sent"),
    fauxAssistantMessage("must not be warmed"),
  ]);
  // Pi 1.1 starts an independent replay timer even for the aborted stream.
  // A 10.5-second cache lifetime triggers its first decision at 500 ms.
  await delay(650);
  assert.equal(decisions, 1);
  assert.equal(requests.length, 1);
  assert.ok(!sessionManager.getBranch().some(entry => entry.type === "usage"));
  const faults = sessionManager.getBranch().filter(entry => entry.customType === "spine.fault.v1");
  assert.equal(faults.length, 1);
  assert.equal(faults[0].data.hook, "context_with_system");
  assert.equal(faults[0].data.errors[0].message, "scope interpolation failed");
});

test("Pi AgentSession: replay, navigation and a compact epoch use only the selected cursor", async t => {
  const cursors = [];
  const options = {
    onSessionReady({ scopeCursor }) { cursors.push(scopeCursor); },
    compaction({ event }) {
      const { firstKeptEntryId, tokensBefore } = event.preparation;
      return { compaction: { summary: 'checkpoint <spine_scope id="999">', firstKeptEntryId, tokensBefore } };
    },
  };
  const initial = await fixture(t, reasoning, options);
  const done = fauxAssistantMessage("pause");
  await initial.run([assistant(call("open-A", "spine_open", { goal: "scope_A" })), done]);
  const leafA = initial.sessionManager.getLeafId();
  await initial.run([assistant(call("open-B", "spine_open", { goal: "scope_B" })), done]);
  const resumed = await fixture(t, reasoning, options, initial.snapshot());
  const [afterRestart] = await resumed.run([done]);
  assert.equal((await resumed.session.navigateTree(leafA)).cancelled, false);
  const [afterTree] = await resumed.run([done]);
  await resumed.session.compact();
  const [afterCompact] = await resumed.run([done]);
  const replay = await fixture(t, reasoning, options, resumed.snapshot());
  const [afterReplay] = await replay.run([done]);
  assert.deepEqual(cursors, [[1], [1, 1, 1], [1, 1], [2]]);
  for (const [request, goal] of [[afterRestart, "scope_B"], [afterTree, "scope_A"], [afterCompact, null], [afterReplay, null]]) {
    const { input } = await serialize(reasoning, request);
    checkPairs(input);
    const developer = input.filter(m => m.role === "developer").map(m => m.content).join("\n");
    assert.doesNotMatch(developer, /checkpoint|999/);
    assert.deepEqual(developer.match(/scope_[AB]/g), goal ? [goal] : null);
    if (!goal) assert.doesNotMatch(developer, /<spine_scope /);
  }
});

test("child prefix: inherited cursor, local work and return survive both native serializers", async t => {
  const initial = await fixture(t, reasoning);
  const done = fauxAssistantMessage("pause");
  await initial.run([assistant(call("parent", "spine_open", { goal: "inherited_goal" })), done]);
  const entries = initial.snapshot();
  // The same prefix and typed header as writeChildPrefixSession, before the
  // spawning sampling. The RPC tests exercise the actual executor and budget.
  Object.assign(entries[0], { birth: [1, 1, 2], inheritedEntryCount: entries.length - 1 });
  const child = await fixture(t, reasoning, {}, entries);
  const requests = await child.run([
    assistant(call("inherited", "spine_close", { memory: "not my node" })),
    assistant(call("local", "spine_open", { goal: "local_goal" })),
    assistant(call("local-close", "spine_close", { memory: "terminal_secret" })), done,
  ]);
  assert.equal(requests.length, 4);
  assert.ok(requests[1].messages.some(m => m.role === "toolResult" && m.toolCallId === "inherited" && m.isError));
  for (const model of [flash, reasoning]) {
    for (const [i, request] of requests.entries()) {
      const payload = await serialize(model, request);
      const items = payload.messages ?? payload.input;
      checkPairs(items);
      const instructions = items.filter(m => m.role === (model === flash ? "system" : "developer"))
        .map(m => m.content).join("\n");
      assert.equal(instructions.match(/<spine_scope /g)?.length, 1);
      assert.doesNotMatch(instructions, /inherited_goal|not my node|terminal_secret|edited-user/);
      if (i === 2) assert.match(instructions, /<spine_scope id="1\.1\.1"[^>]+local_goal/);
      else assert.match(instructions, /<spine_scope id="1\.1" assignment="1\.1\.2">/);
    }
  }
});

const committed = entries => entries.flatMap(e => e.data?.record?.type === "sampling_commit"
  ? e.data.record.record.executions.map(x => x.origin.execution_ref) : []);

for (const [kind, cleared] of [["null", { content: null }], ["missing", {}], ["empty", { content: [] }]]) {
  test(`Pi AgentSession: a failed Next with ${kind} content stays empty without faulting`, async t => {
    const first = await fixture(t, reasoning, {}, undefined, pi => {
      pi.on("tool_result", e => e.toolCallId === "move" ? { isError: true } : undefined);
      pi.on("message_end", ({ message }) => {
        if (message.toolCallId !== "move") return;
        const { content, ...rest } = message;
        return { message: { ...rest, ...cleared } };
      });
    });
    const done = fauxAssistantMessage("pause");
    const live = await first.run([
      assistant(call("open", "spine_open", { goal: "A" })),
      assistant(call("move", "spine_next", { goal: "B", memory: "A-result" })), done,
    ]);
    const history = first.snapshot();
    assert.deepEqual(history.filter(e => e.customType === "spine.fault.v1"), []);
    assert.deepEqual(committed(history), ["open"]);
    const [continued] = await first.run([done]);
    const restored = await fixture(t, reasoning, {}, history);
    const [replayed] = await restored.run([done]);
    for (const messages of [history.map(e => e.message), live[2].messages, continued.messages, replayed.messages]) {
      const receipt = messages.find(m => m?.toolCallId === "move");
      assert.equal(receipt.isError, true);
      assert.deepEqual(receipt.content, []);
    }
  });
}

for (const model of [flash, reasoning]) {
  for (const [outcome, override] of [
    ["success", undefined],
    ["error flag only", { isError: true }],
    ["split error", { isError: true }],
    ["custom error", { isError: true, content: [{ type: "text", text: "move denied by fixture" }] }],
  ]) test(`Pi AgentSession: Next receipt on ${model.id} agrees with the commit across replay (${outcome})`, async t => {
    const first = await fixture(t, model, {}, undefined, pi => {
      pi.on("tool_result", e => {
        if (e.toolCallId !== "move") return;
        if (outcome !== "split error") return override;
        return { ...override, content: e.content[0].text.split("\n").map(text => ({ type: "text", text })) };
      });
    });
    const next = id => assistant(call(id, "spine_next", { goal: "B", memory: "A-unique" }));
    const done = fauxAssistantMessage("pause");
    const live = await first.run([
      assistant(call("open", "spine_open", { goal: "A" })), assistant(probe("evidence")), next("move"), done,
    ]);
    const history = first.snapshot();
    const failed = override !== undefined;
    assert.deepEqual(committed(history), failed ? ["open"] : ["open", "move"]);
    const receipt = history.find(e => e.message?.toolCallId === "move").message;
    assert.equal(receipt.isError, failed);
    const text = receipt.content.map(part => part.text).join("\n");
    const restored = await fixture(t, model, {}, history);
    const resumed = await restored.run([
      ...(failed ? [next("retry")] : []),
      assistant(probe("work-B")), assistant(call("close", "spine_close", { memory: "B-unique" })),
      assistant(probe("root")), done,
    ]);
    assert.deepEqual(committed(restored.snapshot()), ["open", failed ? "retry" : "move", "close"]);
    // Neither native format sends Pi's isError flag alongside the text.
    for (const request of [live.at(-1), resumed[0]]) {
      const body = await serialize(model, request);
      const items = body.input ?? body.messages;
      checkPairs(items);
      const result = items.find(m => m.tool_call_id === "move" ||
        (m.type === "function_call_output" && m.call_id === "move"));
      assert.equal(result?.output ?? result?.content, text);
    }
    if (!failed) {
      assert.match(text, /memory is recorded.*next node is open/);
    } else if (override.content) {
      assert.equal(text, "move denied by fixture");
    } else {
      assert.doesNotMatch(text, /memory is recorded|next node is open|<spine_node /);
      assert.match(text, /fail|not (?:applied|committed)/i);
      assert.match(text, /\b1\.1\b/);
    }
    const final = await serialize(model, resumed.at(-1));
    const memories = (final.input ?? final.messages).flatMap(m => Array.isArray(m.content)
      ? m.content.map(part => part.text) : [m.content]).filter(s => s?.startsWith("<spine_memory "));
    assert.deepEqual(memories, [
      '<spine_memory node_id="1.1">\nA-unique\n</spine_memory>',
      '<spine_memory node_id="1.2">\nB-unique\n</spine_memory>',
    ]);
  });
}
