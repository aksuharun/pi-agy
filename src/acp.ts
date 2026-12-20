import type { AgyEvent, Request } from "./cli.ts";

export type Approve = (details: string, signal: AbortSignal) => Promise<boolean>;

interface Permission {
  sessionId: string;
  toolCall: { name?: string; title?: string; rawInput?: unknown };
  options: { kind: string; optionId: string }[];
}

interface Reply {
  sessionId?: string;
  stopReason?: string;
  usage?: {
    inputTokens: number; outputTokens: number; thoughtTokens?: number;
    cachedReadTokens?: number; cachedWriteTokens?: number;
  };
}

interface Update {
  sessionUpdate: string;
  content?: { type: string; text?: string };
  used?: number;
  size?: number;
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
  rawInput?: Record<string, unknown>;
  locations?: { path: string }[];
  entries?: { status: string; content: string }[];
}

type Packet = { id?: number | string; result?: Reply; error?: { message: string } } & (
  | { method: "session/request_permission"; params: Permission }
  | { method: "session/update"; params: { sessionId: string; update: Update } }
  | { method?: undefined }
);

// agy acp uses newline-delimited JSON-RPC. Only one client request is in flight,
// but the server can send notifications and permission requests before replying.
export class Acp {
  private sequence = 0;
  private sessionId?: string;
  private denied = false;

  private readonly request: Request;
  private readonly cwd: string;
  private readonly send: (packet: object) => void;
  private readonly read: () => Promise<string>;
  private readonly signal: AbortSignal;

  constructor(request: Request, cwd: string, send: (packet: object) => void, read: () => Promise<string>, signal: AbortSignal) {
    this.request = request;
    this.cwd = cwd;
    this.send = send;
    this.read = read;
    this.signal = signal;
  }

  private async permission(params: Permission) {
    const allow = params.options.find(o => o.kind === "allow_once");
    const reject = params.options.find(o => o.kind === "reject_once");
    const tool = params.toolCall;
    // Show the actual arguments, not just a model-supplied summary. Escape
    // control characters so terminal sequences cannot disguise the request.
    const details = JSON.stringify({ name: tool.name, title: tool.title, input: tool.rawInput }, null, 2)
      .replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
    const approved = allow && tool.rawInput != null && await this.request.approve?.(details, this.signal);
    this.signal.throwIfAborted();
    if (!approved) this.denied = true;
    const choice = approved ? allow : reject;
    return { outcome: choice ? { outcome: "selected", optionId: choice.optionId } : { outcome: "cancelled" } };
  }

  private readonly tools = new Map<string, string>();

  private update(update: Update): AgyEvent | undefined {
    const { sessionUpdate, content, used, size, toolCallId, rawInput } = update;
    if (sessionUpdate === "usage_update" && typeof used === "number" && Number.isSafeInteger(used) && used >= 0) {
      return { event: sessionUpdate, context: { used, size } };
    }
    if ((sessionUpdate === "agent_message_chunk" || sessionUpdate === "agent_thought_chunk") &&
        content?.type === "text" && content.text) {
      return { event: "step_update", step_update: {
        step_type: sessionUpdate === "agent_message_chunk" ? "agent_response" : "thinking",
        state: "ACTIVE", text_delta: content.text,
      } };
    }
    if (sessionUpdate === "plan") {
      const active = update.entries?.find(entry => entry.status === "in_progress") ??
        update.entries?.find(entry => entry.status === "pending");
      return { event: sessionUpdate, progress: active ? "Plan: " + active.content : "Plan complete" };
    }
    if (sessionUpdate !== "tool_call" && sessionUpdate !== "tool_call_update") return;
    const detail = rawInput?.CommandLine ?? rawInput?.command ?? rawInput?.AbsolutePath ??
      rawInput?.TargetFile ?? rawInput?.path ?? update.locations?.[0]?.path;
    const previous = toolCallId && this.tools.get(toolCallId);
    const title = update.title || previous || update.kind || "Tool";
    const label = typeof detail === "string" && !title.includes(detail) ? title + ": " + detail : title;
    if (toolCallId) this.tools.set(toolCallId, label);
    return { event: sessionUpdate, progress: (update.status ?? "running") + " · " + label };
  }

  private async call(method: string, params: object, emit?: (event: AgyEvent) => Promise<void>): Promise<Reply> {
    const id = ++this.sequence;
    this.send({ jsonrpc: "2.0", id, method, params });
    while (true) {
      const packet: Packet = JSON.parse(await this.read());
      this.signal.throwIfAborted();
      if (!packet.method) {
        if (packet.id !== id) throw new Error("Unexpected agy ACP response ID");
        if (packet.error) throw new Error(`${method}: ${packet.error.message}`);
        return packet.result ?? {};
      }
      if (packet.id !== undefined) {
        const response = packet.method === "session/request_permission" && emit && packet.params.sessionId === this.sessionId
          ? { result: await this.permission(packet.params) }
          : { error: { code: -32601, message: "Unsupported ACP request" } };
        this.send({ jsonrpc: "2.0", id: packet.id, ...response });
      } else if (emit && packet.method === "session/update" && packet.params.sessionId === this.sessionId) {
        const event = this.update(packet.params.update);
        if (event) await emit(event);
      }
    }
  }

  async turn(text: string, emit: (event: AgyEvent) => Promise<void>) {
    if (!this.sessionId) {
      await this.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const sessionId = this.request.conversationId;
      const result = await this.call(sessionId ? "session/resume" : "session/new", {
        cwd: this.cwd, mcpServers: [], sessionId,
      });
      if (sessionId && result.sessionId && result.sessionId !== sessionId) throw new Error("ACP session mismatch");
      this.sessionId = sessionId ?? result.sessionId;
      if (!this.sessionId) throw new Error("Missing agy ACP session ID");
      await this.call("session/set_model", { sessionId: this.sessionId, modelId: this.request.model });
      await this.call("session/set_mode", { sessionId: this.sessionId, modeId: this.request.mode });
    }
    this.denied = false;
    this.tools.clear();
    const sessionId = this.sessionId;
    await emit({ event: "init", conversation_id: sessionId });
    const { stopReason, usage } = await this.call("session/prompt", {
      sessionId, prompt: [{ type: "text", text }],
    }, emit);
    if (stopReason !== "end_turn") throw new Error(`Antigravity stopped: ${stopReason ?? "unknown"}`);
    if (usage) await emit({ event: "step_update", step_update: {
      step_type: "turn_usage", state: "DONE", usage: {
        input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, thinking_tokens: usage.thoughtTokens,
        cache_read_tokens: usage.cachedReadTokens, cache_write_tokens: usage.cachedWriteTokens,
      },
    } });
    await emit({ event: "result", result: {
      conversation_id: sessionId, status: "SUCCESS", response: this.denied ? "Tool request denied." : "",
    } });
    return sessionId;
  }
}
