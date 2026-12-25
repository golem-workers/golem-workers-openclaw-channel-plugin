import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { OpenClawPluginApi } from "../openclaw-sdk.js";

import type { Pool } from "./subscription-guard.js";

type Scope = { sessionKey: string; agentId: string; sessionId: string; runId: string };
type Session = { sessionId?: string; authProfileOverride?: string; activeWriterRunId?: string; agentHarnessId?: string };
type Options = {
  stateDir: string;
  readPool: () => Promise<Pool | null>;
  readExclusiveRoute?: (pool: Pool, agentId: string, model: string) =>
    Promise<{ profileId: string; stamp: number; clean: boolean } | undefined>;
  readSession?: (scope: Scope) => Promise<Session | undefined>;
};
const maxAge = 48 * 3600_000;
const maxRun = 6 * 3600_000;
const time = z.number().int().nonnegative();
const base = z.object({ key: z.string().regex(/^[a-f0-9]{64}$/), startedAtMs: time });
const receipt = z.discriminatedUnion("status", [
  base.extend({ status: z.literal("pending") }).strict(),
  base.extend({ status: z.literal("unknown") }).strict(),
  base.extend({
    status: z.literal("settled"), completedAtMs: time, revision: time,
    profileId: z.string().regex(/^openai:golem-[A-Za-z0-9_-]{1,128}$/),
    model: z.string().min(1).max(200),
  }).strict(),
]);
const journal = z.array(receipt).max(4096);
type Receipt = z.infer<typeof receipt>;

// Resolve from the running Gateway, not from a possibly different npm installation.
// Only the public, read-only SDK export is used. No session or auth-store writes.
async function readSession({ agentId, sessionKey }: Scope): Promise<Session | undefined> {
  const host = createRequire(await fs.realpath(process.argv[1]));
  const sdk = await import(pathToFileURL(host.resolve("openclaw/plugin-sdk/session-store-runtime")).href);
  return sdk.getSessionEntryAsync({ agentId, sessionKey, readConsistency: "latest", env: process.env });
}

async function pin(opts: Options, scope: Scope, model: string, exclusive = false) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      readPin(opts, scope, model, exclusive),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 2000); }),
    ]);
  } finally { clearTimeout(timer); }
}

async function readPin(opts: Options, scope: Scope, model: string, exclusive: boolean) {
  const pool = await opts.readPool();
  if (pool?.phase !== "applied") return;
  const entry = await (opts.readSession ?? readSession)(scope);
  if (!entry || entry.sessionId !== scope.sessionId ||
      (entry.activeWriterRunId && entry.activeWriterRunId !== scope.runId)) return;
  const profileId = entry.authProfileOverride;
  if (profileId === undefined || exclusive) {
    if (!opts.readExclusiveRoute || (entry.agentHarnessId && entry.agentHarnessId !== "codex")) return;
    const route = await opts.readExclusiveRoute(pool, scope.agentId, model);
    if (!route || (profileId !== undefined && profileId !== route.profileId)) return;
    return { profileId: route.profileId, revision: pool.revision, route, harness: entry.agentHarnessId };
  }
  if (!profileId || !pool.managedProfileIds?.includes(profileId)) return;
  const members = pool.members.filter(m => m.profileId === profileId);
  if (members.length !== 1 || !members[0].enabled || profileId !== "openai:golem-" + members[0].accountId) return;
  return { profileId, revision: pool.revision };
}

