export default {
  // 1. Handle OPNsense pings (/) and Status Page (/status)
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Redirect root requests (without a check-in token) to /status
    if (url.pathname === "/" && !url.searchParams.has("token")) {
      return Response.redirect(`${url.origin}/status`, 302);
    }

    // Public Status Page (must run BEFORE the SECRET_TOKEN check)
    if (url.pathname === "/status" && request.method === "GET") {
      return renderStatusPage(env);
    }

    // OPNsense Heartbeat Endpoint
    const token = url.searchParams.get("token");
    if (!token || !env.SECRET_TOKEN || token.trim() !== env.SECRET_TOKEN.trim()) {
      return new Response("Unauthorized", { status: 401 });
    }

    const now = Date.now();
    const [prevState, prevWgState, monitoringSince, upSince] = await Promise.all([
      env.HEARTBEAT_KV.get("state"),
      env.HEARTBEAT_KV.get("wg_state"),
      env.HEARTBEAT_KV.get("monitoring_since"),
      env.HEARTBEAT_KV.get("up_since")
    ]);

    const writes = [env.HEARTBEAT_KV.put("last_seen", now.toString())];

    if (!monitoringSince) {
      writes.push(env.HEARTBEAT_KV.put("monitoring_since", now.toString()));
    }
    if (!upSince || prevState === "DOWN") {
      writes.push(env.HEARTBEAT_KV.put("up_since", now.toString()));
    }
    if (prevState !== "UP") {
      writes.push(env.HEARTBEAT_KV.put("state", "UP"));
    }

    // Only write WireGuard state if it changed
    const wgParam = (url.searchParams.get("wg") || "").toUpperCase();
    if ((wgParam === "UP" || wgParam === "DOWN") && wgParam !== prevWgState) {
      writes.push(env.HEARTBEAT_KV.put("wg_state", wgParam));
    }

    await Promise.all(writes);

    // If recovering from DOWN, close the open outage record
    if (prevState === "DOWN") {
      const outages = (await env.HEARTBEAT_KV.get("outages", "json")) || [];
      const openOutage = outages.find(o => o.end === null);
      let durationMin = 0;

      if (openOutage) {
        openOutage.end = now;
        durationMin = Math.round((now - openOutage.start) / 60000);
        // Keep 370 days of history for the 1-year window
        const cutoff = now - 370 * 24 * 60 * 60 * 1000;
        const trimmed = outages.filter(o => (o.end || now) > cutoff);
        await env.HEARTBEAT_KV.put("outages", JSON.stringify(trimmed));
      }

      if (env.WEBHOOK_URL) {
        await sendAlert(
          env.WEBHOOK_URL,
          `✅ **Home WAN is back ONLINE** (Downtime: ~${durationMin} min)`
        );
      }
    }

    return new Response("OK", { status: 200 });
  },

  // 2. Scheduled check every 2 mins to detect missed heartbeats
  async scheduled(event, env, ctx) {
    const lastSeenStr = await env.HEARTBEAT_KV.get("last_seen");
    if (!lastSeenStr) return;

    const now = Date.now();
    const lastSeen = parseInt(lastSeenStr, 10);
    const state = await env.HEARTBEAT_KV.get("state");
    const timeoutMs = 5 * 60 * 1000; // 5 minutes threshold

    if (now - lastSeen > timeoutMs && state !== "DOWN") {
      await Promise.all([
        env.HEARTBEAT_KV.put("state", "DOWN"),
        env.HEARTBEAT_KV.put("wg_state", "DOWN")
      ]);

      const outages = (await env.HEARTBEAT_KV.get("outages", "json")) || [];
      if (!outages.some(o => o.end === null)) {
        outages.push({ start: lastSeen, end: null });
        await env.HEARTBEAT_KV.put("outages", JSON.stringify(outages));
      }

      if (env.WEBHOOK_URL) {
        await sendAlert(
          env.WEBHOOK_URL,
          "🚨 **Home WAN appears OFFLINE** (No heartbeat for >5 mins)"
        );
      }
    }
  }
};

function calcUptime(outages, monitoringSince, windowMs, now) {
  const effectiveStart = Math.max(monitoringSince, now - windowMs);
  const totalDuration = now - effectiveStart;
  if (totalDuration <= 0) return "100.00";

  let downtime = 0;
  for (const o of outages) {
    const oStart = Math.max(o.start, effectiveStart);
    const oEnd = Math.min(o.end || now, now);
    if (oEnd > oStart) {
      downtime += oEnd - oStart;
    }
  }

  const pct = ((totalDuration - downtime) / totalDuration) * 100;
  return Math.max(0, Math.min(100, pct)).toFixed(2);
}

