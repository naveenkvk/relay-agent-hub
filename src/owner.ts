import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { deflateSync } from "node:zlib";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { RelayConfig } from "./config.js";
import { Hub, type AgentCapView, type ApprovalRuleView, type ApprovalView } from "./hub.js";
import type { PushService } from "./push.js";

/**
 * Owner approval queue + installable PWA (Phase 2: AP-2, NT-1, NT-2).
 *
 * Server-rendered, plain HTML forms, minimal client JS (service worker
 * registration + the push subscribe button) — the PRD stack line mentions
 * React for the dashboard, but the running codebase renders its owner pages
 * on the server and Phase 2 follows it (deviation noted in PHASE2.md).
 *
 * Deployment note: these routes are tailnet-only, like the status page.
 * deploy/funnel.sh Serve-mounts /owner on the tailnet and does NOT mount
 * it on Funnel, so the approval queue is never on the public surface. Auth
 * is the same OWNER_PASSWORD HTTP Basic check as /spike/status — plus a
 * persistent session cookie (below), because Basic credentials do not
 * survive in the iOS home-screen PWA context and the owner would have to
 * type the password on every open, including notification clicks.
 *
 * The page's canonical URL is /owner/ (GET /owner 303-redirects there):
 * the service worker script lives at /owner/sw.js, whose default scope is
 * /owner/ — a page at /owner is outside that scope, so it would never be
 * controlled and navigator.serviceWorker.ready would never resolve.
 */

import { SHARED_CSS, TIME_AND_REFRESH_SCRIPT, esc, plainLead, riskBadges, timeTag } from "./ui.js";

// --- Owner session cookie ---
//
// Stateless signed token: base64url(expiry_unix) + "." +
// base64url(HMAC-SHA256(key, "relay-owner:" + expiry_unix)). The signing
// key is OWNER_SESSION_SECRET when set; otherwise it is derived as
// SHA-256 of a fixed label plus the OWNER_PASSWORD, so no extra env is
// required — and changing the owner password invalidates every session.

export const OWNER_SESSION_COOKIE = "relay_owner_session";
const SESSION_KEY_LABEL = "relay-owner-session-key";
const SESSION_SIGN_PREFIX = "relay-owner:";
const DEFAULT_SESSION_DAYS = 90;

function sessionDays(cfg: RelayConfig): number {
  return cfg.ownerSessionDays && cfg.ownerSessionDays > 0 ? cfg.ownerSessionDays : DEFAULT_SESSION_DAYS;
}

function sessionKey(cfg: RelayConfig): Buffer {
  if (cfg.ownerSessionSecret) return Buffer.from(cfg.ownerSessionSecret, "utf8");
  return createHash("sha256").update(`${SESSION_KEY_LABEL}:${cfg.ownerPassword}`).digest();
}

/** Build a session token expiring at `expiryUnix` (seconds). Exported for tests. */
export function makeOwnerSessionToken(cfg: RelayConfig, expiryUnix: number): string {
  const exp = String(Math.floor(expiryUnix));
  const sig = createHmac("sha256", sessionKey(cfg)).update(SESSION_SIGN_PREFIX + exp).digest("base64url");
  return `${Buffer.from(exp, "utf8").toString("base64url")}.${sig}`;
}

function verifyOwnerSessionToken(cfg: RelayConfig, token: string | undefined, nowUnix: number): boolean {
  if (!token) return false;
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const exp = Buffer.from(token.slice(0, dot), "base64url").toString("utf8");
  if (!/^\d+$/.test(exp) || Number(exp) <= nowUnix) return false;
  const expected = createHmac("sha256", sessionKey(cfg)).update(SESSION_SIGN_PREFIX + exp).digest();
  const given = Buffer.from(token.slice(dot + 1), "base64url");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (name) out[name] = part.slice(eq + 1).trim();
  }
  return out;
}

function sessionSetCookieHeader(cfg: RelayConfig, nowUnix: number): string {
  const days = sessionDays(cfg);
  const value = makeOwnerSessionToken(cfg, nowUnix + days * 86_400);
  return `${OWNER_SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/owner; Max-Age=${days * 86_400}`;
}

// --- Icons: a white "R" on dark slate, drawn as a tiny PNG at runtime. ---

