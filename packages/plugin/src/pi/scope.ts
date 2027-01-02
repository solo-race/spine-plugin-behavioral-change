import { isDeepStrictEqual } from "node:util";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import type { NodeSnapshot, SpineProjection } from "@spinejit/spine-sdk";
import { spineNodeText } from "@spinejit/spine-sdk/host";
import type { MaterializedPiContextCell, PiAgentMessage, PiToolCall } from "./messages.js";
import type { PiReplaySource } from "./recovery.js";

type Messages = ContextEvent["messages"];
const SECTION = "spine.scope";

export interface ScopeAnchor {
  readonly id: string;
  readonly message: PiAgentMessage;
  readonly call: Pick<PiToolCall, "id" | "name">;
}

/**
 * Keep the source link across Pi's two context phases, not on the message or
 * in the archive. Node.start is the boundary of the entire creating response,
 * even for Next and for a provider that reuses a call id. The commit
 * distinguishes the winner from a vetoed call with the same goal.
 */
export function scopeAnchor(
  projection: SpineProjection,
  sources: readonly PiReplaySource[],
  cells: readonly MaterializedPiContextCell[],
  calls: ReadonlyMap<string, PiToolCall | undefined>,
  canAnchor?: (entryId: string) => boolean,
): ScopeAnchor | undefined {
  const id = projection.cursor.join(".");
  const node = projection.nodes.find(n => n.id.join(".") === id);
  if (node?.kind !== "Task") return;
  const source = sources.find(s => s.boundary === node.start);
  if (!source?.entryId || source.message.role !== "assistant") return;
  if (canAnchor && !canAnchor(source.entryId)) return;
  const call = calls.get(source.entryId);
  if (call?.name !== "spine_open" && call?.name !== "spine_next") return;
  const cell = cells.find(({ origin }) => origin.type === "entry" && origin.entryId === source.entryId);
  if (cell?.message.role === "assistant") return { id, message: cell.message, call: { id: call.id, name: call.name } };
}

function position(messages: Messages, anchor: ScopeAnchor | undefined, id: string): number {
  if (anchor?.id !== id) return -1;
  // Pi normally keeps the returned objects. If another handler cloned them,
  // accept a unique whole-message match only. Never match on tool id or text.
  const direct = messages.findIndex(message => message === anchor.message);
  if (direct >= 0) return direct;
  let copy = -1;
  for (const [index, message] of messages.entries()) {
    if (message.role !== "assistant") continue;
    if (!isDeepStrictEqual(message, anchor.message)) continue;
    if (copy >= 0) return -1;
    copy = index;
  }
  return copy;
}

function attribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Remove our own patch before replaying it, including after a native collapse. */
function withoutScope(messages: Messages): Messages {
  return messages.flatMap((message, index): Messages => {
    if (message.role !== "system" || !message.sections || !(SECTION in message.sections)) return [message];
    const { sections: { [SECTION]: _previous, ...sections }, ...rest } = message;
    if (Object.keys(sections).length > 0) return [{ ...rest, sections }];
    if (index !== 0 && rest.content === "" && !rest.toolsAdded && !rest.toolsRemoved) return [];
    return [rest];
  });
}

/** Pi discards all system sections on forced requests. Switch the rules
 * between the section and the current task's request-only receipt copy.
 * Match one intact descriptor, preserving notes in this or other blocks. */
function projectReceipt(
  messages: Messages, at: number, call: ScopeAnchor["call"], node: NodeSnapshot, prompt: string, forced: boolean,
): void {
  if (!node.summary || !prompt) return;
  for (let i = at + 1; i < messages.length; i++) {
    const result = messages[i]!;
    if (result.role === "system") continue;
    if (result.role !== "toolResult") break;
    if (result.toolCallId !== call.id || result.toolName !== call.name) continue;
    if (result.isError !== false) return;
    const from = spineNodeText(node.id, node.summary, "Opened", forced ? "" : prompt);
    const to = spineNodeText(node.id, node.summary, "Opened", forced ? prompt : "");
    let content: typeof result.content | undefined;
    for (const [index, part] of result.content.entries()) {
      if (part.type !== "text") continue;
      if (part.text.includes(to)) return;
      const offset = part.text.indexOf(from);
      if (offset < 0) continue;
      if (content || offset !== part.text.lastIndexOf(from)) return;
      content = result.content.slice();
      content[index] = { ...part, text: part.text.replace(from, () => to) };
    }
    if (content) messages[i] = { ...result, content };
    return;
  }
}

/**
 * A request-only named section. pi-ai will either render this update in place
 * or fold it into the leading prompt, using the provider's actual capabilities.
 */
export function projectScope(
  input: Messages,
  projection: SpineProjection,
  anchor: ScopeAnchor | undefined,
  birth: readonly number[] | undefined,
  nodePrompt: () => string,
  forced: boolean,
): Messages {
  const messages = withoutScope(input);
  const id = projection.cursor.join(".");
  const node = projection.nodes.find(n => n.id.join(".") === id);
  if (!node || node.status !== "Live") throw new Error("Pi Spine has no live cursor");
  const root = node.kind === "RootEpoch";
  let at = -1;
  let scope: string;
  if (birth && (root || birth.slice(0, -1).join(".") === id)) {
    // Child prefixes stop before the Spawn sampling. The inherited cursor
    // belongs to the parent; after compaction a fresh epoch root replaces it.
    if (!birth.every(Number.isSafeInteger)) throw new Error("Invalid Pi Spine child birth");
    scope = `<spine_scope id="${id}" assignment="${birth.join(".")}">
Your assigned work is already an active scope. Do not close or replace the inherited node. Open only genuine subtasks; return your result in a final reply.
</spine_scope>`;
  } else {
    if (root) return messages;
    if (node.kind !== "Task" || !node.parent) throw new Error("Invalid Pi Spine task cursor");
    at = position(messages, anchor, id);
    // The goal comes only from the committed tree. A removed, ambiguous or
    // edited opening must not bring redacted text back or elevate new text.
    const opening = messages[at];
    const call = anchor?.call;
    const visible = call && opening?.role === "assistant" && opening.content.some(part =>
      part.type === "toolCall" && part.id === call.id && part.name === call.name &&
      typeof part.arguments.goal === "string" && part.arguments.goal.trim() === node.summary);
    const prompt = nodePrompt().trim();
    if (visible) projectReceipt(messages, at, call, node, prompt, forced);
    if (forced) return messages;
    if (!visible) at = -1;
    const goal = visible && node.summary ? ` summary="${attribute(node.summary)}"` : "";
    scope = `<spine_scope id="${id}" parent="${node.parent.join(".")}"${goal}>
${prompt}
</spine_scope>`;
  }
  // Without a reliable creation anchor, patch the leading system rather
  // than risk inserting an instruction inside a call/result group.
  const head = messages[0];
  if (at < 0 && head?.role === "system") {
    messages[0] = { ...head, sections: { ...head.sections, [SECTION]: scope } };
  } else {
    messages.splice(Math.max(at, 0), 0, { role: "system", content: "", sections: { [SECTION]: scope }, timestamp: 0 });
  }
  return messages;
}
