import type { OpenClawPluginApi } from "../openclaw-sdk.js";

/** Record admission before model/tool preparation, not after an outbound reply.
 * Never claim the message or let control-plane availability break Telegram. */
export function registerInboundActivity(api: OpenClawPluginApi): void {
  api.on?.("before_dispatch", async (event) => {
    if (event.channel !== "telegram") return;
    const token = process.env.GOLEMWORKERS_AGENT_PEER_TOKEN;
    const base = process.env.GOLEMWORKERS_AGENT_PEER_BASE_URL;
    if (!token || !base) return;
    try {
      const url = new URL("/api/v1/agent-peer/self/inbound-activity", base);
      if (url.protocol !== "https:") throw new Error("invalid transport");
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: "{}",
        redirect: "error",
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) throw new Error("receipt rejected");
    } catch {
      console.warn("relay-channel: direct Telegram inactivity timer renewal not acknowledged");
    }
  }, { priority: 1000 });
}
