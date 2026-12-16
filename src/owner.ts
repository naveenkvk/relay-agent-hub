import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { deflateSync } from "node:zlib";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { RelayConfig } from "./config.js";
import type { RelayStore } from "./db/store.js";
import { AuthGuard, clientIp, safeEqual } from "./auth-guard.js";
import { Hub, PROTOCOL_VERSION, type AgentCapView, type RegistryAgentView, type AgentTrustView, type AgentWaitingView, type ApprovalRuleView, type ApprovalView, type KbProposalView, type ResultInboxEntry, type RosterEntry, type TrustDashboard, type TrustSettings, type W4Settings } from "./hub.js";
import { SETUP_AGENTS, setupMessageFor, setupMessageForRegistry } from "./setup-messages.js";
import { registerOwnerAgents } from "./owner-agents.js";
import type { PushService } from "./push.js";

/**
 * Owner approval queue + installable PWA (Phase 2: AP-2, NT-1, NT-2).
 *
 * Server-rendered, plain HTML forms, minimal client JS (service worker
 * registration + the push subscribe button) — the PRD stack line mentions
 * React for the dashboard, but the running codebase renders its owner pages
 * on the server and Phase 2 follows it (deviation noted in PHASE2.md).
 *
 * Deployment note (W-3.1): these routes live on their own listener, the
 * owner port (OWNER_PORT, default 8443) — never on the public port.
 * deploy/funnel.sh Serve-mounts /owner and /spike on the tailnet from that
 * port and does NOT mount them on Funnel, so the approval queue is never
 * on the public surface; the app itself also refuses these routes when
 * the Tailscale-Funnel-Request header is present, and when
 * OWNER_TAILSCALE_LOGIN is set it requires the Tailscale-User-Login
 * header to be the owner. Auth is the same OWNER_PASSWORD HTTP Basic
 * check as /spike/status — plus a persistent session cookie (below),
 * because Basic credentials do not survive in the iOS home-screen PWA
 * context and the owner would have to type the password on every open,
 * including notification clicks.
 *
 * The page's canonical URL is /owner/ (GET /owner 303-redirects there):
 * the service worker script lives at /owner/sw.js, whose default scope is
 * /owner/ — a page at /owner is outside that scope, so it would never be
 * controlled and navigator.serviceWorker.ready would never resolve.
 */

import { COPY_SCRIPT, TIME_AND_REFRESH_SCRIPT, agentDot, avatar, emptyState, esc, pageShell, plainLead, riskBadges, timeTag } from "./ui.js";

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
  // Path=/ (not /owner): the session authenticates both owner pages on the
  // owner port, /owner/ and /spike/status, so the status page's 10-second
  // auto-reload counts as an already-authenticated visit, not a fresh
  // password attempt, for the W-3.3 rate limit.
  return `${OWNER_SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${days * 86_400}`;
}

/** Whether this request carries a valid owner session cookie (W-3.3 rate-limit allow-list). */
export function hasValidOwnerSession(cfg: RelayConfig, req: FastifyRequest): boolean {
  const cookies = parseCookies(req.headers.cookie);
  return verifyOwnerSessionToken(cfg, cookies[OWNER_SESSION_COOKIE], Math.floor(Date.now() / 1000));
}

/** A supplied owner password is valid; also used to keep valid sign-ins out of attempt buckets. */
export function hasValidOwnerBasicAuth(cfg: RelayConfig, req: FastifyRequest): boolean {
  const header = req.headers.authorization;
  if (!header?.startsWith("Basic ")) return false;
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  return safeEqual(decoded.slice(decoded.indexOf(":") + 1), cfg.ownerPassword);
}

// --- Icons: a white "R" on the accent indigo, drawn as a tiny PNG at runtime. ---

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
  const bg = [76, 88, 196];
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
<div class="btn-row"><button class="approve" type="submit" name="decision" value="approved">Approve</button>
<button class="deny" type="submit" name="decision" value="denied">Deny</button></div>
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
<div class="btn-row"><button class="primary" type="submit">Send answer</button></div>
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
        `<td><form method="post" action="/owner/rules/delete"><input type="hidden" name="id" value="${r.id}"><button type="submit" class="small ghost">Delete</button></form></td></tr>`,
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
<div class="table-wrap"><table><thead><tr><th>ID</th><th>Agent</th><th>Category</th><th>State</th><th></th></tr></thead><tbody>${ruleRows || '<tr><td colspan="5">no rules</td></tr>'}</tbody></table></div>
<section class="card"><form method="post" action="/owner/rules">
<label>Agent id<br><input type="text" name="agent_id" required></label>
<label>Category<br><input type="text" name="category" required></label>
<label class="opt"><input type="checkbox" name="enabled" value="1" checked> Enabled</label>
<div class="btn-row"><button class="primary" type="submit">Save rule</button></div></form></section>
<h2>Budget caps (per agent, per day)</h2>
<div class="table-wrap"><table><thead><tr><th>Agent</th><th class="num">Task cap</th><th class="num">Usage cap</th><th class="num">Done today</th><th class="num">Units today</th><th>State</th></tr></thead><tbody>${capRows || '<tr><td colspan="6">no caps</td></tr>'}</tbody></table></div>
<section class="card"><form method="post" action="/owner/caps">
<label>Agent id<br><input type="text" name="agent_id" required></label>
<label>Daily task cap (blank = none)<br><input type="text" name="daily_task_cap" inputmode="numeric"></label>
<label>Daily usage cap (blank = none)<br><input type="text" name="daily_usage_cap" inputmode="numeric"></label>
<div class="btn-row"><button class="primary" type="submit">Save cap</button></div></form></section>`;
}

function trustSection(agents: AgentTrustView[], settings: TrustSettings): string {
  const agentRows = agents
    .map(
      (a) =>
        `<tr><td>${esc(a.label)}</td><td>${esc(a.agent_id)}</td><td>${a.trust_tier}</td><td>${esc(a.compartments.join(", "))}</td></tr>`,
    )
    .join("");
  return `<h2>Trust tiers &amp; compartments (Phase 6, W-1)</h2>
