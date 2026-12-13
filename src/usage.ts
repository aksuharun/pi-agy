import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const REFRESH_MS = 5 * 60_000;
const COOLDOWN_MS = 60_000;
const STATUS = "agy-usage";
type Pool = "Gemini" | "Claude/GPT";
type Labels = Partial<Record<Pool, string>>;

// Both pools are returned in one CLI call. remaining_fraction is already the
// *unused* fraction; neither the top-level token counts nor the prose are quota.
export function parseUsage(stdout: string): Labels {
  const result = JSON.parse(stdout);
  const groups = result?.command?.data?.groups;
  const labels: Labels = {};
  if (result?.status !== "SUCCESS" || !Array.isArray(groups)) return labels;
  for (const group of groups) {
    if (!Array.isArray(group?.buckets)) continue;
    const windows = new Map<string, string>();
    for (const bucket of group.buckets) {
      const fraction = bucket?.remaining_fraction;
      if (typeof fraction !== "number" || !(fraction >= 0 && fraction <= 1)) continue;
      const percent = fraction > 0 && fraction < 0.005 ? "<1%" : `${Math.round(100 * fraction)}%`;
      if (bucket.window === "5h") windows.set("5h", `5h ${percent}`);
      if (bucket.window === "weekly") windows.set("7d", `7d ${percent}`);
    }
    const values = [windows.get("5h"), windows.get("7d")].filter(Boolean);
    if (!values.length) continue;
    const pool = group.name === "Gemini Models" ? "Gemini" :
      group.name === "Claude and GPT models" ? "Claude/GPT" : undefined;
    if (pool) labels[pool] = `${pool} usage: ${values.join(" | ")}`;
  }
  return labels;
}

async function readUsage(signal: AbortSignal): Promise<Labels> {
  const { stdout } = await promisify(execFile)("agy", ["usage", "--json"], {
    signal, timeout: 10_000, maxBuffer: 128 * 1024,
  });
  return parseUsage(stdout);
}

export function registerUsage(pi: ExtensionAPI, read = readUsage) {
  let labels: Labels = {};
  let nextCheck = 0;
  let pending: AbortController | undefined;
  let timer: NodeJS.Timeout | undefined;
  let pool: Pool | undefined;

  function stop(ctx: ExtensionContext) {
    if (!timer) return;
    clearInterval(timer);
    timer = undefined;
    pending?.abort();
    pending = undefined;
    pool = undefined;
    ctx.ui.setStatus(STATUS, undefined);
  }

  async function refresh(ctx: ExtensionContext) {
    if (!pool || pending || Date.now() < nextCheck) return;
    const request = new AbortController();
    pending = request;
    const snapshot = await read(request.signal).catch(() => ({}));
    if (request.signal.aborted) return;
    pending = undefined;
    labels = snapshot;
    nextCheck = Date.now() + (Object.keys(labels).length ? COOLDOWN_MS : REFRESH_MS);
    ctx.ui.setStatus(STATUS, labels[pool]);
  }

  function sync(ctx: ExtensionContext, model = ctx.model) {
    const id = model?.provider === "agy" ? model.id : "";
    const selected = id.startsWith("gemini-") ? "Gemini" : /^(claude|gpt)-/.test(id) ? "Claude/GPT" : undefined;
    if (!selected || ctx.mode !== "tui" || process.env.PI_OFFLINE !== undefined) {
      stop(ctx);
      return;
    }
    pool = selected;
    ctx.ui.setStatus(STATUS, labels[pool]);
    timer ??= setInterval(() => void refresh(ctx), REFRESH_MS).unref();
    void refresh(ctx);
  }

  pi.on("session_start", (_event, ctx) => sync(ctx));
  pi.on("model_select", (event, ctx) => sync(ctx, event.model));
  pi.on("agent_settled", (_event, ctx) => { void refresh(ctx); });
  pi.on("session_shutdown", (_event, ctx) => stop(ctx));
}
