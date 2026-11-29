export default {
  // 1. Endpoint for OPNsense to ping
  async fetch(request, env) {
    const url = new URL(request.url);
    const token = url.searchParams.get("token");

    if (!token || !env.SECRET_TOKEN || token.trim() !== env.SECRET_TOKEN.trim()) {
      return new Response(
        `DEBUG: url_len=${token ? token.length : "null"} | env_type=${typeof env.SECRET_TOKEN} | env_len=${env.SECRET_TOKEN ? env.SECRET_TOKEN.length : "null"}`,
        { status: 401 }
      );
    }

    const now = Date.now();
    const prevState = await env.HEARTBEAT_KV.get("state");

    await env.HEARTBEAT_KV.put("last_seen", now.toString());
    await env.HEARTBEAT_KV.put("state", "UP");

    // Send recovery alert if it was previously down
    if (prevState === "DOWN" && env.WEBHOOK_URL) {
      await sendAlert(env.WEBHOOK_URL, "✅ **Home WAN is back ONLINE**");
    }

    return new Response("OK", { status: 200 });
  },

  // 2. Scheduled check to detect missed heartbeats
  async scheduled(event, env, ctx) {
    const lastSeenStr = await env.HEARTBEAT_KV.get("last_seen");
    if (!lastSeenStr) return;

    const lastSeen = parseInt(lastSeenStr, 10);
    const state = await env.HEARTBEAT_KV.get("state");
    const timeoutMs = 5 * 60 * 1000; // 5 minutes threshold

    if (Date.now() - lastSeen > timeoutMs && state !== "DOWN") {
      await env.HEARTBEAT_KV.put("state", "DOWN");
      if (env.WEBHOOK_URL) {
        await sendAlert(env.WEBHOOK_URL, "🚨 **Home WAN appears OFFLINE** (No heartbeat for >5 mins)");
      }
    }
  }
};

async function sendAlert(webhookUrl, message) {
  await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: message })
  });
}