<p class="meta">Tier 1 is most trusted. An agent reads a KB document only within its own compartments, and only when its tier is at least as trusted as the document's sensitivity (or it is named in the document's allowed agents). Tiers and compartments are yours alone — no agent can change them.</p>
<div class="table-wrap"><table><thead><tr><th>Agent</th><th>ID</th><th class="num">Trust tier</th><th>Compartments</th></tr></thead><tbody>${agentRows || '<tr><td colspan="4">no agents yet</td></tr>'}</tbody></table></div>
<section class="card"><form method="post" action="/owner/trust/tier">
<label>Agent id<br><input type="text" name="agent_id" required></label>
<label>Trust tier (1–3)<br><input type="text" name="trust_tier" inputmode="numeric" required></label>
<div class="btn-row"><button class="primary" type="submit">Save tier</button></div></form></section>
<section class="card"><form method="post" action="/owner/trust/compartments">
<label>Agent id<br><input type="text" name="agent_id" required></label>
<label>Compartments (comma-separated: personal, work — blank restores the default)<br><input type="text" name="compartments"></label>
<div class="btn-row"><button class="primary" type="submit">Save compartments</button></div></form></section>
<section class="card"><form method="post" action="/owner/trust/settings">
<label>Combination guard: distinct sensitive documents (travel, location, routine, people) an agent below tier 1 may be served in 24h before you are notified<br><input type="text" name="guard_threshold" inputmode="numeric" value="${settings.guard_threshold}"></label>
<label>Guard-exempt agent ids (comma-separated)<br><input type="text" name="guard_exempt_agents" value="${esc(settings.guard_exempt_agents.join(", "))}"></label>
<label class="opt"><input type="checkbox" name="search_stubs_for_tier3" value="1"${settings.search_stubs_for_tier3 ? " checked" : ""}> Let tier-3 agents see routing-hint stubs (path + title only) in KB search</label>
<div class="btn-row"><button class="primary" type="submit">Save trust settings</button></div></form></section>`;
}

function trustDashboardSection(dash: TrustDashboard): string {
  // W-1.9: "what this agent can see about you", per agent — plus, per
  // document, the exposure list: who has already been served its content
  // and therefore cannot un-see it, whatever the tiers say later.
  const agentCards = dash.agents
    .map((a) => {
      const byTier = a.visible_by_tier.map((v) => `${v.count} at tier ${v.sensitivity_tier}`).join(" · ");
      return (
        `<div class="agent-card"><div class="agent-head">${avatar(a.label, a.agent_id)}<div>` +
        `<div class="agent-name">${esc(a.label)}</div><div class="agent-id">${esc(a.agent_id)}</div></div></div>` +
        `<div class="agent-flags"><span class="badge">tier ${a.trust_tier}</span>` +
        a.compartments.map((c) => `<span class="badge">${esc(c)}</span>`).join("") + `</div>` +
        `<span class="meta">Can see ${a.visible_count} of ${dash.documents.length} documents (${esc(byTier)})</span></div>`
      );
    })
    .join("");
  const docRows = dash.documents
    .map(
      (d) =>
        `<tr><td>${esc(d.path)}</td><td>${d.sensitivity_tier}</td><td>${esc(d.compartment)}</td>` +
        `<td>${esc(d.categories.join(", ") || "—")}</td><td>${esc(d.allowed_agents.join(", ") || "—")}</td>` +
        `<td>${esc(d.exposed_to.join(", ") || "nobody yet")}</td></tr>`,
    )
    .join("");
  return `<h2>What each agent can see (W-1.9)</h2>
<div class="agent-grid">${agentCards || emptyState("No agents yet")}</div>
<div class="table-wrap"><table><thead><tr><th>Document</th><th class="num">Sensitivity</th><th>Compartment</th><th>Categories</th><th>Allowed agents</th><th>Exposed to</th></tr></thead><tbody>${docRows || '<tr><td colspan="6">no documents yet</td></tr>'}</tbody></table></div>
<p class="meta">"Exposed to" is derived from Relay's audit log of document serves since the Phase 6 upgrade: once a document has been served to an agent, raising its sensitivity later cannot un-share it from that agent.</p>`;
}


// --- W-4 owner controls (Phase 7) ---

/** The copy-ready "Tell it now" paste message for one agent (W-4.2). */
export function tellItNowMessage(label: string, waiting: AgentWaitingView): string {
  const bits: string[] = [];
  if (waiting.open_tasks > 0) bits.push(`${waiting.open_tasks} task(s) assigned to you waiting`);
  if (waiting.pending_answers > 0) bits.push(`${waiting.pending_answers} answer(s) from me waiting`);
  const waitingText = bits.length > 0 ? `Relay has ${bits.join(" and ")}.` : "Nothing is assigned to you right now, but please check in so Relay knows you are current.";
  return (
    `Hi ${label} — please check in with Relay now: call Relay's check_in tool ` +
    `(status "idle", or "working" if you are mid-task) and act on what it returns. ${waitingText} ` +
    `Include your setup acknowledgement (protocol ${PROTOCOL_VERSION}) in the check-in.`
  );
}

/**
 * Agent status + kill switch (Phase 7, W-4) — relevance-first layout:
 * one card per agent (freshness dot, flags, capabilities, pause/resume,
 * "Tell it now"), with the pause-all switch and the results/export
 * links. The W-4 settings form and setup messages live further down the
 * page in w4SettingsSection, collapsed — they are reference material,
 * not something the owner acts on at a glance.
 */
function agentControlSection(
  roster: RosterEntry[],
  waiting: AgentWaitingView[],
  settings: W4Settings,
): string {
  const waitingById = new Map(waiting.map((w) => [w.agent_id, w]));
  const cards = roster
    .map((r, i) => {
      const w = waitingById.get(r.agent_id) ?? { agent_id: r.agent_id, label: r.label, open_tasks: 0, pending_answers: 0 };
      const dot = agentDot(r.last_check_in_at, r.stale);
      const flags = [
        r.paused ? '<span class="badge risk">paused</span>' : "",
        r.pause_violation_at
          ? `<span class="badge risk">worked while paused ${timeTag(r.pause_violation_at)}</span>`
          : "",
        r.setup_stale
          ? `<span class="badge risk">setup ${r.setup_protocol_version ? esc(r.setup_protocol_version) + " (stale)" : "not reported"}</span>`
          : `<span class="badge">setup ${esc(r.setup_protocol_version ?? "")}</span>`,
        r.usage_remaining_pct != null
          ? `<span class="badge${r.usage_remaining_pct <= settings.low_usage_threshold_pct ? " risk" : ""}">usage ${r.usage_remaining_pct}% left${r.usage_resets_at ? `, resets ${esc(r.usage_resets_at.slice(0, 16).replace("T", " "))} UTC` : ""}</span>`
          : '<span class="badge">usage not reported</span>',
        r.wake_registered ? '<span class="badge">wake webhook on</span>' : "",
        ...r.capabilities.map(
          (c) => `<span class="badge" title="${esc(c.detail ?? "")}">${esc(c.name)}</span>`,
        ),
      ]
        .filter(Boolean)
        .join(" ");
      const declined = r.setup_permissions?.declined?.length
        ? `<span class="meta">declined permissions: ${esc(r.setup_permissions.declined.join(", "))}</span>`
        : "";
      return `<div class="agent-card">
<div class="agent-head">${avatar(r.label, r.agent_id)}<div>
<div class="agent-name">${esc(r.label)}</div><div class="agent-id">${esc(r.agent_id)}</div></div></div>
<div class="agent-status"><span class="dot ${dot.cls}"></span>${esc(dot.word)}<span class="meta">· last check-in ${r.last_check_in_at ? timeTag(r.last_check_in_at) : "never"}</span></div>
<div class="agent-flags">${flags}</div>${declined}
<span class="meta">${w.open_tasks} open task(s) · ${w.pending_answers} answer(s) waiting</span>
<div class="agent-actions">
<form method="post" action="/owner/pause">
<input type="hidden" name="agent_id" value="${esc(r.agent_id)}">
<input type="hidden" name="paused" value="${r.paused ? "0" : "1"}">
<button type="submit" class="small ${r.paused ? "approve" : "deny"}">${r.paused ? "Resume" : "Pause"}</button>
</form></div>
<details><summary>Tell it now</summary>
<div class="copy-block"><textarea id="tell-${i}" rows="4" readonly>${esc(tellItNowMessage(r.label, w))}</textarea>
<button type="button" class="small copy-btn" onclick="copyText('tell-${i}', this)">Copy</button></div></details></div>`;
    })
    .join("");
  return `<h2>Agents</h2>
<p class="meta">Pause stops an agent taking new work — check-ins show it paused, claims and new assignments are refused, and Relay flags an agent that keeps claiming or completing work while paused. Pause-all is the kill switch for every agent at once${settings.pause_all ? " — <strong>it is ON now</strong>" : ""}.</p>
<div class="btn-row"><form method="post" action="/owner/pause-all">
<input type="hidden" name="paused" value="${settings.pause_all ? "0" : "1"}">
<button type="submit" class="${settings.pause_all ? "approve" : "deny"}">${settings.pause_all ? "Resume all agents" : "Pause all agents"}</button>
</form>
<a class="btn" href="/owner/agents">Add / edit / retire</a>
<a class="btn" href="/owner/results">Results inbox</a>
<a class="btn ghost" href="/owner/export.json">Download owner export (JSON)</a></div>
<div class="agent-grid">${cards || emptyState("No agents yet", "Agents appear here after their first check-in.")}</div>
${COPY_SCRIPT}`;
}

