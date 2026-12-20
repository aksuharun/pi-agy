import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { after, beforeEach, test, type TestContext } from "node:test";
import { getSupportedThinkingLevels, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, SessionManager, type ExtensionUIContext, type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Conversation, parseModels } from "../src/cli.ts";
import { buildPrompt, checkpoint, continuation, scopeFor } from "../src/context.ts";

const cwd = mkdtempSync(join(tmpdir(), "pi-agy-"));
after(() => rmSync(cwd, { recursive: true, force: true }));
const settings = join(cwd, "agent", "agy-settings.json");
beforeEach(() => {
  rmSync(join(cwd, "requests.jsonl"), { force: true });
  rmSync(settings, { force: true });
});
copyFileSync("test/agy.cjs", join(cwd, "agy"));
chmodSync(join(cwd, "agy"), 0o755);
const env = { PATH: `${cwd}:${process.env.PATH}`, PI_CODING_AGENT_DIR: join(cwd, "agent") };

// Use Pi's real loader and session events. Only the terminal sink and external
// agy process are replaced. Never load the developer's settings or credentials.
async function startSession(t: TestContext, uiContext?: Partial<ExtensionUIContext>) {
  const original = process.env;
  process.env = { ...original, ...env };
  delete process.env.PI_OFFLINE;
  delete process.env.PI_AGY_MODE;
  delete process.env.PI_AGY_AUTO_APPROVE;
  t.after(() => { process.env = original; });

  const agentDir = env.PI_CODING_AGENT_DIR;
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, noExtensions: true, additionalExtensionPaths: [resolve("index.ts")],
    noSkills: true, noThemes: true, noPromptTemplates: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir, resourceLoader, sessionManager: SessionManager.inMemory(cwd),
  });
  t.after(async () => {
    await session.abort();
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  });
  const model = session.modelRuntime.getModel("agy", "gemini-test");
  assert.ok(model, "Pi did not load the agy provider");
  await session.setModel(model);
  await session.bindExtensions({ mode: uiContext ? "tui" : "rpc", uiContext: uiContext as ExtensionUIContext | undefined });
  return session;
}

async function runPi(commands: object[], mode?: string, session = "pi.jsonl", directory = cwd) {
  const cli = resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
  const pi = spawn(process.execPath, [cli, "-ne", "--no-mcp", "-ns", "-nc", "--no-themes", "-np",
    "-e", resolve("."), "--mode", "rpc", "--session", join(cwd, session),
    "--model", "agy/gemini-test", "--models", "agy/gemini-test,agy/other-test"], {
    cwd: directory, env: { ...process.env, ...env, PWD: directory, PI_AGY_MODE: mode }, timeout: 20_000,
  });
  let stderr = "";
  pi.stderr.on("data", data => { stderr += data; });
  const next = () => commands.length ? pi.stdin.write(JSON.stringify(commands.shift()) + "\n") : pi.stdin.end();
  const replies: AssistantMessage[] = [];
  next();
  try {
    for await (const line of createInterface({ input: pi.stdout })) {
      const ev = JSON.parse(line);
      if (ev.type === "response") {
        assert.ok(ev.success, ev.error);
        if (ev.command === "cycle_model") {
          assert.equal(ev.data.isScoped, true);
          assert.equal(ev.data.model.provider, "agy");
        }
        if (ev.command !== "prompt") next();
      }
      if (ev.type === "message_end" && ev.message.role === "assistant") replies.push(ev.message);
      if (ev.type === "agent_end") next();
    }
    assert.equal(commands.length, 0, stderr);
    return replies;
  } finally {
    pi.kill();
  }
}

