import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseUsage, registerUsage } from "../src/usage.ts";

const snapshot = JSON.stringify({
  status: "SUCCESS",
  command: { data: { groups: [
    { name: "Claude and GPT models", buckets: [
      { window: "weekly", remaining_fraction: 1 },
      { window: "5h", remaining_fraction: 0 },
    ] },
    { name: "Gemini Models", buckets: [
      { window: "weekly", remaining_fraction: 0.79496 },
      { window: "5h", remaining_fraction: 0.96415 },
    ] },
  ] } },
});

test("usage shows remaining quota, short window first, without mixing pools", () => {
  assert.deepEqual(parseUsage(snapshot), {
    Gemini: "Gemini usage: 5h 96% | 7d 79%",
    "Claude/GPT": "Claude/GPT usage: 5h 0% | 7d 100%",
  });
  assert.equal(parseUsage(snapshot.replace("0.79496", "0.001").replace("0.96415", "-1")).Gemini,
    "Gemini usage: 7d <1%");
  assert.deepEqual(parseUsage(snapshot.replace("SUCCESS", "ERROR")), {});
  assert.deepEqual(parseUsage("{}"), {});
});

function harness(read: Parameters<typeof registerUsage>[1]) {
  const handlers = new Map<string, (event: object, ctx: object) => void>();
  const status: (string | undefined)[] = [];
  const ui = { setStatus(key: string, value?: string) {
    assert.equal(key, "agy-usage");
    status.push(value);
  } };
  registerUsage({ on: (name: string, handler: () => void) => handlers.set(name, handler) } as unknown as ExtensionAPI, read);
  return {
    status,
    emit(name: string, id = "gemini-4-neon", provider = "agy", mode = "tui") {
      const model = { id, provider };
      handlers.get(name)!({ model }, { mode, model, ui });
    },
  };
}

test("only the active TUI provider refreshes; switching pools reuses the same snapshot", async t => {
  const offline = process.env.PI_OFFLINE;
  t.after(() => {
    if (offline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = offline;
  });
  let calls = 0;
  const { emit, status } = harness(async () => { calls++; return parseUsage(snapshot); });
  t.after(() => emit("session_shutdown"));
  process.env.PI_OFFLINE = "1";
  emit("session_start");
  delete process.env.PI_OFFLINE;
  emit("session_start", "gemini-4-neon", "agy", "rpc");
  emit("session_start", "gpt-6", "openai-codex");
  assert.equal(calls, 0);
  emit("model_select");
  emit("model_select", "claude-opus-5-5");
  await setImmediate();
  assert.equal(status.at(-1), "Claude/GPT usage: 5h 0% | 7d 100%");
  emit("model_select", "gemini-pro-orchestrator-argon");
  emit("agent_settled");
  assert.equal(status.at(-1), "Gemini usage: 5h 96% | 7d 79%");
  assert.equal(calls, 1);
  emit("model_select", "gpt-6", "openai-codex");
  assert.equal(status.at(-1), undefined);
});

test("a late result cannot restore the label after leaving agy; failures back off", async t => {
  const offline = process.env.PI_OFFLINE;
  delete process.env.PI_OFFLINE;
  t.after(() => { if (offline !== undefined) process.env.PI_OFFLINE = offline; });
  const signals: AbortSignal[] = [];
  const { emit, status } = harness(async signal => {
    signals.push(signal);
    if (signals.length > 1) throw new Error("usage unavailable");
    return parseUsage(snapshot);
  });
  t.after(() => emit("session_shutdown"));
  emit("session_start");
  emit("model_select", "gpt-6", "openai-codex");
  assert.ok(signals[0].aborted);
  await setImmediate();
  emit("model_select");
  await setImmediate();
  emit("agent_settled");
  assert.equal(signals.length, 2);
  assert.ok(status.every(label => label === undefined));
});
