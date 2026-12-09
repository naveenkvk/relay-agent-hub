import Fastify, { type FastifyInstance } from "fastify";
import formbody from "@fastify/formbody";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { RelayConfig } from "./config.js";
import { createDb, createPool, runMigrations, type Pool } from "./db/index.js";
import { RelayStore } from "./db/store.js";
import { Hub } from "./hub.js";
import { PushService, type PushSendFn } from "./push.js";
import { registerOwner } from "./owner.js";
import { registerOAuth, verifyAccessToken } from "./oauth.js";
import { registerApi } from "./api.js";
import { buildMcpServer } from "./mcp.js";

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export interface BuiltApp {
  app: FastifyInstance;
  store: RelayStore;
  hub: Hub;
  push: PushService;
  pool: Pool;
}

export async function buildApp(
  cfg: RelayConfig,
  opts?: { pool?: Pool; pushSender?: PushSendFn },
): Promise<BuiltApp> {
  const pool = opts?.pool ?? (cfg.databaseUrl ? createPool(cfg.databaseUrl) : undefined);
  if (!pool) {
    throw new Error("DATABASE_URL is required (see .env.example)");
  }
  await runMigrations(pool);
  const db = createDb(pool);
  const store = new RelayStore(db);

  const app = Fastify({ logger: true });
  const push = new PushService(db, cfg, (msg) => app.log.warn(msg), opts?.pushSender);
  const hub = new Hub(db, cfg, (msg) => app.log.warn(msg), {
    onApprovalRequested: (approval) => push.notifyApprovalRequested(approval),
    onBudgetCapReached: (cap) =>
      push.notifyOwner(
        "Relay: budget cap reached",
        `${cap.agent_id} hit its daily cap (${cap.tasks_completed_today} tasks, ${cap.usage_units_today} usage units today) and is paused until ${cap.resets_at}.`,
      ),
  });
  app.addHook("onClose", async () => {
    await pool.end();
  });

  await app.register(formbody);
  // Hermes and other REST clients may POST with a JSON content type and no
  // body (claim, check-in). Fastify's default parser 400s on that; treat an
  // empty body as {} instead.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    const text = (body as string).trim();
    if (text === "") {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(text));
    } catch (err) {
      done(err as Error, undefined);
    }
  });
  registerOAuth(app, cfg, store);
  registerApi(app, cfg, hub);
  registerOwner(app, cfg, hub, push);

  app.get("/healthz", async () => ({ ok: true, service: "relay", slice: 5 }));
  app.get("/", async () => ({ service: "relay", mcp: "/mcp", status: "/spike/status", owner: "/owner/" }));

  // --- MCP endpoint (Streamable HTTP, stateless, bearer-protected) ---
  app.all("/mcp", async (req, reply) => {
    const header = req.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    const auth = token ? await verifyAccessToken(store, token) : null;
    if (!auth) {
      const metadataUrl = `${cfg.publicUrl}/.well-known/oauth-protected-resource`;
      reply.raw.writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl}"${token ? ', error="invalid_token"' : ""}`,
      });
      reply.raw.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    (req.raw as unknown as { auth: unknown }).auth = auth;
    reply.hijack();
    const server = buildMcpServer(hub);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });

  // --- Owner status page (HTTP Basic over TLS/tailnet) ---
  app.get("/spike/status", async (req, reply) => {
    const header = req.headers.authorization;
    let ok = false;
    if (header?.startsWith("Basic ")) {
      const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
      ok = decoded.slice(decoded.indexOf(":") + 1) === cfg.ownerPassword;
    }
    if (!ok) {
      return reply
        .status(401)
        .header("WWW-Authenticate", 'Basic realm="Relay status"')
        .send("owner password required");
    }
    const data = await store.statusData();
    const approvals = await hub.listApprovals();
    const approvalRows = approvals.pending
      .map(
        (a) =>
          `<tr><td>${esc(a.id)}</td><td>${esc(a.agent_label)}</td><td>${esc(a.kind)}</td><td>${esc(a.prompt)}</td><td>${esc(a.created_at)}</td></tr>`,
      )
      .join("");
    const kbProposals = await hub.listPendingKbProposals();
    const kbProposalRows = kbProposals
      .map(
        (p) =>
          `<tr><td>${esc(p.id)}</td><td>${esc(p.path)}</td><td>${esc(p.kind)}</td><td>${esc(p.agent_id)}</td>` +
          `<td>${p.requires_owner_approval ? "yes" : "no"}</td><td>${esc(p.created_at)}</td></tr>`,
      )
      .join("");
    const agentRows = data.latestCheckins
      .map(
        (c) =>
          `<tr><td>${esc(c.agentLabel)}</td><td>${esc(c.agentId)}</td><td>${esc(c.status)}</td><td>${esc(c.at)}</td></tr>`,
      )
      .join("");
    const auditEvents = await hub.listAuditEvents(50);
    const auditRows = auditEvents
      .map(
        (e) =>
          `<tr><td>${esc(e.at)}</td><td>${esc(e.actor_agent_id)}</td><td>${esc(e.action)}</td><td>${esc(e.target)}</td><td>${esc(e.detail ? JSON.stringify(e.detail) : "")}</td></tr>`,
      )
      .join("");
    const rules = await hub.listApprovalRules();
    const caps = await hub.listAgentCaps();
    const boss = await hub.bossStatus({ agentId: "owner", agentLabel: "Owner" });
    const roster = await hub.agentRoster();
    const rosterRows = roster
      .map(
        (r) =>
          `<tr><td>${esc(r.agent_id)}</td><td>${esc(r.last_check_in_at ?? "—")}</td><td>${esc(r.wake_mode)}</td>` +
          `<td>${r.expected_cadence_minutes ?? "—"}</td><td>${r.stale ? "STALE" : "ok"}</td></tr>`,
      )
      .join("");
    const taskRows = data.tasks
      .map(
        (t) =>
          `<tr><td>${esc(t.id)}</td><td>${esc(t.title)}${t.replayOf ? ` (replay of ${esc(t.replayOf)})` : ""}${t.replayedAs ? ` (replayed as ${esc(t.replayedAs)})` : ""}</td><td>${esc(t.status)}</td>` +
          `<td>${esc(t.assigneeAgentId ?? "—")}</td><td>${esc(t.leaseOwnerAgentId ?? "—")}</td>` +
          `<td>${esc(t.leaseExpiresAt?.toISOString() ?? "—")}</td><td>${esc(t.createdByAgentId)}</td></tr>`,
      )
      .join("");
    const resultRows = data.results
      .map(
        (r) =>
          `<tr><td>${esc(r.agentLabel)}</td><td>${esc(r.taskId)}${r.taskTitle ? ` (${esc(r.taskTitle)})` : ""}</td><td>${esc(r.summary)}</td><td>${esc(r.at)}</td></tr>`,
      )
      .join("");
    const clientRows = data.clients
      .map((c) => `<tr><td>${esc(c.client_name ?? "")}</td><td>${esc(c.client_id)}</td></tr>`)
      .join("");
    const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Relay — status</title>
<style>body{font-family:system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem}table{border-collapse:collapse;width:100%;margin-bottom:2rem}td,th{border:1px solid #ccc;padding:.4rem .6rem;text-align:left}</style>
</head><body>
<h1>Relay — status (Phase 5)</h1>
<h2>Audit timeline (Phase 5)</h2>
<table><tr><th>At (UTC)</th><th>Actor</th><th>Action</th><th>Target</th><th>Detail</th></tr>${auditRows || '<tr><td colspan="5">none yet</td></tr>'}</table>
<h2>Approval rules &amp; budget caps (Phase 5)</h2>
<p>Approval rules: ${rules.length ? esc(rules.map((r) => `#${r.id} ${r.agent_id}/${r.category}${r.enabled ? "" : " (disabled)"}`).join(", ")) : "none"}<br>
Budget caps: ${caps.length ? esc(caps.map((c) => `${c.agent_id}: tasks ${c.daily_task_cap ?? "∞"}/day, usage ${c.daily_usage_cap ?? "∞"}/day${c.capped ? " — CAPPED" : ""}`).join(", ")) : "none"}<br>
Set them on the <a href="/owner/">owner page</a>.</p>
<h2>Boss lease</h2>
<p>Holder: <strong>${boss.holder_agent_id ? esc(boss.holder_agent_id) : "none (free or expired)"}</strong>${boss.lease_expires_at ? ` — lease expires ${esc(boss.lease_expires_at)}` : ""}</p>
<p>Goal brief: ${boss.goal_brief ? esc(boss.goal_brief) : "<em>none stored</em>"}</p>
<h2>Agent roster (wake registry)</h2>
<table><tr><th>Agent ID</th><th>Last check-in (UTC)</th><th>Wake mode</th><th>Expected cadence (min)</th><th>Freshness</th></tr>${rosterRows || '<tr><td colspan="5">none yet</td></tr>'}</table>
<h2>Pending approvals (${approvals.pending.length})</h2>
<table><tr><th>ID</th><th>Agent</th><th>Kind</th><th>Prompt</th><th>Asked (UTC)</th></tr>${approvalRows || '<tr><td colspan="5">none pending</td></tr>'}</table>
<p>Decide on the <a href="/owner/">owner approvals page</a>.</p>
<h2>Pending KB proposals (${kbProposals.length})</h2>
<table><tr><th>ID</th><th>Path</th><th>Kind</th><th>Proposer</th><th>Needs owner approval</th><th>Proposed (UTC)</th></tr>${kbProposalRows || '<tr><td colspan="6">none pending</td></tr>'}</table>
<h2>Agents that have checked in</h2>
<table><tr><th>Label</th><th>Agent ID</th><th>Last status</th><th>Last check-in (UTC)</th></tr>${agentRows || '<tr><td colspan="4">none yet</td></tr>'}</table>
<h2>Tasks</h2>
<table><tr><th>ID</th><th>Title</th><th>Status</th><th>Assignee</th><th>Lease holder</th><th>Lease expires (UTC)</th><th>Created by</th></tr>${taskRows || '<tr><td colspan="7">none yet</td></tr>'}</table>
<h2>Results posted</h2>
<table><tr><th>Agent</th><th>Task</th><th>Summary</th><th>At (UTC)</th></tr>${resultRows || '<tr><td colspan="4">none yet</td></tr>'}</table>
<h2>Registered OAuth clients</h2>
<table><tr><th>Client name</th><th>Client ID</th></tr>${clientRows || '<tr><td colspan="2">none yet</td></tr>'}</table>
</body></html>`;
    return reply.type("text/html").send(html);
  });

  return { app, store, hub, push, pool };
}