/** W-4 settings + setup messages — collapsed reference material. */
function w4SettingsSection(settings: W4Settings, registry: RegistryAgentView[] = []): string {
  // W-6.4: setup blocks for every registry agent — incumbents keep
  // their tailored texts, onboarded agents get the generated message.
  const setupEntries =
    registry.length > 0
      ? registry
          .filter((a) => a.registry_status !== "retired")
          .map((a) => ({
            heading: `${a.label} (${a.agent_id})`,
            id: a.agent_id,
            text: ["muse", "chatgpt", "claude", "hermes"].includes(a.agent_id)
              ? setupMessageFor(a.agent_id)
              : setupMessageForRegistry(a),
          }))
      : SETUP_AGENTS.map((a) => ({ heading: a.heading, id: a.id, text: setupMessageFor(a.id) }));
  const setupBlocks = setupEntries
    .map(
      (a, i) => `<details><summary>${esc(a.heading)} — setup message (protocol ${PROTOCOL_VERSION})</summary>
<div class="copy-block"><textarea id="setup-${i}" rows="14" readonly>${esc(a.text)}</textarea>
<button type="button" class="small copy-btn" onclick="copyText('setup-${i}', this)">Copy</button></div>
<p class="meta"><a href="/owner/setup?agent=${esc(a.id)}">Plain text</a></p></details>`,
    )
    .join("");
  const handoffAgentRows = Object.entries(settings.handoff_by_agent)
    .map(([k, v]) => `${k}: ${v}`)
    .join(", ");
  const handoffGoalRows = Object.entries(settings.handoff_by_goal)
    .map(([k, v]) => `${k}: ${v}`)
    .join(", ");
  return `<section class="card"><form method="post" action="/owner/w4/settings">
<label>Low-usage alert threshold (% remaining)<br><input type="text" name="low_usage_threshold_pct" inputmode="numeric" value="${settings.low_usage_threshold_pct}"></label>
<label>Hand-off approval — default mode
<select name="handoff_default">
<option value="through"${settings.handoff_default === "through" ? " selected" : ""}>through (delegations claimable at once)</option>
<option value="approval"${settings.handoff_default === "approval" ? " selected" : ""}>approval (delegations wait for you)</option>
</select></label>
<p class="meta">Per-agent overrides: ${esc(handoffAgentRows || "none")} · Per-goal overrides: ${esc(handoffGoalRows || "none")} (goal wins over agent wins over default; the mode is keyed on the delegating agent)</p>
<label>Set per-agent mode — agent id<br><input type="text" name="handoff_agent_id"></label>
<label>Mode
<select name="handoff_agent_mode">
<option value="">(leave unchanged)</option>
<option value="through">through</option>
<option value="approval">approval</option>
<option value="clear">clear override</option>
</select></label>
<label>Set per-goal mode — goal id<br><input type="text" name="handoff_goal_id"></label>
<label>Mode
<select name="handoff_goal_mode">
<option value="">(leave unchanged)</option>
<option value="through">through</option>
<option value="approval">approval</option>
<option value="clear">clear override</option>
</select></label>
<div class="btn-row"><button class="primary" type="submit">Save W-4 settings</button></div></form></section>
<h3>Setup messages (protocol ${PROTOCOL_VERSION})</h3>
<p class="meta">Generated from the same canonical template the docs embed — copy one and paste it to that agent. Its next check-in acknowledgement shows on the agent card above.</p>
${setupBlocks}`;
}

// --- Relevance-first page furniture ---
//
// Both owner pages lead with what needs the owner: pending approvals and
// questions, the pause-all kill switch while it is on, pause violations,
// capped agents, and KB proposals gated on owner approval. Status and
// reference material (settings, trust, audit) sit below, collapsed.

/** Attention count for the summary strip: things only the owner can clear. */
function attentionCount(
  pending: ApprovalView[],
  kbProposals: KbProposalView[],
): number {
  return pending.length + kbProposals.filter((p) => p.requires_owner_approval).length;
}

function summaryStrip(
  waiting: number,
  roster: RosterEntry[],
  extra: { num: string; label: string }[] = [],
): string {
  const agentsOnline = roster.filter((r) => agentDot(r.last_check_in_at, r.stale).cls === "green").length;
  const paused = roster.filter((r) => r.paused).length;
  return (
    `<div class="summary-strip">` +
    `<div class="stat${waiting > 0 ? " attention" : ""}"><span class="num">${waiting}</span>waiting on you</div>` +
    `<div class="stat"><span class="num">${agentsOnline} / ${roster.length}</span>agents online</div>` +
    (paused > 0 ? `<div class="stat attention"><span class="num">${paused}</span>agents paused</div>` : "") +
    extra.map((s) => `<div class="stat"><span class="num">${s.num}</span>${esc(s.label)}</div>`).join("") +
    `</div>`
  );
}