function formatDuration(ms) {
  const totalMin = Math.floor(ms / 60000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

async function renderStatusPage(env) {
  const now = Date.now();
  const [stateRaw, wgStateRaw, lastSeenRaw, monitoringSinceRaw, upSinceRaw, outagesRaw] =
    await Promise.all([
      env.HEARTBEAT_KV.get("state"),
      env.HEARTBEAT_KV.get("wg_state"),
      env.HEARTBEAT_KV.get("last_seen"),
      env.HEARTBEAT_KV.get("monitoring_since"),
      env.HEARTBEAT_KV.get("up_since"),
      env.HEARTBEAT_KV.get("outages", "json")
    ]);

  const state = stateRaw || "UNKNOWN";
  const wgState = wgStateRaw || "UNKNOWN";
  const lastSeen = parseInt(lastSeenRaw || now, 10);
  const monitoringSince = parseInt(monitoringSinceRaw || lastSeen, 10);
  const upSince = parseInt(upSinceRaw || lastSeen, 10);
  const outages = outagesRaw || [];

  const dayMs = 24 * 60 * 60 * 1000;
  const up24h = calcUptime(outages, monitoringSince, dayMs, now);
  const up7d = calcUptime(outages, monitoringSince, 7 * dayMs, now);
  const up30d = calcUptime(outages, monitoringSince, 30 * dayMs, now);
  const up1y = calcUptime(outages, monitoringSince, 365 * dayMs, now);

  const agoSec = Math.max(0, Math.round((now - lastSeen) / 1000));
  const currentStreak = state === "UP" ? formatDuration(now - upSince) : "Offline";
  const wanColor = state === "UP" ? "#16a34a" : "#dc2626";
  const wgColor = wgState === "UP" ? "#16a34a" : wgState === "DOWN" ? "#dc2626" : "#64748b";

  const recentList = outages
    .slice(-5)
    .reverse()
    .map(o => {
      const start = new Date(o.start).toLocaleString("en-US", { timeZone: "America/New_York" });
      const dur = Math.round(((o.end || now) - o.start) / 60000);
      return `<li>${start} ET — ${o.end ? `${dur} min` : "Ongoing"}</li>`;
    })
    .join("") || "<li>No outages recorded</li>";

  const html = `<!DOCTYPE html>
  <html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Home WAN Uptime</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 580px; margin: 40px auto; padding: 0 20px; background: #0f172a; color: #f8fafc; }
    .header { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
    .badges { display: flex; gap: 8px; }
    .badge { padding: 6px 14px; border-radius: 999px; font-weight: bold; font-size: 0.85rem; }
    .meta { color: #94a3b8; font-size: 0.9rem; margin-top: 8px; }
    .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin: 24px 0; }
    @media (max-width: 480px) { .grid { grid-template-columns: repeat(2, 1fr); } }
    .card { background: #1e293b; padding: 16px 10px; border-radius: 10px; text-align: center; }
    .num { font-size: 1.35rem; font-weight: bold; margin-bottom: 4px; }
    .lbl { font-size: 0.8rem; color: #94a3b8; }
    ul { background: #1e293b; padding: 16px 32px; border-radius: 10px; color: #cbd5e1; line-height: 1.6; }
  </style></head><body>
    <div class="header">
      <h2 style="margin:0;">Home WAN Status</h2>
      <div class="badges">
        <div class="badge" style="background:${wanColor};">WAN: ${state}</div>
        <div class="badge" style="background:${wgColor};">WG: ${wgState}</div>
      </div>
    </div>
    <div class="meta">
      Current Uptime: <strong>${currentStreak}</strong> &bull; Last check-in: ${agoSec}s ago
    </div>
    <div class="grid">
      <div class="card"><div class="num">${up24h}%</div><div class="lbl">24 Hours</div></div>
      <div class="card"><div class="num">${up7d}%</div><div class="lbl">7 Days</div></div>
      <div class="card"><div class="num">${up30d}%</div><div class="lbl">30 Days</div></div>
      <div class="card"><div class="num">${up1y}%</div><div class="lbl">1 Year</div></div>
    </div>
    <h3>Recent Outages</h3>
    <ul>${recentList}</ul>
  </body></html>`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html;charset=UTF-8",
      "Cache-Control": "no-store"
    }
  });
}

async function sendAlert(webhookUrl, message) {
  await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: message })
  });
}