test("Pi scoped cycling, warm follow-ups, interleaved turns and restart", async () => {
  const ask = (message: string) => ({ type: "prompt", message });
  const cycle = { type: "cycle_model" };
  const replies = await runPi([ask("first"), ask("follow-up"), cycle, ask("other model"), cycle, ask("back")]);
  assert.equal(replies.length, 4);
  for (const reply of replies) {
    assert.equal(reply.stopReason, "stop", reply.errorMessage);
    assert.deepEqual(reply.content, [{ type: "text", text: "🍐!" }]);
    assert.equal(reply.usage.cacheRead, 30);
    assert.equal(reply.usage.reasoning, 2);
    assert.equal(reply.usage.totalTokens, 45);
  }
  const resumed = await runPi([ask("after restart"), ask("empty")], "plan");
  assert.equal(resumed[0].stopReason, "stop");
  assert.deepEqual(resumed[1].content, []);
  const rows = readFileSync(join(cwd, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.length, 6);
  const [first, second, other, back, restart] = rows;
  for (const [i, row] of rows.entries()) {
    const mode = row.args.indexOf("--mode");
    assert.notEqual(mode, -1);
    assert.equal(row.args[mode + 1], i < 4 ? "accept-edits" : "plan");
    assert.ok(!row.args.includes("--dangerously-skip-permissions"));
  }
  assert.equal(first.pid, second.pid);
  assert.equal(second.content, "follow-up");
  assert.ok(!first.args.includes("-r") && !other.args.includes("-r"));
  assert.ok(other.args.includes("other-test"));
  assert.match(other.content, /first/);
  for (const turn of [back, restart]) {
    assert.deepEqual(turn.args.slice(-2), ["-r", `conversation-${first.pid}`]);
  }
  assert.match(back.content, /other model/);
  assert.doesNotMatch(back.content, /first|follow-up/);
  assert.equal(restart.content, "after restart");
});

test("TUI approves only once, denies dismissal and resumes ACP across thinking changes", { timeout: 10000 }, async t => {
  const dialogs: string[] = [];
  const session = await startSession(t, {
    setStatus() {},
    async select(title, choices) {
      dialogs.push(title);
      assert.deepEqual(choices, ["Deny", "Allow once"]);
      return dialogs.length === 1 ? "Allow once" : undefined;
    },
  });
  session.setThinkingLevel("medium");
  await session.prompt("run");
  await session.prompt("again");
  session.setThinkingLevel("high");
  await session.prompt("retry");
  assert.equal(dialogs.length, 3);
  for (const title of dialogs) assert.match(title, /node index\.js/);
  const replies = session.messages.filter(m => m.role === "assistant");
  assert.deepEqual(replies.map(m => m.content), ["Command ran", "Tool request denied.", "Tool request denied."]
    .map(text => [{ type: "text", text }]));
  assert.equal(replies[0].usage.cacheRead, 15);
  assert.equal(replies[0].usage.totalTokens, 12345);
  assert.equal(session.getContextUsage()?.contextWindow, 300000);
  const rows = readFileSync(join(cwd, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows[0].pid, rows[1].pid);
  assert.notEqual(rows[1].pid, rows[2].pid);
  assert.equal(rows[2].content, "retry");
  assert.equal(rows[2].model, "gemini-test-high");
  assert.equal(rows[2].mode, "accept-edits");
});

test("ACP streams progress and estimates missing context without aggregate cache reads", async t => {
  const progress: (string | undefined)[] = [];
  const session = await startSession(t, {
    setStatus() {},
    setWorkingMessage(message) { progress.push(message); },
  });
  const events: string[] = [];
  session.subscribe(event => {
    if (event.type === "message_update") events.push(event.assistantMessageEvent.type);
  });
  await session.prompt("progress");
  const message = session.messages.at(-1);
  assert.ok(message?.role === "assistant");
  assert.equal(message.stopReason, "stop", message.errorMessage);
  assert.deepEqual(message.content, [{ type: "thinking", thinking: "Checking" }, { type: "text", text: "Done" }]);
  assert.ok(events.includes("thinking_delta"));
  assert.ok(progress.includes("Plan: Run tests"));
  assert.ok(progress.includes("completed · Shell: node index.js"));
  assert.equal(progress.at(-1), undefined);
  assert.equal(message.usage.cacheRead, 552295);
  assert.ok(message.usage.totalTokens > 0 && message.usage.totalTokens < 10000);
});

test("headless context uses only the last call while accounting for all calls", async () => {
  const [reply] = await runPi([{ type: "prompt", message: "multi-step" }], "plan", "steps.jsonl");
  assert.equal(reply.usage.cacheRead, 550030);
  assert.equal(reply.usage.totalTokens, 45);
});

test("TUI toggles automatic approvals on a warm conversation", async t => {
  let dialogs = 0;
  const session = await startSession(t, {
    setStatus() {}, notify() {},
    async select() { dialogs++; return "Deny"; },
  });
  await session.prompt("/agy-auto-approve");
  await session.prompt("first");
  await session.prompt("/agy-auto-approve on");
  await session.prompt("again");
  await session.prompt("/agy-auto-approve");
  await session.prompt("manual after toggle");
  await session.prompt("/agy-auto-approve off");
  await session.prompt("manual");
  assert.equal(dialogs, 2);
  const replies = session.messages.filter(m => m.role === "assistant");
  assert.deepEqual(replies.map(m => m.content), ["Command ran", "Command ran", "Tool request denied.", "Tool request denied."]
    .map(text => [{ type: "text", text }]));
});

test("global preference is shared across sessions and live changes fail closed", async t => {
  let dialogs = 0;
  const ui = {
    setStatus() {}, notify() {},
    async select() { dialogs++; return "Deny"; },
  };
  const first = await startSession(t, ui);
  await first.prompt("/agy-auto-approve on");
  assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), { autoApprove: true });
  const second = await startSession(t, ui);
  await second.prompt("automatic");
  assert.equal(dialogs, 0);
  await first.prompt("/agy-auto-approve off");
  await second.prompt("manual");
  assert.equal(dialogs, 1);
  process.env.PI_AGY_AUTO_APPROVE = "true";
  writeFileSync(settings, "{bad");
  await second.prompt("invalid");
  assert.equal(dialogs, 2);
});