/** Banners for state the owner should notice before anything else. */
function attentionBanners(
  roster: RosterEntry[],
  settings: W4Settings | null,
  caps: AgentCapView[],
): string {
  const banners: string[] = [];
  if (settings?.pause_all) {
    banners.push(
      `<div class="banner danger"><strong>All agents are paused</strong> (pause-all kill switch is on). No agent can take new work until you resume them.
<form method="post" action="/owner/pause-all" style="display:inline">
<input type="hidden" name="paused" value="0">
<button type="submit" class="approve">Resume all agents</button>
</form></div>`,
    );
  }
  for (const r of roster) {
    if (r.pause_violation_at) {
      banners.push(
        `<div class="banner"><strong>${esc(r.label)}</strong> tried to claim or complete work while paused (${timeTag(r.pause_violation_at)}). It stays paused until you resume it below.</div>`,
      );
    }
  }
  for (const c of caps) {
    if (c.capped) {
      banners.push(
        `<div class="banner"><strong>${esc(c.agent_id)}</strong> has hit its daily budget cap and is capped until ${esc(c.resets_at)}.</div>`,
      );
    }
  }
  return banners.join("");
}

/** KB proposals gated on the owner, as attention items. */
function ownerKbAttention(kbProposals: KbProposalView[]): string {
  const gated = kbProposals.filter((p) => p.requires_owner_approval);
  if (gated.length === 0) return "";
  const rows = gated
    .map(
      (p) =>
        `<li><strong>${esc(p.path)}</strong> (${esc(p.kind)}, proposed by ${esc(p.agent_id)} ${timeTag(p.created_at)}) — needs your approval before it can be applied. <a href="/spike/status#kb-proposals">See it on the status page</a></li>`,
    )
    .join("");
  return `<section class="card"><h3>Knowledge-base changes waiting on you (${gated.length})</h3><ul class="plain">${rows}</ul></section>`;
}

function renderResultsPage(entries: ResultInboxEntry[], roster: RosterEntry[], msg: string | null): string {
  const cards = entries
    .map((e) => {
      const t = e.task;
      const reviewers = roster
        .filter((r) => r.agent_id !== t.result_by_agent_id)
        .map((r) => `<option value="${esc(r.agent_id)}">${esc(r.label)} (${esc(r.agent_id)})${r.paused ? " — paused" : ""}</option>`)
        .join("");
      const reviewRows = e.reviews
        .map(
          (r) =>
            `<li><strong>${esc(r.reviewer_agent_id ?? "?")}</strong> — ${esc(r.status)}` +
            `${r.verdict ? `: ${esc(r.verdict)}` : ""} <span class="meta">(${esc(r.task_id)}, asked ${timeTag(r.created_at)}${r.completed_at ? `, verdict ${timeTag(r.completed_at)}` : ""})</span></li>`,
        )
        .join("");
      return `<section class="card">
<h3>${esc(t.title)}</h3>
<p class="meta">${esc(t.id)} · done by ${esc(t.result_by_agent_id ?? "?")}${t.completed_at ? ` · ${timeTag(t.completed_at)}` : ""}${t.goal_id ? ` · goal ${esc(t.goal_id)}` : ""}</p>
<details><summary>Original instructions</summary><p class="context">${esc(t.instructions)}</p></details>
<p><strong>Result:</strong> ${esc(t.result_summary ?? "(no summary)")}</p>
${reviewRows ? `<p class="label">Reviews</p><ul class="plain">${reviewRows}</ul>` : "<p class=\"meta\">No review yet.</p>"}
<form method="post" action="/owner/results/review">
<input type="hidden" name="task_id" value="${esc(t.id)}">
<label>Second agent to check this
<select name="reviewer_agent_id">${reviewers}</select></label>
<div class="btn-row"><button class="primary" type="submit">Request review</button></div>
</form></section>`;
    })
    .join("");
  return pageShell({
    title: "results inbox",
    active: "results",
    protocolVersion: PROTOCOL_VERSION,
    narrow: true,
    body: `<div class="page-head"><h1>Results inbox</h1>
<p class="lede">${entries.length} finished task${entries.length === 1 ? "" : "s"}. One click assigns a second agent a review task linked to the original; its verdict lands back here. The reviewer gets the original task and result, and any attached KB references still resolve against its trust tier.</p></div>
${msg ? `<div class="banner">${esc(msg)}</div>` : ""}
${cards || emptyState("No finished tasks yet", "Completed work lands here, ready for a second-agent review.")}`,
    scripts: TIME_AND_REFRESH_SCRIPT,
  });
}

function renderPage(
  pending: ApprovalView[],
  decided: ApprovalView[],
  pushEnabled: boolean,
  pushKey: boolean,
  rules: ApprovalRuleView[] = [],
  caps: AgentCapView[] = [],
  lockout: { locked: boolean; failures: number; threshold: number } = {
    locked: false,
    failures: 0,
    threshold: 20,
  },
  trust: { agents: AgentTrustView[]; settings: TrustSettings; dashboard: TrustDashboard } | null = null,
  w4: { roster: RosterEntry[]; waiting: AgentWaitingView[]; settings: W4Settings; registry?: RegistryAgentView[] } | null = null,
  kbProposals: KbProposalView[] = [],
): string {
  // W-3.3: while the global login lockout is active, failed logins answer
  // 429; the owner clears it from here (a correct password still signs in).
  const lockoutBanner = lockout.locked
    ? `<div class="banner danger"><span><strong>Login lockout active.</strong> ${lockout.failures} failed owner logins in the last hour. New login attempts are refused until you clear it.</span>
<form method="post" action="/owner/unlock"><button class="primary" type="submit">Clear lockout</button></form></div>`
    : lockout.failures > 0
      ? `<p class="meta">Failed owner logins in the last hour: ${lockout.failures} (lockout trips at ${lockout.threshold}).</p>`
      : "";
  const pushSection = pushEnabled
    ? `<section class="card"><h3>Notifications</h3>
<p id="push-status">Get a push on this device when an agent asks something.</p>
<div class="btn-row"><button class="primary" type="button" onclick="enablePush()">Enable notifications on this device</button></div></section>`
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
  return pageShell({
    title: "approvals",
    active: "approvals",
    protocolVersion: PROTOCOL_VERSION,
    narrow: true,
    headExtra: `<link rel="manifest" href="/owner/manifest.webmanifest">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f7f8f8">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#08090a">
<link rel="apple-touch-icon" href="/owner/icon-192.png">`,
    body: `<div class="page-head"><h1>Approvals</h1>
<p class="lede">${pending.length === 0 ? "Nothing is waiting on a decision." : `${pending.length} decision${pending.length === 1 ? "" : "s"} waiting on you.`}</p></div>
${summaryStrip(attentionCount(pending, kbProposals), w4?.roster ?? [])}
<h2>Needs your attention</h2>
${lockoutBanner}
${w4 ? attentionBanners(w4.roster, w4.settings, caps) : ""}
${pending.map(pendingCard).join("")}
${ownerKbAttention(kbProposals)}
${pending.length === 0 && attentionCount(pending, kbProposals) === 0 ? emptyState("All clear", "Approvals and questions from your agents will appear here.") : ""}
${w4 ? agentControlSection(w4.roster, w4.waiting, w4.settings) : ""}
<h2>Decided</h2>
<div class="table-wrap"><table><thead><tr><th>Agent</th><th>Kind</th><th>Prompt</th><th>Outcome</th><th>At (UTC)</th></tr></thead><tbody>${decided.map(decidedRow).join("") || '<tr><td colspan="5">nothing yet</td></tr>'}</tbody></table></div>
<h2>Settings &amp; reference</h2>
<details class="section"><summary>Notifications</summary>
${pushSection}
</details>
<details class="section"><summary>Approval rules &amp; budget caps</summary>
${phase5Section(rules, caps)}
</details>
${w4 ? `<details class="section"><summary>Agent settings &amp; setup messages</summary>
${w4SettingsSection(w4.settings, w4.registry ?? [])}
</details>` : ""}
${trust ? `<details class="section"><summary>Trust tiers &amp; compartments</summary>
${trustSection(trust.agents, trust.settings)}
</details>
<details class="section"><summary>What each agent can see</summary>
${trustDashboardSection(trust.dashboard)}
</details>` : ""}`,
    scripts: `<script>
if ("serviceWorker" in navigator) { navigator.serviceWorker.register("/owner/sw.js", { scope: "/owner/" }).catch(() => {}); }
</script>
${pushScript}
${TIME_AND_REFRESH_SCRIPT}`,
  });
}

