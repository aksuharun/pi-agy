import { Acp, type Approve } from "./acp.ts";
import { execFile, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { Model, ModelThinkingLevel, StreamOptions } from "@earendil-works/pi-ai";

// A cold agy models call takes seconds. Keep only its public TSV listing on disk.
export async function discoverModels(agentDir: string, force = false, signal?: AbortSignal) {
  const dir = join(agentDir, "cache");
  const path = join(dir, "agy-models.tsv");
  if (!force) {
    try {
      if (Date.now() - (await stat(path)).mtimeMs < 60 * 60_000) {
        return parseModels(await readFile(path, "utf8"));
      }
    } catch { /* Missing or invalid cache: ask the CLI. */ }
  }
  const { stdout } = await promisify(execFile)("agy", ["models"], { signal, timeout: 10_000 });
  const models = parseModels(stdout);
  try {
    await mkdir(dir, { recursive: true });
    // Cache the CLI rows, not the grouped Pi models: each row identifies a supported effort.
    await writeFile(path, stdout, { mode: 0o600 });
  } catch { /* The agent directory may be read-only. */ }
  return models;
}

export function parseModels(stdout: string) {
  const models = new Map<string, Model<"agy-cli">>();
  for (const line of stdout.split(/\r?\n/)) {
    const [cliId, label] = line.split("\t");
    if (!cliId || !label) continue;
    const variant = /^(.+)-(none|off|minimal|low|medium|high|xhigh|max)$/.exec(cliId);
    const id = variant?.[1] ?? cliId;
    const name = variant ? label.replace(/\s*\((none|off|minimal|low|medium|high|xhigh|max)\)$/i, "") : label;
    const model: Model<"agy-cli"> = models.get(id) ?? {
      id, name, provider: "agy", api: "agy-cli", baseUrl: "cli://agy",
      input: ["text"], reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      // agy models does not advertise limits. These are Pi budgeting defaults.
      contextWindow: 200_000, maxTokens: 32_000,
    };
    if (variant) {
      const level = (variant[2] === "none" ? "off" : variant[2]) as ModelThinkingLevel;
      // Pi treats omitted levels through high as supported. Explicitly hide
      // missing levels, then map each advertised level to its exact CLI ID.
      model.thinkingLevelMap ??= {
        off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null,
      };
      model.thinkingLevelMap[level] = cliId;
      if (level !== "off") model.reasoning = true;
    }
    models.set(id, model);
  }
  if (!models.size) throw new Error("No Antigravity models found. Check `agy login` and `agy models`.");
  return [...models.values()];
}

export type Mode = "plan" | "accept-edits";
export interface Request {
  model: string;
  mode: Mode;
  conversationId?: string;
  approve?: Approve;
}

export interface Input {
  event: "user";
  message: { role: "user"; content: string };
}

interface Tokens {
  input_tokens: number;
  output_tokens: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
}

export interface AgyEvent {
  event: string;
  conversation_id?: string;
  context?: { used: number; size?: number };
  progress?: string;
  step_update?: {
    step_type: string;
    state: string;
    text_delta?: string;
    usage?: Tokens;
  };
  result?: {
    conversation_id: string;
    status: string;
    response: string;
    error?: string;
    finished_reason?: string;
    denied_actions?: { action: string; display_name?: string }[];
  };
}

// One process can handle multiple NDJSON turns. Never share a reader between
// simultaneous calls, or write an unrelated prompt into an existing conversation.
export class Conversation {
  private readonly child;
  private readonly acp?: Acp;
  private readonly lifetime = new AbortController();
  private readonly lines;
  private readonly model;
  private readonly mode;
  private readonly cwd;
  private readonly env;
  private id?: string;
  private failure?: Error;
  private stderr = "";
  private closed = false;
  private idle?: NodeJS.Timeout;
  private running = false;

  get busy() { return this.running; }

  constructor(request: Request, cwd: string, env: StreamOptions["env"]) {
    this.model = request.model;
    this.mode = request.mode;
    this.cwd = cwd;
    this.env = JSON.stringify(env);
    this.id = request.conversationId;
    const args = request.approve ? ["acp"] : ["--model", this.model, "--mode", this.mode,
      "--input-format", "stream-json", "--output-format", "stream-json"];
    if (this.id && !request.approve) args.push("-r", this.id);
    // A logical PWD can make agy treat writes under the real workspace as
    // outside it, requiring approval that its headless transport cannot request.
    const directory = realpathSync(cwd);
    this.child = spawn("agy", args, { cwd: directory, env: { ...process.env, ...env, PWD: directory } });
    this.child.stderr.setEncoding("utf8").on("data", chunk => {
      this.stderr = (this.stderr + chunk).slice(-2048);
    });
    const fail = (err: Error) => { this.failure = err; this.close(); };
    this.child.once("error", fail);
    this.child.stdin.on("error", fail);
    this.child.once("close", () => { this.closed = true; this.lifetime.abort(); clearTimeout(this.idle); });
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
    if (request.approve) {
      this.acp = new Acp(request, directory, packet => {
        this.child.stdin.write(JSON.stringify(packet) + "\n");
      }, () => this.readLine(), this.lifetime.signal);
    }
  }

  private async readLine() {
    while (true) {
      const line = await this.lines.next();
      if (line.done) throw this.failure ?? new Error(this.stderr.trim() || "agy exited before returning a result");
      if (line.value.trim()) return line.value;
    }
  }

  matches(request: Request, cwd: string, env: StreamOptions["env"]) {
    return !this.closed && !this.busy && !!this.id && this.id === request.conversationId &&
      !!this.acp === !!request.approve && this.model === request.model && this.mode === request.mode && this.cwd === cwd &&
      this.env === JSON.stringify(env);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idle);
    this.lifetime.abort();
    this.child.stdin.end();
    if (this.busy) this.child.kill("SIGTERM");
    const kill = setTimeout(() => this.child.kill("SIGKILL"), 2000);
    kill.unref();
    this.child.once("close", () => clearTimeout(kill));
  }

  async turn(input: Input, signal: AbortSignal | undefined, onEvent: (event: AgyEvent) => Promise<void>) {
    if (this.busy || this.closed) throw new Error("Antigravity conversation unavailable");
    this.running = true;
    clearTimeout(this.idle);
    const abort = () => this.close();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      signal?.throwIfAborted();
      this.id = this.acp ? await this.acp.turn(input.message.content, onEvent) : await this.printTurn(input, signal, onEvent);
      signal?.throwIfAborted();
      this.idle = setTimeout(() => this.close(), 5 * 60_000);
      this.idle.unref();
      return this.id;
    } catch (error) {
      this.close();
      throw error;
    } finally {
      this.running = false;
      signal?.removeEventListener("abort", abort);
    }
  }

  private async printTurn(input: Input, signal: AbortSignal | undefined, onEvent: (event: AgyEvent) => Promise<void>) {
    this.child.stdin.write(JSON.stringify(input) + "\n");
    while (true) {
      const line = await this.readLine();
      signal?.throwIfAborted();
      let event: AgyEvent;
      try {
        event = JSON.parse(line);
      } catch {
        throw new Error("Malformed JSON in agy output");
      }
      const id = event.conversation_id || event.result?.conversation_id;
      if (id && this.id && id !== this.id) throw new Error("agy returned a different conversation ID");
      if (id) this.id = id;
      await onEvent(event);
      signal?.throwIfAborted();
      if (event.event !== "result") continue;
      const result = event.result;
      if (result?.status !== "SUCCESS" || result.finished_reason) {
        throw new Error(result?.error || result?.finished_reason || "agy returned an unsuccessful result");
      }
      if (typeof this.id !== "string" || !this.id) throw new Error("agy did not return a conversation ID");
      return this.id;
    }
  }
}