test("same-session reload preserves both explicit approval settings", async t => {
  let dialogs = 0;
  const session = await startSession(t, {
    setStatus() {}, notify() {},
    async select() { dialogs++; return "Deny"; },
  });
  await session.prompt("/agy-auto-approve on");
  await session.reload();
  await session.prompt("automatic");
  assert.equal(dialogs, 0);
  assert.equal(session.messages.at(-1)?.role, "assistant");
  await session.prompt("/agy-auto-approve off");
  process.env.PI_AGY_AUTO_APPROVE = "true";
  await session.reload();
  await session.prompt("manual");
  assert.equal(dialogs, 1);
});

test("Pi shows approval denials instead of ending with a blank reply", async () => {
  const [denied, next] = await runPi([
    { type: "prompt", message: "denied" },
    { type: "prompt", message: "follow-up" },
  ], undefined, "approval.jsonl");
  assert.equal(denied.stopReason, "stop");
  const notice = denied.content.find(block => block.type === "text")?.text ?? "";
  assert.match(notice, /Bash/);
  assert.match(notice, /approval/i);
  assert.deepEqual(next.content, [{ type: "text", text: "🍐!" }]);

  const [first, second] = readFileSync(join(cwd, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(first.pid, second.pid);
  assert.equal(second.content, "follow-up");
});

test("Pi passes the real workspace to agy when started through a symlink", async t => {
  const alias = join(cwd, "alias");
  symlinkSync(cwd, alias, "dir");
  t.after(() => rmSync(alias));
  const [reply] = await runPi([{ type: "prompt", message: "workspace probe" }], undefined, "workspace.jsonl", alias);
  assert.equal(reply.stopReason, "stop", reply.errorMessage);
  const request = JSON.parse(readFileSync(join(cwd, "requests.jsonl"), "utf8"));
  assert.equal(request.cwd, realpathSync(cwd));
  assert.equal(request.pwd, request.cwd);
});

test("loading pi-agy publishes CLI quota to Pi's footer", async t => {
  let label: string | undefined;
  await startSession(t, {
    setStatus(key, text) { if (key === "agy-usage") label = text; },
  });
  await t.waitFor(() => assert.equal(label, "Gemini usage: 5h 42% | 7d 73%"), { timeout: 3000 });
});

test("Pi receives a text delta while the CLI is still waiting to finish", async t => {
  const session = await startSession(t);
  let streamed = "";
  session.subscribe(event => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      streamed += event.assistantMessageEvent.delta;
    }
  });
  const turn = session.prompt("stream only");
  try {
    await t.waitFor(() => assert.equal(streamed, "🍐"), { timeout: 3000 });
    assert.ok(session.isStreaming);
  } finally {
    await session.abort();
    await turn;
  }
});

