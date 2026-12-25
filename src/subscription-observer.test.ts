import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpenClawPluginApi } from "../openclaw-sdk.js";
import type { Pool } from "./subscription-guard.js";
import { registerNativeSubscriptionObserver } from "./subscription-observer.js";

const a = "openai:golem-a", b = "openai:golem-b";
let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), "observer-")); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });
async function fixture(enabled = true) {
  const file = path.join(dir, "golem-subscription-windows-v1.json");
  if (enabled) await fs.writeFile(file + ".enabled", "1");
  const hooks = new Map<string, Parameters<NonNullable<OpenClawPluginApi["on"]>>[1]>();
  const pool: Pool = {
    version: 1,
    phase: "applied", revision: 1, managedProfileIds: [a, b],
    members: ["a", "b"].map(accountId => ({ accountId, profileId: "openai:golem-" + accountId, enabled: true })),
  };
  const entry = { sessionId: "private-session", authProfileOverride: a as string | undefined, activeWriterRunId: "" };
  const readSession = vi.fn(async () => ({ ...entry }));
  const route = { profileId: a, stamp: 10, clean: true };
  const readExclusiveRoute = vi.fn(async () => pool.members.length === 1 ? { ...route } : undefined);
  const register = () => registerNativeSubscriptionObserver({
    runtime: {}, registerChannel: vi.fn(), on: (name, fn) => { hooks.set(name, fn); },
  }, { stateDir: dir, readPool: async () => pool, readSession, readExclusiveRoute });
  register();
  const ctx = { sessionKey: "agent:main:telegram:private-chat", sessionId: entry.sessionId,
    modelProviderId: "openai", modelId: "test", agentId: "main" };
  const start = (runId: string, provider = "openai") => hooks.get("llm_input")!({
    sessionId: ctx.sessionId, runId, provider, model: "test", prompt: "private-input",
  }, { ...ctx, runId });
  const output = (runId: string, harnessId = "codex") => hooks.get("llm_output")!({
    sessionId: ctx.sessionId, runId, provider: "openai", model: "test", harnessId,
  }, { ...ctx, runId });
  const end = (runId: string, success = true, modelId = "test") => hooks.get("agent_end")!(
    { success, messages: ["private-output"] }, { ...ctx, runId, modelId });
  const read = async () => JSON.parse(await fs.readFile(file, "utf8")) as {key: string; status: string; profileId?: string}[];
  return { start, output, end, read, entry, pool, readSession, readExclusiveRoute, file, register, route, ctx };
}

it("captures managed A/B/A windows for native turns and persists only hashed, bounded metadata", async () => {
  const f = await fixture();
  for (const [i, id] of [a, b, a].entries()) {
    f.entry.authProfileOverride = id;
    await f.start("private-run-" + i);
    expect((await f.read()).at(-1)).toMatchObject({ status: "pending" });
    await f.end("private-run-" + i);
  }
  const windows = await f.read();
  expect(windows.map(w => w.profileId)).toEqual([a, b, a]);
  expect(windows[0]).toMatchObject({ key: createHash("sha256").update("private-session\0private-run-0").digest("hex"),
    revision: 1, model: "test", status: "settled" });
  expect(JSON.stringify(windows)).not.toContain("private-");
  expect((await fs.stat(f.file)).mode & 0o777).toBe(0o600);
});
it.each(["changed", "failed", "revision", "unmanaged", "exited", "disabled", "writer", "reset", "model", "duplicate", "read error"])(
  "does not credit a subscription on %s", async kind => {
    const f = await fixture();
    await f.start("one");
    if (kind === "changed") f.entry.authProfileOverride = b;
    if (kind === "revision") f.pool.revision++;
    if (kind === "unmanaged") f.pool.managedProfileIds = [];
    if (kind === "exited") f.pool.phase = "exited";
    if (kind === "disabled") f.pool.members[0].enabled = false;
    if (kind === "writer") f.entry.activeWriterRunId = "other";
    if (kind === "reset") f.entry.sessionId = "other";
    if (kind === "duplicate") await f.start("one");
    if (kind === "read error") f.readSession.mockRejectedValueOnce(Error("private-error"));
    await f.end("one", kind !== "failed", kind === "model" ? "else" : "test");
    const rows = await f.read();
    expect(rows.map(w => w.status)).toEqual(["unknown"]);
    expect(rows[0]).not.toHaveProperty("profileId");
  });
