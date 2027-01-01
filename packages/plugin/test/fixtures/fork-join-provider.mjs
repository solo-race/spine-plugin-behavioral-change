import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { appendFileSync } from "node:fs";

export default function(pi) {
  let requests = 0;
  pi.registerProvider("spine-fixture", {
    baseUrl: "http://127.0.0.1:1",
    apiKey: "fixture-not-a-real-credential",
    api: "spine-fixture-api",
    models: [{
      id: "fixture", name: "Offline fixture", reasoning: false, input: ["text"],
      contextWindow: 100000, maxTokens: 1000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const transcript = JSON.stringify(context.messages);
      const child = context.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes("Assignment:"));
      const id = child ? (transcript.includes("You are: alpha") ? "alpha" : "beta") : "parent";
      const log = point => appendFileSync(process.env.SPINE_FIXTURE_LOG, JSON.stringify({ id, point, requests, at: Date.now(), transcript }) + "\n");
      requests++;
      log("request");
      void (async () => {
        if (child) await new Promise(resolve => setTimeout(resolve, id === "alpha" ? 1200 : 400));
        if (id === "beta" && process.env.SPINE_FIXTURE_FAILURE === "1") process.exit(17);
        let content, stopReason;
        if (!child && requests === 1) {
          content = [{ type: "toolCall", id: "spawn-call", name: "spine_spawn", arguments: {
            tasks: [{ summary: "alpha", prompt: "return alpha" }, { summary: "beta", prompt: "return beta" }],
          }}];
          stopReason = "toolUse";
        } else {
          content = [{ type: "text", text: child ? id + " memory" : "joined" }];
          stopReason = "stop";
        }
        const output = { role: "assistant", content, provider: model.provider, model: model.id, api: model.api,
          usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason, timestamp: Date.now() };
        log("done");
        stream.push({ type: "done", reason: stopReason, message: output });
        stream.end();
      })();
      return stream;
    },
  });
}