test("the catalog offers only discovered levels and leaves fixed models alone", () => {
  const [neon, carbon, orchestrator] = parseModels([
    "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
    "gemini-4-neon-low\tGemini 4 Neon (Low)",
    "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
    "gemini-4-carbon-high\tGemini 4 Carbon (High)",
    "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
  ].join("\n"));
  assert.equal(neon.name, "Gemini 4 Neon");
  assert.deepEqual(getSupportedThinkingLevels(neon), ["low", "xhigh"]);
  assert.deepEqual(getSupportedThinkingLevels(carbon), ["medium", "high"]);
  assert.equal(orchestrator.name, "Orchestrator (Neon)");
  assert.equal(orchestrator.reasoning, false);
});

test("Pi thinking selection and cycling change CLI IDs without replaying history", async () => {
  const ask = (message: string) => ({ type: "prompt", message });
  const cycle = { type: "cycle_thinking_level" };
  const replies = await runPi([
    { type: "set_thinking_level", level: "high" }, ask("start high"),
    cycle, ask("now xhigh"), cycle, ask("back to low"), ask("stay low"),
  ], "plan", "thinking.jsonl");
  assert.deepEqual(replies.map(r => r.providerThinkingLevel), ["high", "xhigh", "low", "low"]);
  assert.ok(replies.every(r => r.model === "gemini-test" && r.stopReason === "stop"));
  const rows = readFileSync(join(cwd, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(r => r.args[r.args.indexOf("--model") + 1]),
    ["gemini-test-high", "gemini-test-xhigh", "gemini-test-low", "gemini-test-low"]);
  for (const row of rows.slice(1)) {
    assert.deepEqual(row.args.slice(-2), ["-r", `conversation-${rows[0].pid}`]);
  }
  assert.deepEqual(rows.slice(1).map(r => r.content), ["now xhigh", "back to low", "stay low"]);
  assert.equal(rows[2].pid, rows[3].pid);
});

test("a fork, rewind or edited history cannot reuse a future response", () => {
  const scope = scopeFor("one", cwd, "gemini-test");
  const answer = () => ({ role: "assistant", provider: "agy", responseId: checkpoint(scope, "id") } as AssistantMessage);
  const a = answer(), b = answer();
  const entries = [a, b].map(message => ({ type: "message", message } as SessionEntry));
  assert.equal(continuation([a], entries, scope), undefined);
  assert.equal(continuation([a, b], entries, scopeFor("fork", cwd, "gemini-test")), undefined);
  assert.equal(continuation([a, b], entries, scope)?.id, "id");
  const reset = { type: "custom", customType: "agy-reset", data: scope } as SessionEntry;
  assert.equal(continuation([a, b], [...entries, reset], scope), undefined);
  entries.push({ type: "context_edit" } as SessionEntry);
  assert.equal(continuation([a, b], entries, scope), undefined);
});

test("handoffs include instructions and public text, not thinking or tool traces", () => {
  const prompt = buildPrompt([
    { role: "system", timestamp: 1, content: "project rules", sections: { tools: "pi-only" } },
    { role: "assistant", content: [{ type: "thinking", thinking: "private" }, { type: "text", text: "answer" }] } as AssistantMessage,
    { role: "toolResult", toolCallId: "a", toolName: "read", content: [{ type: "text", text: "trace" }], isError: false, timestamp: 2 },
    { role: "user", timestamp: 3, content: "continue" },
  ]);
  assert.match(prompt, /project rules.*answer.*continue/s);
  assert.doesNotMatch(prompt, /private|pi-only|trace/);
});

for (const [content, expected] of [["hang", /aborted/], ["malformed", /Malformed/],
  ["partial", /before returning/], ["error", /agy login/]] as const) {
  test(`failed CLI turn: ${content}`, { timeout: 5000 }, async () => {
    const client = new Conversation({ model: "gemini-test-low", mode: "plan" }, cwd, env);
    const controller = new AbortController();
    const input = { event: "user", message: { role: "user", content } } as const;
    await assert.rejects(client.turn(input, controller.signal, async () => {
      if (content === "hang") controller.abort();
    }), expected);
  });
}
