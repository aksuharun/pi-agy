import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  calculateCost, clampThinkingLevel, createAssistantMessageEventStream,
  type AssistantMessage, type Model, type SimpleStreamOptions, type StreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Conversation, discoverModels, type AgyEvent, type Input, type Request } from "./src/cli.ts";
import { buildPrompt, checkpoint, continuation, scopeFor } from "./src/context.ts";
import { registerUsage } from "./src/usage.ts";

export default async function agy(pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  let models = await discoverModels(agentDir);
  let session: ExtensionContext | undefined;
  let worker: Conversation | undefined;

  registerUsage(pi);

  const settings = join(agentDir, "agy-settings.json");
  // Re-read on each permission request so other Pi processes see revocations.
  async function autoApprovalEnabled() {
    try {
      return JSON.parse(await readFile(settings, "utf8"))?.autoApprove === true;
    } catch (error) {
      // Only a missing preference can use the legacy environment default.
      return (error as NodeJS.ErrnoException).code === "ENOENT" && process.env.PI_AGY_AUTO_APPROVE === "true";
    }
  }
  const acceptsEdits = () => (process.env.PI_AGY_MODE ?? "accept-edits") === "accept-edits";
  pi.on("session_start", (_event, ctx) => {
    session = ctx;
  });
  pi.registerCommand("agy-auto-approve", {
    description: "Toggle or set automatic Antigravity tool approvals globally (on/off)",
    async handler(args, ctx) {
      if (ctx.mode !== "tui" || !ctx.hasUI || !acceptsEdits()) {
        ctx.ui.notify("Auto-approval requires interactive accept-edits mode.", "warning");
        return;
      }
      const value = args.trim();
      if (value && value !== "on" && value !== "off") {
        ctx.ui.notify("Usage: /agy-auto-approve [on|off]", "warning");
        return;
      }
      const autoApprove = value ? value === "on" : !(await autoApprovalEnabled());
      const temp = settings + "." + randomUUID();
      try {
        await mkdir(agentDir, { recursive: true, mode: 0o700 });
        await writeFile(temp, JSON.stringify({ autoApprove }) + "\n", { mode: 0o600, flag: "wx" });
        await rename(temp, settings);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => {});
        ctx.ui.notify("Could not save global auto-approval setting: " + String(error), "error");
        return;
      }
      ctx.ui.notify(autoApprove
        ? "Antigravity auto-approval is ON globally. Tools can run destructive commands without asking."
        : "Antigravity auto-approval is OFF globally.", autoApprove ? "warning" : "info");
    },
  });
  pi.on("session_shutdown", () => {
    worker?.close();
    worker = undefined;
    session = undefined;
  });
  pi.registerCommand("agy-reset", {
    description: "Start a fresh Antigravity conversation for the selected model on the next turn",
    async handler(_args, ctx) {
      if (ctx.model?.provider !== "agy" || !ctx.isIdle()) {
        ctx.ui.notify("Select an agy model and wait for the current turn to finish.", "warning");
        return;
      }
      worker?.close();
      pi.appendEntry("agy-reset", scopeFor(ctx.sessionManager.getSessionId(), ctx.cwd, ctx.model.id));
      ctx.ui.notify("Next turn starts a fresh agy conversation with the current Pi history.", "info");
    },
  });

  function stream(model: Model<string>, context: TranscriptContext, options: StreamOptions | SimpleStreamOptions = {}) {
    const events = createAssistantMessageEventStream();
    const output: AssistantMessage = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id,
      content: [], timestamp: Date.now(), stopReason: "pending",
      usage: {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    let started = false;
    let block: { type: "text"; text: string } | { type: "thinking"; thinking: string } | undefined;
    let hasText = false;
    let responseLength = 0;
    let contextUsed: number | undefined;
    let working: ExtensionContext["ui"]["setWorkingMessage"] | undefined;

    function finishBlock() {
      if (!block) return;
      const contentIndex = output.content.length - 1;
      if (block.type === "text") {
        events.push({ type: "text_end", contentIndex, content: block.text, partial: output });
      } else {
        events.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: output });
      }
      block = undefined;
    }

    function append(delta: string, type: "text" | "thinking" = "text") {
      if (block?.type !== type) {
        finishBlock();
        block = type === "text" ? { type, text: "" } : { type, thinking: "" };
        const contentIndex = output.content.push(block) - 1;
        events.push({ type: type === "text" ? "text_start" : "thinking_start", contentIndex, partial: output });
        working?.(type === "text" ? "Responding…" : "Thinking…");
      }
      const contentIndex = output.content.length - 1;
      if (block.type === "text") {
        block.text += delta;
        responseLength += delta.length;
        hasText ||= !!delta.trim();
        events.push({ type: "text_delta", contentIndex, delta, partial: output });
      } else {
        block.thinking += delta;
        events.push({ type: "thinking_delta", contentIndex, delta, partial: output });
      }
    }

    async function receive(event: AgyEvent) {
      if (!started) {
        // CLI transport: the first structured event acknowledges the local request.
        await options.onResponse?.({ status: 200, headers: {} }, model);
        events.push({ type: "start", partial: output });
        started = true;
      }
      await options.onProviderStreamEvent?.(event, model);
      if (event.context) {
        const { used, size } = event.context;
        contextUsed = Math.max(1, used);
        if (size && Number.isSafeInteger(size) && size > 0) {
          model.contextWindow = size;
          const listed = models.find(m => m.id === model.id);
          if (listed) listed.contextWindow = size;
        }
      }
      if (event.progress) {
        finishBlock();
        working?.(event.progress.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 160));
      }
      const step = event.step_update;
      if (step?.step_type === "thinking" && step.text_delta) append(step.text_delta, "thinking");
      if (step?.step_type === "agent_response" && step.text_delta) append(step.text_delta);
      const result = event.result;
      if (result?.response && !hasText) append(result.response);
      // Headless agy can complete the turn without text after denying a tool.
      if (!hasText && result?.status === "SUCCESS" && !result.finished_reason && result.denied_actions?.length) {
        const tools = [...new Set(result.denied_actions.map(denial => denial.display_name || denial.action))];
        append(`Antigravity denied a tool request (${tools.join(", ")}). The background CLI can't ask for approval. Run \`agy\` interactively to review the request, or perform the action yourself.`);
      }

      // result.usage is cumulative across resumed CLI turns. Only completed steps
      // belong to this request. Cached input is separate, thinking is in output.
      if (step?.state === "DONE" && step.usage) {
        const u = output.usage;
        u.input += step.usage.input_tokens ?? 0;
        u.output += step.usage.output_tokens ?? 0;
        u.cacheRead += step.usage.cache_read_tokens ?? 0;
        u.cacheWrite += step.usage.cache_write_tokens ?? 0;
        if (step.usage.thinking_tokens !== undefined) {
          u.reasoning = (u.reasoning ?? 0) + step.usage.thinking_tokens;
        }
        // Headless steps are individual calls; only the last call occupies context.
        // ACP instead reports aggregate usage for the whole agent turn.
        if (step.step_type === "agent_response") {
          u.totalTokens = (step.usage.input_tokens ?? 0) + (step.usage.output_tokens ?? 0) +
            (step.usage.cache_read_tokens ?? 0) + (step.usage.cache_write_tokens ?? 0);
        }
        calculateCost(model, u);
      }
    }

    async function run() {
      options.signal?.throwIfAborted();
      const cwd = session?.cwd ?? process.cwd();
      // One-off calls (e.g. compaction) must not advance the user's conversation.
      const scope = session && options.sessionId === session.sessionManager.getSessionId() &&
        !options.disableContinuation && options.cacheRetention !== "none"
        ? scopeFor(options.sessionId, cwd, model.id) : undefined;
      const previous = scope && session ? continuation(context.messages, session.sessionManager.getEntries(), scope) : undefined;
      const prompt = buildPrompt(context.messages, previous?.index);
      const payload: Input = { event: "user", message: { role: "user", content: prompt } };
      const replacement = await options.onPayload?.(payload, model);
      const input = (replacement === undefined ? payload : replacement) as typeof payload;
      if (input?.event !== "user" || input.message?.role !== "user" || typeof input.message.content !== "string") {
        throw new Error("Expected an agy text payload");
      }
      // Keep the Pi model and continuation scope stable. Only the CLI worker
      // changes when the user selects another thinking level.
      const reasoning = "reasoning" in options ? options.reasoning : undefined;
      const level = clampThinkingLevel(model, reasoning ?? (model.thinkingLevelMap?.off ? "off" : "medium"));
      const cliId = model.thinkingLevelMap?.[level] ?? model.id;
      if (model.reasoning) output.providerThinkingLevel = level;
      const ui = scope && session?.mode === "tui" && session.hasUI ? session.ui : undefined;
      if (ui) {
        working = message => ui.setWorkingMessage?.(message);
        working("Waiting for Antigravity…");
      }
      const mode = scope && acceptsEdits() ? "accept-edits" : "plan";
      const request: Request = {
        approve: ui ? async (details, signal) => {
          if (mode === "accept-edits" && await autoApprovalEnabled()) return true;
          const choice = await ui.select(`Antigravity: allow this request once?\n${details}`,
            ["Deny", "Allow once"], { signal, blockedKind: "permission" });
          return choice === "Allow once";
        } : undefined,
        model: cliId, conversationId: previous?.id,
        mode,
      };
      options.signal?.throwIfAborted();
      let client: Conversation;
      if (scope) {
        if (worker?.busy) throw new Error("An agy turn is already running");
        if (!worker?.matches(request, cwd, options.env)) {
          worker?.close();
          worker = new Conversation(request, cwd, options.env);
        }
        client = worker;
      } else {
        client = new Conversation(request, cwd, options.env);
      }
      try {
        const id = await client.turn(input, options.signal, receive);
        // Pi uses totalTokens for compaction. Never substitute aggregate cache
        // reads here. Reconstruct the public history even on delta-only resumes.
        output.usage.totalTokens = contextUsed ?? (output.usage.totalTokens ||
          Math.max(1, Math.ceil(((previous ? buildPrompt(context.messages) : prompt).length + responseLength) / 4)));
        if (scope) output.responseId = checkpoint(scope, id);
      } finally {
        if (!scope) client.close();
      }
    }

    void run().finally(() => {
      finishBlock();
      working?.();
    }).then(() => {
      output.stopReason = "stop";
      events.push({ type: "done", reason: "stop", message: output });
    }, error => {
      output.stopReason = options.signal?.aborted ? "aborted" : "error";
      output.errorMessage = error instanceof Error ? error.message : String(error);
      events.push({ type: "error", reason: output.stopReason, error: output });
    }).finally(() => events.end());
    return events;
  }

  pi.registerProvider({
    id: "agy", name: "Antigravity CLI",
    auth: { apiKey: { name: "agy login", async resolve() { return { auth: {}, source: "agy login" }; } } },
    getModels: () => models,
    async refreshModels(ctx) {
      if (!ctx.allowNetwork) return;
      const updated = await discoverModels(agentDir, ctx.force, ctx.signal);
      await ctx.publish({ update: () => { models = updated; } });
    },
    stream, streamSimple: stream,
  });
}
