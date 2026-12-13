import { createHash, randomUUID } from "node:crypto";
import { contentText, getCurrentSystemMessage, type Message } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

// Pi persists responseId in the assistant entry, including across /resume. The
// unique suffix distinguishes checkpoints in the same mutable CLI conversation.
export function scopeFor(sessionId: string, cwd: string, model: string) {
  const hash = createHash("sha256").update(JSON.stringify([sessionId, cwd, model])).digest("hex");
  return `agy:${hash}:`;
}

export function checkpoint(scope: string, id: string) {
  return `${scope}${id}:${randomUUID()}`;
}

export function continuation(messages: Message[], entries: SessionEntry[], scope: string) {
  const index = messages.findLastIndex(m => m.role === "assistant" && m.provider === "agy" &&
    m.responseId?.startsWith(scope));
  const anchor = messages[index];
  if (anchor?.role !== "assistant" || !anchor.responseId) return;
  const id = anchor.responseId.slice(scope.length).split(":")[0];
  if (!id) return;

  // A rewind can leave a later turn on a sibling branch in the CLI's linear
  // history. Only resume the actual tip, never that conversation's older state.
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "context_edit" || (entry.type === "custom" &&
        entry.customType === "agy-reset" && entry.data === scope)) return;
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const responseId = entry.message.responseId;
    if (!responseId?.startsWith(`${scope}${id}:`)) continue;
    if (responseId === anchor.responseId) return { id, index };
    return;
  }
}

// agy has its own tool declarations, skills, working directory and model identity.
const piOnly = new Set(["tools", "docs", "skills", "model", "cwd", "codemode"]);
function instructions(messages: Message[]) {
  const system = getCurrentSystemMessage(messages);
  if (!system) return "";
  const sections = Object.entries(system.sections ?? {}).filter(([key]) => !piOnly.has(key));
  return [contentText(system.content), ...sections.map(([, text]) => text)].filter(Boolean).join("\n\n");
}

export function buildPrompt(messages: Message[], after = -1) {
  const delta = messages.slice(after + 1);
  const last = delta.findLast(m => m.role !== "system");
  if (!last || last.role === "assistant") throw new Error("No new input for agy");
  if (Array.isArray(last.content) && last.content.some(block => block.type === "image")) {
    throw new Error("The agy provider currently accepts text only.");
  }
  const request = contentText(last.content, "\n");
  if (!request.trim()) throw new Error("Empty input for agy");

  const parts: string[] = [];
  if (after < 0 || delta.some(m => m.role === "system")) {
    const current = instructions(messages);
    if (current && (after < 0 || current !== instructions(messages.slice(0, after + 1)))) {
      parts.push(`Session instructions:\n${current}`);
    }
  }
  const history: string[] = [];
  for (const m of delta) {
    if (m === last) break;
    if (m.role !== "user" && m.role !== "assistant") continue;
    const text = contentText(m.content, "\n");
    if (text) history.push(`${m.role}: ${text}`);
  }
  if (history.length) parts.push(`Previous Pi messages (context only):\n${history.join("\n\n")}`);
  if (last.role === "toolResult") parts.push(`Tool result from ${last.toolName}:`);
  if (!parts.length && !request.trimStart().startsWith("/")) return request;
  return [...parts, `Current input:\n${request}`].join("\n\n");
}