it("does not turn a failed attempt into a successful receipt on restart and retry", async () => {
  const f = await fixture();
  await f.start("one"); await f.end("one", false);
  f.register(); f.entry.authProfileOverride = b;
  await f.start("one"); await f.end("one");
  expect((await f.read()).map(w => w.status)).toEqual(["unknown"]);
});
it("marks both overlapping runs ambiguous", async () => {
  const f = await fixture();
  await Promise.all([f.start("one"), f.start("two")]);
  await Promise.all([f.end("two"), f.end("one")]);
  expect((await f.read()).map(w => w.status)).toEqual(["unknown", "unknown"]);
});
it("never observes both boundaries after a late end, nor guesses from a sole member", async () => {
  const f = await fixture();
  await Promise.all([f.start("one"), f.end("one")]);
  f.entry.authProfileOverride = "";
  f.pool.members.pop();
  await f.start("two"); await f.end("two");
  expect((await f.read()).map(w => w.status)).toEqual(["unknown"]);
});
it("does not read sessions with reporting off or for another provider", async () => {
  const f = await fixture(false);
  await f.start("one"); await f.end("one");
  await fs.writeFile(f.file + ".enabled", "1");
  await f.start("two", "other"); await f.end("two");
  expect(f.readSession).not.toHaveBeenCalled();
  expect(f.readExclusiveRoute).not.toHaveBeenCalled();
  await expect(f.read()).rejects.toMatchObject({ code: "ENOENT" });
});
it("bounds a stalled session read and never retroactively credits the turn", async () => {
  const f = await fixture();
  await f.start("one");
  f.readSession.mockImplementationOnce(() => new Promise(() => {}));
  vi.useFakeTimers();
  try {
    const done = f.end("one");
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    expect((await f.read()).map(w => w.status)).toEqual(["unknown"]);
  } finally { vi.useRealTimers(); }
});

it("waits for post-run use on an unpinned first Codex turn without blocking agent_end", async () => {
  const f = await fixture();
  f.entry.authProfileOverride = undefined;
  f.pool.members.pop();
  await f.start("first");
  await f.output("first");
  await f.end("first");
  expect((await f.read())[0].status).toBe("pending");
  // Some hosts publish the successful inherited credential use only
  // after the first read following agent_end.
  f.readExclusiveRoute.mockResolvedValueOnce({ ...f.route });
  f.route.stamp = Date.now();
  await vi.waitFor(async () => expect((await f.read())[0]).toMatchObject({
    profileId: a, status: "settled", revision: 1, model: "test",
  }));
  expect(f.readExclusiveRoute).toHaveBeenCalledTimes(3);
  expect(f.entry.authProfileOverride).toBeUndefined();
});

it("does not use a usage timestamp to select a profile from a pool", async () => {
  const f = await fixture();
  f.entry.authProfileOverride = undefined;
  await f.start("multi");
  await f.output("multi");
  await f.end("multi");
  await expect(f.read()).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["no output", "other harness", "duplicate output", "duplicate end", "stale", "unchanged",
  "failed", "error", "future", "revision", "route", "profile", "overlap", "new activity"])(
  "rejects an unpinned window: %s", async kind => {
    const f = await fixture();
    f.entry.authProfileOverride = undefined;
    f.pool.members.pop();
    const other = async () => {
      f.ctx.sessionId = "other";
      await f.start("other");
      await f.end("other", false);
      f.ctx.sessionId = f.entry.sessionId;
    };
    await f.start("first");
    if (kind === "overlap") await other();
    if (kind !== "no output") await f.output("first", kind === "other harness" ? "other" : "codex");
    if (kind === "duplicate output") await f.output("first");
    await f.end("first", kind !== "failed");
    if (kind === "duplicate end") await f.end("first");
    if (kind === "new activity") await other();
    if (kind !== "unchanged") f.route.stamp = Date.now();
    if (kind === "stale") f.route.stamp = 12;
    if (kind === "future") f.route.stamp += 50000;
    if (kind === "error") f.route.clean = false;
    if (kind === "revision") f.pool.revision++;
    if (kind === "route") f.route.profileId = b;
    if (kind === "profile") f.entry.authProfileOverride = b;
    await vi.waitFor(async () => {
      expect((await f.read()).map(w => w.status)).toEqual(["unknown"]);
    }, { timeout: 2500 });
  });

it("does not settle after the reporter opts out during a first turn", async () => {
  const f = await fixture();
  f.entry.authProfileOverride = undefined;
  f.pool.members.pop();
  await f.start("first");
  await f.output("first");
  await fs.rm(f.file + ".enabled");
  f.route.stamp = Date.now();
  await f.end("first");
  await new Promise(resolve => setTimeout(resolve, 200));
  expect(f.readExclusiveRoute).toHaveBeenCalledTimes(1);
  expect((await f.read())[0]).toMatchObject({ status: "pending" });
});