// Single Gateway writer; readers only see complete generations. Never persist hook
// payloads, raw session/run IDs, profile credentials, or pins for unfinished work.
async function update(file: string, value: Receipt) {
  let records: Receipt[] = [];
  try {
    if ((await fs.stat(file)).size > 4_000_000) throw Error();
    records = journal.parse(JSON.parse(await fs.readFile(file, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const prev = records.find(r => r.key === value.key);
  // A repeated attempt (even after restart) can never acquire the other
  // attempt's rows. Losing a start record must not create a positive receipt.
  const validTransition = value.status === "pending"
    ? !prev
    : prev?.status === "pending" && prev.startedAtMs === value.startedAtMs;
  if (!validTransition) {
    value = { key: value.key, startedAtMs: value.startedAtMs, status: "unknown" };
  }
  const cutoff = Date.now() - maxAge;
  records = records.filter(r => r.key !== value.key && r.startedAtMs >= cutoff).slice(-4095);
  records.push(receipt.parse(value));
  const tmp = file + "." + randomUUID();
  try {
    await fs.writeFile(tmp, JSON.stringify(records), { flag: "wx", mode: 0o600 });
    await fs.rename(tmp, file);
  } finally { await fs.rm(tmp, { force: true }); }
}

/** SESSION_WINDOW evidence, not provider billing: never guess from current pool order. */
export function registerNativeSubscriptionObserver(api: OpenClawPluginApi, opts: Options) {
  const file = path.join(opts.stateDir, "golem-subscription-windows-v1.json");
  const enabled = async () => (await fs.readFile(file + ".enabled", "utf8").catch(() => "")) === "1";
  let tail = Promise.resolve();
  function save(value: Receipt) {
    // All failures are confined to observation, never admission or a model retry.
    tail = tail.then(async () => { if (await enabled()) await update(file, value); })
      .catch(() => { console.warn("[relay-channel] subscription window write failed"); });
    return tail;
  }
  type Run = {
    scope: Scope; model: string; startedAtMs: number; ambiguous: boolean;
    sharedActivity: boolean; ending?: boolean; outputAt?: number; harness?: string;
    start: Promise<void>; before?: Awaited<ReturnType<typeof pin>>;
  };
  const runs = new Map<string, Run>();
  const hash = (sessionId: string, runId: string) =>
    createHash("sha256").update(sessionId + "\0" + runId).digest("hex");

  api.on?.("llm_input", (event, ctx) => {
    const { runId, sessionId, model } = event;
    const { agentId, sessionKey } = ctx;
    if (typeof runId !== "string" || !runId || typeof sessionId !== "string" || !sessionId) return;
    const startedAtMs = Date.now();
    const key = hash(sessionId, runId);
    let ambiguous = false, sharedActivity = false;
    for (const [id, r] of runs) {
      if (startedAtMs - r.startedAtMs > maxRun) runs.delete(id);
      else {
        if (r.scope.sessionId === sessionId) r.ambiguous = ambiguous = true;
        if (event.provider === "openai") r.sharedActivity = sharedActivity = true;
      }
    }
    if (!agentId || !sessionKey || event.provider !== "openai" || typeof model !== "string" ||
        !model || model.length > 200 || runs.size >= 256 || runs.has(key) ||
        (ctx.runId && ctx.runId !== runId) || (ctx.sessionId && ctx.sessionId !== sessionId)) return;
    const scope = { agentId, sessionKey, sessionId, runId };
    // Register before the first await: the host may dispatch hooks asynchronously.
    const run: Run = { scope, model, startedAtMs, ambiguous, sharedActivity, start: Promise.resolve() };
    runs.set(key, run);
    run.start = enabled().then(async on => {
      if (!on) return;
      run.before = await pin(opts, scope, model);
      if (run.before) await save({ key, startedAtMs, status: "pending" });
    }).catch(() => { console.warn("[relay-channel] subscription window start unavailable"); });
    return run.start;
  });

  api.on?.("llm_output", (event, ctx) => {
    if (!ctx.sessionId || !ctx.runId) return;
    const run = runs.get(hash(ctx.sessionId, ctx.runId));
    if (!run || !run.before?.route) return;
    if (run.ending || run.outputAt || ctx.agentId !== run.scope.agentId || ctx.sessionKey !== run.scope.sessionKey ||
        event.runId !== ctx.runId || event.sessionId !== ctx.sessionId ||
        event.provider !== "openai" || event.model !== run.model ||
        (event.harnessId !== undefined && event.harnessId !== "codex")) {
      run.ambiguous = true;
      return;
    }
    run.outputAt = Date.now();
    run.harness = typeof event.harnessId === "string" ? event.harnessId : undefined;
  });

  // Codex records successful auth use *after* agent_end. Do not hold the
  // hook open waiting for work the host can only do once the hook returns.
  async function settleExclusive(key: string, run: Run) {
    const { scope, model, startedAtMs, before, outputAt } = run;
    const completedAtMs = Date.now();
    let value: Receipt = { key, startedAtMs, status: "unknown" };
    try {
      if (!before?.route || !outputAt) return;
      for (const delay of [100, 300, 800]) {
        await new Promise(resolve => setTimeout(resolve, delay));
        if (run.sharedActivity || run.ambiguous || !(await enabled())) return;
        const last = await pin(opts, scope, model, true);
        if (!last?.route || last.profileId !== before.profileId || last.revision !== before.revision ||
            run.sharedActivity || run.ambiguous || Date.now() - completedAtMs > 3000) return;
        if (last.route.stamp === before.route.stamp) continue;
        if (last.route.clean && last.route.stamp > before.route.stamp &&
            last.route.stamp >= outputAt && last.route.stamp <= Date.now() &&
            (run.harness === "codex" || last.harness === "codex")) {
          value = { key, startedAtMs, status: "settled", completedAtMs, model,
            profileId: before.profileId, revision: before.revision };
        }
        return;
      }
    } finally {
      if (runs.get(key) === run) {
        runs.delete(key);
        await save(value);
      }
    }
  }

  api.on?.("agent_end", async (event, ctx) => {
    if (!ctx.sessionId || !ctx.runId) return;
    const key = hash(ctx.sessionId, ctx.runId);
    const run = runs.get(key);
    if (!run) return;
    if (run.ending) { run.ambiguous = true; return; }
    run.ending = true;
    const completedAtMs = Date.now();
    const { startedAtMs, model, scope } = run;
    // If even the first read did not complete before the end event, we
    // have no start observation. Never sample both boundaries retroactively.
    const first = run.before;
    const ok = event.success === true && !event.error && !run.ambiguous &&
      (!event.runId || event.runId === ctx.runId) && ctx.agentId === scope.agentId &&
      ctx.sessionKey === scope.sessionKey && ctx.modelProviderId === "openai" && ctx.modelId === model &&
      completedAtMs >= startedAtMs && completedAtMs - startedAtMs <= maxRun;
    if (first?.route && ok && run.outputAt && !run.sharedActivity) {
      void settleExclusive(key, run).catch(() => { console.warn("[relay-channel] subscription window settlement unavailable"); });
      return;
    }
    const after = first && !first.route ? pin(opts, scope, model).catch(() => undefined) : undefined;
    const [, last] = await Promise.all([run.start, after]);
    if (runs.get(key) !== run) return;
    runs.delete(key);
    if (!first) {
      if (run.before) await save({ key, startedAtMs, status: "unknown" });
      return;
    }
    const settled = ok && !run.ambiguous && !first.route && !last?.route &&
      last?.profileId === first.profileId && last.revision === first.revision;
    await save(settled ? { key, startedAtMs, status: "settled", completedAtMs, model,
      profileId: first.profileId, revision: first.revision }
      : { key, startedAtMs, status: "unknown" });
  });
}