// --- Owner-port guard (W-3.1, W-3.3) ---
//
// Runs before every route on the owner port: refuse Funnel traffic,
// require the owner's Tailscale login when configured, then session-cookie
// or Basic auth with a constant-time password compare. Only supplied wrong
// Basic passwords count toward the global lockout and failed-login audit;
// requests without credentials still answer 401 but are not password tries.
// A correct password still signs in while locked to reach the Unlock button.

async function ownerAuthGuard(
  cfg: RelayConfig,
  hub: Hub,
  authGuard: AuthGuard,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  // W-3.1: Funnel marks the requests it brings in from the internet with
  // this header — owner pages are never served to one, even if someone
  // mounts them on Funnel by mistake.
  if (req.headers["tailscale-funnel-request"] !== undefined) {
    await reply.status(403).send("owner pages are not available over Funnel — use the tailnet");
    return;
  }
  // W-3.1: when OWNER_TAILSCALE_LOGIN is set, the request must arrive over
  // Serve as the owner (tailscaled adds this header; a direct or
  // password-only request has no such header and is refused).
  if (cfg.ownerTailscaleLogin) {
    const loginHeader = req.headers["tailscale-user-login"];
    const login = Array.isArray(loginHeader) ? (loginHeader[0] ?? "") : (loginHeader ?? "");
    if (!safeEqual(login, cfg.ownerTailscaleLogin)) {
      await reply.status(403).send("owner pages require the owner's Tailscale login");
      return;
    }
  }
  const nowUnix = Math.floor(Date.now() / 1000);
  const cookies = parseCookies(req.headers.cookie);
  const viaCookie = verifyOwnerSessionToken(cfg, cookies[OWNER_SESSION_COOKIE], nowUnix);
  const viaBasic = hasValidOwnerBasicAuth(cfg, req);
  if (!viaCookie && !viaBasic) {
    // Browser/PWA background fetches carry no Basic password. They must stay
    // protected, but must not inflate the password-attempt counter or audit.
    const passwordAttempt = req.headers.authorization?.startsWith("Basic ") ?? false;
    if (passwordAttempt) {
      const tripped = authGuard.recordFailure();
      await hub.logAuthEvent("auth.failed_login", "owner", {
        ip: clientIp(req),
        path: req.url,
        locked: authGuard.isLocked(),
      });
      if (tripped) {
        await hub.logAuthEvent("auth.lockout_activated", "owner", {
          failures_in_window: authGuard.failuresInWindow(),
        });
      }
    }
    if (authGuard.isLocked()) {
      await reply
        .status(429)
        .send("too many failed owner logins — locked; sign in with the owner password, then clear the lockout");
      return;
    }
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
}

/**
 * Mount the owner pages — /owner/* and /spike/status — on the given app
 * (the owner-port listener, W-3.1). The guard above covers every route.
 */
export function registerOwnerPages(
  app: FastifyInstance,
  cfg: RelayConfig,
  hub: Hub,
  push: PushService,
  store: RelayStore,
  authGuard: AuthGuard,
) {
  app.addHook("preHandler", async (req, reply) => {
    await ownerAuthGuard(cfg, hub, authGuard, req, reply);
  });
  registerOwner(app, cfg, hub, push, authGuard);
  registerOwnerAgents(app, cfg, hub);
  registerStatusPage(app, hub, store);
}

export function registerOwner(
  app: FastifyInstance,
  cfg: RelayConfig,
  hub: Hub,
  push: PushService,
  authGuard: AuthGuard,
) {
  void app.register(async (scope) => {
    // The canonical page URL is /owner/ — the service worker's scope.
    // This redirect lives inside the auth guard, so an unauthenticated
    // request still gets a 401, never the redirect.
    // Self-hosted GSAP for the owner-UI motion layer (no CDN — tailnet
    // pages make no external requests). Behind the same auth guard.
    let gsapJs: string | null = null;
    scope.get("/owner/assets/gsap.min.js", async (_req, reply) => {
      if (gsapJs === null) {
        try {
          const req_ = createRequire(import.meta.url);
          gsapJs = readFileSync(req_.resolve("gsap/dist/gsap.min.js"), "utf8");
        } catch {
          gsapJs = "";
        }
      }
      return reply
        .type("application/javascript")
        .header("Cache-Control", "private, max-age=86400")
        .send(gsapJs);
    });

    scope.get("/owner", async (_req, reply) => {
      return reply.status(303).header("Location", "/owner/").send();
    });

    scope.get("/owner/", async (_req, reply) => {
      const { pending, decided } = await hub.listApprovals();
      const rules = await hub.listApprovalRules();
      const caps = await hub.listAgentCaps();
      const trustAgents = await hub.listAgentTrust();
      const trustSettings = await hub.getTrustSettings();
      const trustDashboard = await hub.trustDashboard();
      const w4 = {
        roster: await hub.agentRoster(),
        waiting: await hub.agentWaitingCounts(),
        settings: await hub.getW4Settings(),
        registry: await hub.listRegistryAgents(),
      };
      const kbProposals = await hub.listPendingKbProposals();
      return reply.type("text/html").send(
        renderPage(pending, decided, push.enabled, Boolean(push.publicKey), rules, caps, {
          locked: authGuard.isLocked(),
          failures: authGuard.failuresInWindow(),
          threshold: cfg.rateLimitLockoutThreshold ?? 20,
        }, { agents: trustAgents, settings: trustSettings, dashboard: trustDashboard }, w4, kbProposals),
      );
    });

    // W-3.3: clear the global login lockout. Owner-only — this route sits
    // behind the owner guard, and a correct password still signs in while
    // locked, so the owner can always reach it.
    scope.post("/owner/unlock", async (_req, reply) => {
      authGuard.clear();
      await hub.logAuthEvent("auth.lockout_cleared", "owner", {});
      return reply.status(303).header("Location", "/owner/").send();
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

    // Trust tiers & compartments (Phase 6, W-1): owner-only, like
    // everything on this page. Invalid input stores nothing.
    scope.post("/owner/trust/tier", async (req, reply) => {
      const b = (req.body ?? {}) as { agent_id?: string; trust_tier?: string };
      const tier = b.trust_tier ? Number(b.trust_tier) : NaN;
      if (b.agent_id && Number.isInteger(tier)) {
        try {
          await hub.setAgentTrustTier(b.agent_id, tier);
        } catch {
          // Invalid tier: back to the page, nothing stored.
        }
      }
      return reply.status(303).header("Location", "/owner/").send();
    });

    scope.post("/owner/trust/compartments", async (req, reply) => {
      const b = (req.body ?? {}) as { agent_id?: string; compartments?: string };
      if (b.agent_id) {
        try {
          await hub.setAgentCompartments(
            b.agent_id,
            (b.compartments ?? "").split(",").map((x) => x.trim()).filter(Boolean),
          );
        } catch {
          // Invalid input: back to the page, nothing stored.
        }
      }
      return reply.status(303).header("Location", "/owner/").send();
    });

    scope.post("/owner/trust/settings", async (req, reply) => {
      const b = (req.body ?? {}) as {
        guard_threshold?: string;
        guard_exempt_agents?: string;
        search_stubs_for_tier3?: string;
      };
      const threshold = b.guard_threshold ? Number(b.guard_threshold) : NaN;
      try {
        await hub.setTrustSettings({
          guard_threshold: Number.isInteger(threshold) && threshold >= 1 ? threshold : undefined,
          guard_exempt_agents: (b.guard_exempt_agents ?? "").split(",").map((x) => x.trim()).filter(Boolean),
          search_stubs_for_tier3: b.search_stubs_for_tier3 === "1",
        });
      } catch {
        // Invalid input: back to the page, nothing stored.
      }
      return reply.status(303).header("Location", "/owner/").send();
    });


    // --- W-4 owner controls (Phase 7) ---

    // Kill switch (W-4.1): pause/resume one agent, or all of them.
    scope.post("/owner/pause", async (req, reply) => {
      const b = (req.body ?? {}) as { agent_id?: string; paused?: string };
      if (b.agent_id) {
        try {
          await hub.setAgentPaused(b.agent_id, b.paused === "1");
        } catch {
          // Invalid input: back to the page, nothing stored.
        }
      }
      return reply.status(303).header("Location", "/owner/").send();
    });

    scope.post("/owner/pause-all", async (req, reply) => {
      const b = (req.body ?? {}) as { paused?: string };
      await hub.setPauseAll(b.paused === "1");
      return reply.status(303).header("Location", "/owner/").send();
    });

    // W-4 settings (W-4.6 threshold, W-4.7 hand-off modes).
    scope.post("/owner/w4/settings", async (req, reply) => {
      const b = (req.body ?? {}) as {
        low_usage_threshold_pct?: string;
        handoff_default?: string;
        handoff_agent_id?: string;
        handoff_agent_mode?: string;
        handoff_goal_id?: string;
        handoff_goal_mode?: string;
      };
      const current = await hub.getW4Settings();
      const byAgent = { ...current.handoff_by_agent };
      const byGoal = { ...current.handoff_by_goal };
      const applyMode = (map: Record<string, "through" | "approval">, key?: string, mode?: string) => {
        if (!key?.trim() || !mode) return;
        if (mode === "clear") delete map[key.trim()];
        else if (mode === "through" || mode === "approval") map[key.trim()] = mode;
      };
      applyMode(byAgent, b.handoff_agent_id, b.handoff_agent_mode);
      applyMode(byGoal, b.handoff_goal_id, b.handoff_goal_mode);
      const threshold = b.low_usage_threshold_pct ? Number(b.low_usage_threshold_pct) : NaN;
      await hub.setW4Settings({
        low_usage_threshold_pct:
          Number.isFinite(threshold) && threshold > 0 && threshold < 100 ? threshold : undefined,
        handoff_default:
          b.handoff_default === "approval" || b.handoff_default === "through" ? b.handoff_default : undefined,
        handoff_by_agent: byAgent,
        handoff_by_goal: byGoal,
      });
      return reply.status(303).header("Location", "/owner/").send();
    });

    // Results inbox (W-4.4) + one-click second-agent review.
    scope.get("/owner/results", async (req, reply) => {
      const q = req.query as { msg?: string };
      const entries = await hub.listResults(50);
      const roster = await hub.agentRoster();
      return reply.type("text/html").send(renderResultsPage(entries, roster, q.msg ?? null));
    });

    scope.post("/owner/results/review", async (req, reply) => {
      const b = (req.body ?? {}) as { task_id?: string; reviewer_agent_id?: string };
      let msg = "Review requested.";
      if (b.task_id && b.reviewer_agent_id) {
        try {
          const review = await hub.requestReview(b.task_id, b.reviewer_agent_id);
          msg = `Review requested: ${review.id} assigned to ${b.reviewer_agent_id}.`;
        } catch (err) {
          msg = `Could not request review: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      return reply
        .status(303)
        .header("Location", `/owner/results?msg=${encodeURIComponent(msg)}`)
        .send();
    });

    // Owner export (W-4.8): one JSON download, credentials excluded.
    scope.get("/owner/export.json", async (_req, reply) => {
      const data = await hub.ownerExport();
      const stamp = new Date().toISOString().slice(0, 10);
      return reply
        .type("application/json")
        .header("Content-Disposition", `attachment; filename="relay-export-${stamp}.json"`)
        .send(JSON.stringify(data, null, 2));
    });

    // Setup-message generator (W-4.5): plain-text canonical setup text.
    scope.get("/owner/setup", async (req, reply) => {
      const q = req.query as { agent?: string };
      const id = q.agent ?? "muse";
      const registered = await hub.getRegistryAgent(id);
      const text =
        registered && !["muse", "chatgpt", "claude", "hermes"].includes(id)
          ? setupMessageForRegistry(registered)
          : setupMessageFor(id);
      return reply.type("text/plain; charset=utf-8").send(text);
    });

    scope.get("/owner/manifest.webmanifest", async (_req, reply) => {
      return reply.type("application/manifest+json").send({
        name: "Relay — owner approvals",
        short_name: "Relay",
        description: "The approval queue for your Relay agents.",
        start_url: "/owner/",
        scope: "/owner/",
        display: "standalone",
        background_color: "#08090a",
        theme_color: "#08090a",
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

// --- Owner status page (W-3.1: lives on the owner port now, behind the
// owner-port guard in registerOwnerPages — no password check here).

function registerStatusPage(app: FastifyInstance, hub: Hub, store: RelayStore) {
  app.get("/spike/status", async (_req, reply) => {
    const data = await store.statusData();
    const approvals = await hub.listApprovals();
    const approvalRows = approvals.pending
      .map(
        (a) =>
          `<tr><td>${esc(a.id)}</td><td>${esc(a.agent_label)}</td><td>${esc(a.kind)}</td><td>${esc(a.prompt)}</td><td>${timeTag(a.created_at)}</td></tr>`,
      )
      .join("");
    const kbProposals = await hub.listPendingKbProposals();
    const kbProposalRows = kbProposals
      .map(
        (p) =>
          `<tr><td>${esc(p.id)}</td><td>${esc(p.path)}</td><td>${esc(p.kind)}</td><td>${esc(p.agent_id)}</td>` +
          `<td>${p.requires_owner_approval ? "yes" : "no"}</td><td>${timeTag(p.created_at)}</td></tr>`,
      )
      .join("");
    const agentRows = data.latestCheckins
      .map(
        (c) =>
          `<tr><td>${esc(c.agentLabel)}</td><td>${esc(c.agentId)}</td><td>${esc(c.status)}</td><td>${timeTag(c.at)}</td></tr>`,
      )
      .join("");
    const auditEvents = await hub.listAuditEvents(50);
    const auditRows = auditEvents
      .map(
        (e) =>
          `<tr><td>${timeTag(e.at)}</td><td>${esc(e.actor_agent_id)}</td><td>${esc(e.action)}</td><td>${esc(e.target)}</td><td>${esc(e.detail ? JSON.stringify(e.detail) : "")}</td></tr>`,
      )
      .join("");
    const rules = await hub.listApprovalRules();
    const caps = await hub.listAgentCaps();
    const boss = await hub.bossStatus({ agentId: "owner", agentLabel: "Owner" });
    const roster = await hub.agentRoster();
    // W-2.6: agent cards with a status dot and a friendly name.
    const waitingCounts = await hub.agentWaitingCounts();
    const waitingById = new Map(waitingCounts.map((w) => [w.agent_id, w]));
    const rosterRows = roster
      .map((r, i) => {
        const dot = agentDot(r.last_check_in_at, r.stale);
        const w = waitingById.get(r.agent_id) ?? { agent_id: r.agent_id, label: r.label, open_tasks: 0, pending_answers: 0 };
        const flags = [
          r.paused ? ' <span class="badge risk">paused</span>' : "",
          r.pause_violation_at ? ' <span class="badge risk">worked while paused</span>' : "",
          r.setup_stale
            ? ` <span class="badge risk">setup ${r.setup_protocol_version ? esc(r.setup_protocol_version) + " stale" : "not reported"}</span>`
            : ` <span class="badge">setup ${esc(r.setup_protocol_version ?? "")}</span>`,
          r.usage_remaining_pct != null ? ` <span class="badge">usage ${r.usage_remaining_pct}% left</span>` : "",
          r.wake_registered ? ' <span class="badge">wake on</span>' : "",
          ...r.capabilities.map((c) => ` <span class="badge" title="${esc(c.detail ?? "")}">${esc(c.name)}</span>`),
        ].join("");
        return (
          `<div class="agent-card"><div class="agent-head">${avatar(r.label, r.agent_id)}<div>` +
          `<div class="agent-name"><strong>${esc(r.label)}</strong></div><div class="agent-id">${esc(r.agent_id)}</div></div></div>` +
          `<div class="agent-status"><span class="dot ${dot.cls}"></span>${esc(dot.word)}` +
          `<span class="meta">· wake ${esc(r.wake_mode)} · every ${r.expected_cadence_minutes ?? "—"} min</span></div>` +
          (flags ? `<div class="agent-flags">${flags}</div>` : "") +
          `<span class="meta">Last check-in ${r.last_check_in_at ? timeTag(r.last_check_in_at) : "never"}</span>` +
          `<details><summary>Tell it now</summary><div class="copy-block"><textarea id="status-tell-${i}" rows="4" readonly>${esc(tellItNowMessage(r.label, w))}</textarea>` +
          `<button type="button" class="small copy-btn" onclick="copyText('status-tell-${i}', this)">Copy</button></div></details></div>`
        );
      })
      .join("");
    // W-2.5: summary strip counts, attention first.
    const tasksRunning = data.tasks.filter((t) => t.status === "claimed").length;
    const bossLabel = boss.holder_agent_id
      ? (roster.find((r) => r.agent_id === boss.holder_agent_id)?.label ?? boss.holder_agent_id)
      : null;
    const w4Settings = await hub.getW4Settings();
    const strip = summaryStrip(attentionCount(approvals.pending, kbProposals), roster, [
      { num: String(tasksRunning), label: "tasks running" },
      { num: bossLabel ? esc(bossLabel) : "—", label: "boss lease holder" },
    ]);
    // W-2.7: goal view — tasks grouped under their goal, delegation
    // chains nested by parent, so a chain reads as one story.
    type TaskRowT = (typeof data.tasks)[number];
    const taskLabel = (t: TaskRowT) =>
      `${esc(t.title)} — ${esc(t.status)}${t.assigneeAgentId ? ` · assigned to ${esc(t.assigneeAgentId)}` : ""}` +
      `${t.replayOf ? ` (replay of ${esc(t.replayOf)})` : ""}${t.replayedAs ? ` (replayed as ${esc(t.replayedAs)})` : ""}` +
      ` <span class="meta">${esc(t.id)}</span>`;
    const renderTree = (tasks: TaskRowT[], parentId: string | null, seen: Set<string>): string => {
      const kids = tasks.filter((t) => (t.parentTaskId ?? null) === parentId && !seen.has(t.id));
      if (kids.length === 0) return "";
      return (
        `<ul class="goal-tree">` +
        kids
          .map((t) => {
            seen.add(t.id);
            return `<li class="filterable" data-status="${esc(t.status)}" data-agent="${esc(t.assigneeAgentId ?? t.createdByAgentId)}">${taskLabel(t)}${renderTree(tasks, t.id, seen)}</li>`;
          })
          .join("") +
        `</ul>`
      );
    };
    const goals = new Map<string, TaskRowT[]>();
    for (const t of data.tasks) {
      const g = t.goalId ?? "(no goal)";
      goals.set(g, [...(goals.get(g) ?? []), t]);
    }
    const goalView = [...goals.entries()]
      .map(([goal, tasks]) => {
        const seen = new Set<string>();
        let tree = renderTree(tasks, null, seen);
        // Any task whose parent lives outside this goal group still shows.
        const orphans = tasks.filter((t) => !seen.has(t.id));
        if (orphans.length > 0) {
          tree += `<ul class="goal-tree">${orphans.map((t) => `<li class="filterable" data-status="${esc(t.status)}" data-agent="${esc(t.assigneeAgentId ?? t.createdByAgentId)}">${taskLabel(t)}</li>`).join("")}</ul>`;
        }
        return `<h3>Goal: ${esc(goal)}</h3>${tree || "<p>No tasks.</p>"}`;
      })
      .join("");
    // W-2.8: short summaries with Show more for the long ones.
    const resultRows = data.results
      .map((r) => {
        const summary =
          r.summary.length > 140
            ? `${esc(r.summary.slice(0, 140))}… <details><summary>Show more</summary>${esc(r.summary)}</details>`
            : esc(r.summary);
        return `<tr class="filterable" data-status="done" data-agent="${esc(r.agentId)}"><td>${esc(r.agentLabel)}</td><td>${esc(r.taskId)}${r.taskTitle ? ` (${esc(r.taskTitle)})` : ""}</td><td>${summary}</td><td>${timeTag(r.at)}</td></tr>`;
      })
      .join("");
    const filterChips =
      `<p>Filter: <button class="chip active" data-filter="all">All</button> ` +
      ["open", "claimed", "done"].map((st) => `<button class="chip" data-filter="${st}">${st}</button>`).join(" ") +
      ` <span class="meta">— filters the goal view and results below</span></p>`;
    const clientRows = data.clients
      .map((c) => `<tr><td>${esc(c.client_name ?? "")}</td><td>${esc(c.client_id)}</td></tr>`)
      .join("");
    const html = pageShell({
      title: "status",
      active: "status",
      protocolVersion: PROTOCOL_VERSION,
      body: `<div class="page-head"><h1>Status</h1>
<p class="lede">What your agents are doing, what is waiting on you, and the audit trail behind it.</p></div>
${strip}
<h2>Needs your attention</h2>
${approvals.pending.length > 0 ? `<div class="banner"><span><strong>${approvals.pending.length} approval${approvals.pending.length === 1 ? "" : "s"} waiting on you.</strong></span><a class="btn primary" href="/owner/">Decide now</a></div>` : ""}
${attentionBanners(roster, w4Settings, caps)}
<h3>Pending approvals (${approvals.pending.length})</h3>
<div class="table-wrap"><table><thead><tr><th>ID</th><th>Agent</th><th>Kind</th><th>Prompt</th><th>Asked</th></tr></thead><tbody>${approvalRows || '<tr><td colspan="5">none pending</td></tr>'}</tbody></table></div>
${ownerKbAttention(kbProposals)}
${approvals.pending.length === 0 && attentionCount(approvals.pending, kbProposals) === 0 ? emptyState("All clear", "Nothing is waiting on a decision from you.") : ""}
<h2>Agent roster (wake registry)</h2>
<div class="agent-grid">${rosterRows || emptyState("No agents yet", "Agents appear here after their first check-in.")}</div>
<h2>Boss lease</h2>
<section class="card"><p>Holder: <strong>${bossLabel ? esc(bossLabel) : "none (free or expired)"}</strong>${boss.lease_expires_at ? ` <span class="meta">— lease expires ${timeTag(boss.lease_expires_at)}</span>` : ""}</p>
<p class="meta">Goal brief: ${boss.goal_brief ? esc(boss.goal_brief) : "none stored"}</p></section>
<h2>Tasks by goal</h2>
${filterChips}
${goalView || emptyState("No tasks yet")}
<h2>Results posted</h2>
<p class="meta">Finished work with second-agent reviews lives in the <a href="/owner/results">Results inbox</a>; agent control, setup messages and the owner export are on the <a href="/owner/">owner page</a>.</p>
<div class="table-wrap"><table><thead><tr><th>Agent</th><th>Task</th><th>Summary</th><th>At</th></tr></thead><tbody>${resultRows || '<tr><td colspan="4">none yet</td></tr>'}</tbody></table></div>
<h2 id="kb-proposals">Pending KB proposals (${kbProposals.length})</h2>
<div class="table-wrap"><table><thead><tr><th>ID</th><th>Path</th><th>Kind</th><th>Proposer</th><th>Needs owner approval</th><th>Proposed</th></tr></thead><tbody>${kbProposalRows || '<tr><td colspan="6">none pending</td></tr>'}</tbody></table></div>
<h2>Agents that have checked in</h2>
<div class="table-wrap"><table><thead><tr><th>Label</th><th>Agent ID</th><th>Last status</th><th>Last check-in</th></tr></thead><tbody>${agentRows || '<tr><td colspan="4">none yet</td></tr>'}</tbody></table></div>
<details class="section"><summary>Approval rules &amp; budget caps</summary>
<p>Approval rules: ${rules.length ? esc(rules.map((r) => `#${r.id} ${r.agent_id}/${r.category}${r.enabled ? "" : " (disabled)"}`).join(", ")) : "none"}<br>
Budget caps: ${caps.length ? esc(caps.map((c) => `${c.agent_id}: tasks ${c.daily_task_cap ?? "∞"}/day, usage ${c.daily_usage_cap ?? "∞"}/day${c.capped ? " — CAPPED" : ""}`).join(", ")) : "none"}<br>
Set them on the <a href="/owner/">owner page</a>.</p>
</details>
<details class="section"><summary>Audit timeline (latest ${auditEvents.length})</summary>
<div class="table-wrap"><table><thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Target</th><th>Detail</th></tr></thead><tbody>${auditRows || '<tr><td colspan="5">none yet</td></tr>'}</tbody></table></div>
</details>
<details class="section"><summary>Registered OAuth clients</summary>
<div class="table-wrap"><table><thead><tr><th>Client name</th><th>Client ID</th></tr></thead><tbody>${clientRows || '<tr><td colspan="2">none yet</td></tr>'}</tbody></table></div>
</details>`,
      scripts: `<script>
document.querySelectorAll("[data-filter]").forEach((chip) => {
  chip.addEventListener("click", () => {
    document.querySelectorAll("[data-filter]").forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    const f = chip.getAttribute("data-filter");
    document.querySelectorAll(".filterable").forEach((el) => {
      el.style.display = f === "all" || el.getAttribute("data-status") === f ? "" : "none";
    });
  });
});
</script>
${COPY_SCRIPT}
${TIME_AND_REFRESH_SCRIPT}`,
    });
    return reply.type("text/html").send(html);
  });

}
