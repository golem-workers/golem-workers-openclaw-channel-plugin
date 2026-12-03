import { afterEach, expect, it, vi } from "vitest";
import { registerInboundActivity } from "./inbound-activity.js";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
function setup() {
  vi.stubEnv("GOLEMWORKERS_AGENT_PEER_TOKEN", "test-token");
  vi.stubEnv("GOLEMWORKERS_AGENT_PEER_BASE_URL", "https://backend.test");
  const post = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal("fetch", post);
  const on = vi.fn();
  registerInboundActivity({ runtime: {}, registerChannel: vi.fn(), on });
  expect(on.mock.calls[0][0]).toBe("before_dispatch");
  return { post, admit: on.mock.calls[0][1] };
}
it("awaits a self-only activity receipt before dispatch and does not claim the reply", async () => {
  const { post, admit } = setup();
  await admit({ channel: "other" });
  expect(post).not.toHaveBeenCalled();
  let resolve!: (value: unknown) => void;
  post.mockImplementation(() => new Promise(r => { resolve = r; }));
  const admission = admit({ channel: "telegram", content: "private" });
  expect(post.mock.calls[0][0].href).toBe("https://backend.test/api/v1/agent-peer/self/inbound-activity");
  expect(post.mock.calls[0][1]).toMatchObject({ method: "POST", body: "{}", redirect: "error" });
  resolve({ ok: true });
  await expect(admission).resolves.toBeUndefined();
});
it("never breaks Telegram dispatch if the control plane is unavailable", async () => {
  const { post, admit } = setup();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  post.mockRejectedValue(new Error("network error"));
  await expect(admit({ channel: "telegram" })).resolves.toBeUndefined();
  expect(warn).toHaveBeenCalledOnce();
});