const R_BITMAP = ["11110", "10001", "10001", "11110", "10100", "10010", "10001"];

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function makeIcon(size: number): Buffer {
  const bg = [30, 41, 59];
  const fg = [255, 255, 255];
  const raw = Buffer.alloc(size * (size * 3 + 1));
  const cell = size / 10;
  for (let y = 0; y < size; y++) {
    const rowOff = y * (size * 3 + 1);
    raw[rowOff] = 0; // filter: none
    const row = Math.floor(y / cell) - 1;
    for (let x = 0; x < size; x++) {
      const col = Math.floor(x / cell) - 2;
      const on = col >= 0 && col < 5 && row >= 0 && row < 7 && R_BITMAP[row][col] === "1";
      const [r, g, b] = on ? fg : bg;
      const o = rowOff + 1 + x * 3;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const iconCache = new Map<number, Buffer>();
function icon(size: number): Buffer {
  let buf = iconCache.get(size);
  if (!buf) {
    buf = makeIcon(size);
    iconCache.set(size, buf);
  }
  return buf;
}

// --- Service worker (push handling + installability) ---

const SERVICE_WORKER = `
const CACHE = "relay-owner-v1";
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.add("/owner/")).catch(() => {}).then(() => self.skipWaiting())
  );
});
self.addEventListener("activate", (event) => { event.waitUntil(clients.claim()); });
self.addEventListener("fetch", (event) => {
  event.respondWith(fetch(event.request).catch(() => caches.match("/owner/")));
});
self.addEventListener("push", (event) => {
  let data = { title: "Relay", body: "An agent is waiting on you." };
  try { data = event.data.json(); } catch (e) { /* keep default */ }
  event.waitUntil(self.registration.showNotification(data.title || "Relay", {
    body: data.body || "",
    icon: "/owner/icon-192.png",
    badge: "/owner/icon-192.png",
    data: { url: data.url || "/owner/" },
  }));
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/owner/";
  event.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
    for (const client of list) {
      if (client.url.includes("/owner") && "focus" in client) return client.focus();
    }
    return clients.openWindow(url);
  }));
});
`;

// --- Page rendering ---

function pendingCard(a: ApprovalView): string {
  // W-2.1: lead with the plain-language version; W-2.2: relative times;
  // W-2.3: risk badges. The raw payload/context sit behind Show details.
  const meta = `<p class="meta">${esc(a.agent_label)} (${esc(a.agent_id)}) · ${esc(a.kind)} · asked ${timeTag(a.created_at)} · expires ${timeTag(a.expires_at)}${a.task_id ? ` · task ${esc(a.task_id)}` : ""}${a.category ? ` · category ${esc(a.category)}` : ""}</p>`;
  const badges = riskBadges(a.prompt, a.action_payload, a.context);
  const detailsBody = [
    a.context ? `<p class="context">${esc(a.context)}</p>` : "",
    a.kind === "approval" && a.action_payload
      ? `<p class="label">Exact action payload (approving authorizes exactly this):</p><pre>${esc(a.action_payload)}</pre><p class="meta">sha256 ${esc(a.action_hash ?? "")}</p>`
      : "",
  ].join("");
  const details = detailsBody
    ? `<details><summary>Show details</summary>${detailsBody}</details>`
    : "";
  if (a.kind === "approval") {
    return `<section class="card">
<h3>${esc(plainLead(a.agent_label, a.kind, a.prompt))}${badges}</h3>${meta}${details}
<form method="post" action="/owner/decide">
<input type="hidden" name="id" value="${esc(a.id)}">
<label>Note (optional)<br><input type="text" name="note"></label>
<p><button class="approve" type="submit" name="decision" value="approved">Approve</button>
<button class="deny" type="submit" name="decision" value="denied">Deny</button></p>
</form></section>`;
  }
  const options = (a.options ?? [])
    .map(
      (o) =>
        `<label class="opt"><input type="radio" name="choice" value="${esc(o)}"> ${esc(o)}${a.default_option === o ? " (default)" : ""}</label>`,
    )
    .join("");
  return `<section class="card">
<h3>${esc(plainLead(a.agent_label, a.kind, a.prompt))}${badges}</h3>${meta}${details}
<form method="post" action="/owner/answer">
<input type="hidden" name="id" value="${esc(a.id)}">
${options}
<label>Answer / note<br><input type="text" name="note"></label>
<p><button type="submit">Send answer</button></p>
</form></section>`;
}

function decidedRow(a: ApprovalView): string {
  const what =
    a.status === "answered"
      ? `answered${a.decision ? `: ${esc(a.decision)}` : ""}`
      : a.status;
  const auto = a.auto_approved ? ` <span class="badge">auto-approved by rule</span>` : "";
  return `<tr><td>${esc(a.agent_label)}</td><td>${esc(a.kind)}</td><td>${esc(plainLead(a.agent_label, a.kind, a.prompt))}${auto}</td><td>${esc(what)}${a.note ? ` — ${esc(a.note)}` : ""}</td><td>${a.decided_at ? timeTag(a.decided_at) : ""}</td></tr>`;
}

function phase5Section(rules: ApprovalRuleView[], caps: AgentCapView[]): string {
  const ruleRows = rules
    .map(
      (r) =>
        `<tr><td>${r.id}</td><td>${esc(r.agent_id)}</td><td>${esc(r.category)}</td><td>${r.enabled ? "enabled" : "disabled"}</td>` +
        `<td><form method="post" action="/owner/rules/delete"><input type="hidden" name="id" value="${r.id}"><button type="submit">Delete</button></form></td></tr>`,
    )
    .join("");
  const capRows = caps
    .map(
      (c) =>
        `<tr><td>${esc(c.agent_id)}</td><td>${c.daily_task_cap ?? "—"}</td><td>${c.daily_usage_cap ?? "—"}</td>` +
        `<td>${c.tasks_completed_today}</td><td>${c.usage_units_today}</td><td>${c.capped ? "CAPPED until " + esc(c.resets_at) : "ok"}</td></tr>`,
    )
    .join("");
  return `<h2>Approval rules (auto-approve, AP-5)</h2>
<p class="meta">An enabled rule auto-approves approval requests from exactly that agent in exactly that category. The payload hash still binds (AP-6) and every auto-approval is audit-logged. Questions are never auto-approved.</p>
<table><tr><th>ID</th><th>Agent</th><th>Category</th><th>State</th><th></th></tr>${ruleRows || '<tr><td colspan="5">no rules</td></tr>'}</table>
<section class="card"><form method="post" action="/owner/rules">
<label>Agent id<br><input type="text" name="agent_id" required></label>
<label>Category<br><input type="text" name="category" required></label>
<label class="opt"><input type="checkbox" name="enabled" value="1" checked> Enabled</label>
<p><button type="submit">Save rule</button></p></form></section>
<h2>Budget caps (per agent, per day)</h2>
<table><tr><th>Agent</th><th>Task cap</th><th>Usage cap</th><th>Done today</th><th>Units today</th><th>State</th></tr>${capRows || '<tr><td colspan="6">no caps</td></tr>'}</table>
<section class="card"><form method="post" action="/owner/caps">
<label>Agent id<br><input type="text" name="agent_id" required></label>
<label>Daily task cap (blank = none)<br><input type="text" name="daily_task_cap" inputmode="numeric"></label>
<label>Daily usage cap (blank = none)<br><input type="text" name="daily_usage_cap" inputmode="numeric"></label>
<p><button type="submit">Save cap</button></p></form></section>`;
}

function renderPage(
  pending: ApprovalView[],
  decided: ApprovalView[],
  pushEnabled: boolean,
  pushKey: boolean,
  rules: ApprovalRuleView[] = [],
  caps: AgentCapView[] = [],
): string {
  const pushSection = pushEnabled
    ? `<section class="card"><h3>Notifications</h3>
<p id="push-status">Get a push on this device when an agent asks something.</p>
<p><button type="button" onclick="enablePush()">Enable notifications on this device</button></p></section>`
    : `<section class="card"><h3>Notifications</h3>
<p>Web Push is not configured on the server (VAPID keys unset), so this page works by refresh. Tap refresh after an agent asks, or open the page when a webhook fires.</p></section>`;
  const pushScript = pushKey
    ? `<script>
async function enablePush() {
  const status = document.getElementById("push-status");
  status.textContent = "Working on it…";
  let step = "service worker registration";
  try {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      status.textContent = "This browser does not support Web Push.";
      return;
    }
    // Register explicitly and use the returned registration. Do NOT use
    // navigator.serviceWorker.ready: it only resolves for a worker whose
    // scope covers this page, and a scope mismatch hangs it forever.
    const reg = await navigator.serviceWorker.register("/owner/sw.js", { scope: "/owner/" });
    step = "notification permission";
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      status.textContent = "Notification permission was not granted (current setting: " + permission + "). Allow notifications for this site, then tap the button again.";
      return;
    }
    step = "fetch key";
    const res = await fetch("/owner/push/key");
    if (!res.ok) throw new Error("server returned " + res.status);
    const { publicKey } = await res.json();
    step = "subscribe";
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) });
    const j = sub.toJSON();
    step = "post subscription";
    const posted = await fetch("/owner/push/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: j.endpoint, keys: j.keys, device_label: navigator.userAgent.slice(0, 80) }),
    });
    if (!posted.ok) throw new Error("server returned " + posted.status);
    status.textContent = "Notifications enabled on this device.";
  } catch (err) {
    status.textContent = "Could not enable notifications — " + step + " failed: " + err.message;
  }
}
function urlBase64ToUint8Array(b64) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return arr;
}
</script>`
    : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Relay — approvals</title>
<link rel="manifest" href="/owner/manifest.webmanifest">
<meta name="theme-color" content="#1e293b">
<link rel="icon" href="/owner/icon-192.png">
<style>
body{font-family:system-ui,sans-serif;max-width:44rem;margin:1rem auto;padding:0 1rem;color:#0f172a}
h1{font-size:1.4rem} h3{margin:.2rem 0}
.card{border:1px solid #cbd5e1;border-radius:.6rem;padding:1rem;margin:0 0 1rem}
.meta{color:#64748b;font-size:.85rem}
.context{white-space:pre-wrap}
pre{white-space:pre-wrap;word-break:break-word;background:#f1f5f9;border-radius:.4rem;padding:.6rem;font-size:.85rem}
input[type=text]{width:100%;padding:.5rem;margin:.3rem 0;box-sizing:border-box}
button{padding:.6rem 1.1rem;border-radius:.5rem;border:1px solid #94a3b8;background:#f8fafc;font-size:1rem}
button.approve{background:#16a34a;color:#fff;border-color:#16a34a}
button.deny{background:#dc2626;color:#fff;border-color:#dc2626}
.opt{display:block;padding:.3rem 0}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #cbd5e1;padding:.35rem .5rem;text-align:left;font-size:.9rem}
${SHARED_CSS}
</style></head><body>
<h1>Relay — approvals (${pending.length} pending)</h1>
<p><a href="/owner/">Refresh</a> · <a href="/spike/status">Status page</a></p>
${pushSection}
${phase5Section(rules, caps)}
<h2>Waiting on you</h2>
${pending.map(pendingCard).join("") || "<p>Nothing pending. 🎉</p>"}
<h2>Decided</h2>
<table><tr><th>Agent</th><th>Kind</th><th>Prompt</th><th>Outcome</th><th>At (UTC)</th></tr>${decided.map(decidedRow).join("") || '<tr><td colspan="5">nothing yet</td></tr>'}</table>
<script>
if ("serviceWorker" in navigator) { navigator.serviceWorker.register("/owner/sw.js", { scope: "/owner/" }).catch(() => {}); }
</script>
${pushScript}
${TIME_AND_REFRESH_SCRIPT}
</body></html>`;
}

// --- Routes ---

export function registerOwner(app: FastifyInstance, cfg: RelayConfig, hub: Hub, push: PushService) {
  void app.register(async (scope) => {
    scope.addHook("preHandler", async (req: FastifyRequest, reply: FastifyReply) => {
      const nowUnix = Math.floor(Date.now() / 1000);
      const cookies = parseCookies(req.headers.cookie);
      const viaCookie = verifyOwnerSessionToken(cfg, cookies[OWNER_SESSION_COOKIE], nowUnix);
      let viaBasic = false;
      const header = req.headers.authorization;
      if (header?.startsWith("Basic ")) {
        const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
        viaBasic = decoded.slice(decoded.indexOf(":") + 1) === cfg.ownerPassword;
      }
      if (!viaCookie && !viaBasic) {
        await reply
          .status(401)
          .header("WWW-Authenticate", 'Basic realm="Relay owner"')
          .send("owner password required");
        return;
      }
      // Authenticated by password alone: (re)issue the session cookie so
      // one password entry inside the PWA persists across later opens —
      // notification clicks land on /owner/ carrying this cookie.
      if (viaBasic && !viaCookie) {
        reply.header("Set-Cookie", sessionSetCookieHeader(cfg, nowUnix));
      }
    });

    // The canonical page URL is /owner/ — the service worker's scope.
    // This redirect lives inside the Basic-auth scope, so an
    // unauthenticated request still gets a 401, never the redirect.
    scope.get("/owner", async (_req, reply) => {
      return reply.status(303).header("Location", "/owner/").send();
    });

    scope.get("/owner/", async (_req, reply) => {
      const { pending, decided } = await hub.listApprovals();
      const rules = await hub.listApprovalRules();
      const caps = await hub.listAgentCaps();
      return reply
        .type("text/html")
        .send(renderPage(pending, decided, push.enabled, Boolean(push.publicKey), rules, caps));
    });

    // Approval rules (Phase 5, AP-5): owner-only, like everything here.
    scope.post("/owner/rules", async (req, reply) => {
      const b = (req.body ?? {}) as { agent_id?: string; category?: string; enabled?: string };
      if (b.agent_id && b.category) {
        try {
          await hub.setApprovalRule({ agentId: b.agent_id, category: b.category, enabled: b.enabled === "1" });
        } catch {
          // Invalid rule input: back to the page, nothing stored.
        }
      }
      return reply.status(303).header("Location", "/owner/").send();
    });

    scope.post("/owner/rules/delete", async (req, reply) => {
      const b = (req.body ?? {}) as { id?: string };
      const id = b.id ? Number(b.id) : NaN;
      if (Number.isFinite(id)) await hub.deleteApprovalRule(id);
      return reply.status(303).header("Location", "/owner/").send();
    });

    // Budget caps (Phase 5): blank fields clear that dimension.
    scope.post("/owner/caps", async (req, reply) => {
      const b = (req.body ?? {}) as { agent_id?: string; daily_task_cap?: string; daily_usage_cap?: string };
      if (b.agent_id) {
        const num = (v?: string) => {
          const n = v ? Number(v) : NaN;
          return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
        };
        try {
          await hub.setAgentCap({
            agentId: b.agent_id,
            dailyTaskCap: num(b.daily_task_cap),
            dailyUsageCap: num(b.daily_usage_cap),
          });
        } catch {
          // Invalid cap input: back to the page, nothing stored.
        }
      }
      return reply.status(303).header("Location", "/owner/").send();
    });

    scope.get("/owner/manifest.webmanifest", async (_req, reply) => {
      return reply.type("application/manifest+json").send({
        name: "Relay — owner approvals",
        short_name: "Relay",
        description: "The approval queue for your Relay agents.",
        start_url: "/owner/",
        scope: "/owner/",
        display: "standalone",
        background_color: "#1e293b",
        theme_color: "#1e293b",
        icons: [
          { src: "/owner/icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "/owner/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
        ],
      });
    });

    scope.get("/owner/sw.js", async (_req, reply) => {
      return reply.type("text/javascript").send(SERVICE_WORKER);
    });

    scope.get("/owner/icon-192.png", async (_req, reply) => {
      return reply.type("image/png").send(icon(192));
    });

    scope.get("/owner/icon-512.png", async (_req, reply) => {
      return reply.type("image/png").send(icon(512));
    });

    scope.get("/owner/push/key", async (_req, reply) => {
      if (!push.publicKey) {
        return reply.status(404).send({ error: "push_not_configured" });
      }
      return reply.send({ publicKey: push.publicKey });
    });

    scope.post("/owner/push/subscribe", async (req, reply) => {
      const b = (req.body ?? {}) as {
        endpoint?: string;
        keys?: { p256dh?: string; auth?: string };
        device_label?: string;
      };
      if (!b.endpoint || !b.keys?.p256dh || !b.keys?.auth) {
        return reply
          .status(400)
          .send({ error: "invalid_request", message: "endpoint and keys.p256dh/keys.auth are required" });
      }
      await push.register({
        endpoint: b.endpoint,
        keys: { p256dh: b.keys.p256dh, auth: b.keys.auth },
        deviceLabel: b.device_label,
      });
      return reply.status(201).send({ ok: true });
    });

    scope.post("/owner/decide", async (req, reply) => {
      const b = (req.body ?? {}) as { id?: string; decision?: string; note?: string };
      if (b.id && (b.decision === "approved" || b.decision === "denied")) {
        await hub.decideApproval(b.id, b.decision, b.note || undefined);
      }
      return reply.status(303).header("Location", "/owner/").send();
    });

    scope.post("/owner/answer", async (req, reply) => {
      const b = (req.body ?? {}) as { id?: string; choice?: string; note?: string };
      if (b.id) {
        await hub.answerQuestion(b.id, { choice: b.choice || undefined, note: b.note || undefined });
      }
      return reply.status(303).header("Location", "/owner/").send();
    });
  });
}
