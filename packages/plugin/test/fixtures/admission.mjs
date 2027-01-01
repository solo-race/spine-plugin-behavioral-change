import { createPiExtension } from "../../dist/pi/extension.js";
import { Type } from "typebox";

export default function (pi) {
  const trace = (step, id) => pi.appendEntry("admission.trace", { step, id });
  createPiExtension({
    onSamplingCommit({ commit }) { trace("commit", commit.projection.cursor.join(".")); },
    childInvocation() { trace("unexpected-child"); throw new Error("no children expected"); },
  })({
    ...pi,
    registerTool(tool) {
      pi.registerTool({
        ...tool,
        async execute(id, ...args) {
          trace("execute", id);
          if (id === "failed") throw new Error("controlled execution failure");
          return tool.execute(id, ...args);
        },
      });
    },
  });

  // These run *after* Spine. A veto skips execute and tool_result entirely.
  pi.on("message_end", ({ message }) => {
    if (message.role === "assistant") {
      trace("assistant", message.content.map(c => c.id).join(","));
      // Pi executes the final replacement, not the version Spine saw earlier.
      if (message.content[0]?.id === "edited-spawn") {
        return { message: { ...message, content: [...message.content,
          { type: "toolCall", id: "added-open", name: "spine_open", arguments: { goal: "added-open" } }] } };
      }
      if (message.content[0]?.id === "edited-close") {
        return { message: { ...message, content: [...message.content,
          { type: "toolCall", id: "added-ping", name: "ping", arguments: {} }] } };
      }
    }
    if (message.role === "toolResult") trace("end", message.toolCallId);
  });
  pi.on("tool_call", ({ toolCallId: id }) => {
    trace("call", id);
    if (id === "veto" || id === "spawn-veto") return { block: true, reason: "later veto" };
  });
  pi.on("tool_result", ({ toolCallId: id }) => {
    trace("result", id);
    if (id === "denied") return { isError: true, content: [{ type: "text", text: "forced error" }] };
  });

  pi.registerTool({
    name: "ping", label: "Ping", description: "ordinary tool", parameters: Type.Object({}),
    async execute() { return { content: [{ type: "text", text: "pong" }], details: {} }; },
  });
  pi.registerTool({
    name: "probe", label: "Probe", description: "nested calls", parameters: Type.Object({}),
    async execute(_id, _params, _signal, _update, ctx) {
      const results = {};
      for (const name of ["spine_open", "spine_close", "spine_next", "spine_spawn", "ping"]) {
        const { isError, result } = await ctx.executeTool(name, {});
        results[name] = { isError, text: result.content[0].text };
      }
      return { content: [{ type: "text", text: "checked" }], details: results };
    },
  });
}
