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

import { SHARED_CSS, TIME_AND_REFRESH_SCRIPT, agentDot, esc, timeTag } from "./ui.js";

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
    const rosterRows = roster
      .map((r) => {
        const dot = agentDot(r.last_check_in_at, r.stale);
        return (
          `<div class="agent-card"><span class="dot ${dot.cls}"></span><strong>${esc(r.label)}</strong> ` +
          `<span class="meta">(${esc(r.agent_id)})</span><br>${esc(dot.word)} · wake: ${esc(r.wake_mode)} · ` +
          `expected every ${r.expected_cadence_minutes ?? "—"} min<br>Last check-in: ${r.last_check_in_at ? timeTag(r.last_check_in_at) : "never"}</div>`
        );
      })
      .join("");
    // W-2.5: summary strip counts.
    const agentsOnline = roster.filter((r) => agentDot(r.last_check_in_at, r.stale).cls === "green").length;
    const tasksRunning = data.tasks.filter((t) => t.status === "claimed").length;
    const waitingOnOwner = approvals.pending.length + kbProposals.length;
    const bossLabel = boss.holder_agent_id
      ? (roster.find((r) => r.agent_id === boss.holder_agent_id)?.label ?? boss.holder_agent_id)
      : null;
    const summaryStrip =
      `<div class="summary-strip">` +
      `<div class="stat"><span class="num">${agentsOnline} / ${roster.length}</span>agents online</div>` +
      `<div class="stat"><span class="num">${tasksRunning}</span>tasks running</div>` +
      `<div class="stat"><span class="num">${waitingOnOwner}</span>waiting on you</div>` +
      `<div class="stat"><span class="num">${bossLabel ? esc(bossLabel) : "—"}</span>boss lease holder</div>` +
      `</div>`;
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
    const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Relay — status</title>
<style>body{font-family:system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem}table{border-collapse:collapse;width:100%;margin-bottom:2rem}td,th{border:1px solid #ccc;padding:.4rem .6rem;text-align:left}.meta{color:#64748b;font-size:.85rem}
${SHARED_CSS}
</style>
</head><body>
<h1>Relay — status (Phase 5)</h1>
${summaryStrip}
${filterChips}
<h2>Audit timeline (Phase 5)</h2>
<table><tr><th>When</th><th>Actor</th><th>Action</th><th>Target</th><th>Detail</th></tr>${auditRows || '<tr><td colspan="5">none yet</td></tr>'}</table>
<h2>Approval rules &amp; budget caps (Phase 5)</h2>
<p>Approval rules: ${rules.length ? esc(rules.map((r) => `#${r.id} ${r.agent_id}/${r.category}${r.enabled ? "" : " (disabled)"}`).join(", ")) : "none"}<br>
Budget caps: ${caps.length ? esc(caps.map((c) => `${c.agent_id}: tasks ${c.daily_task_cap ?? "∞"}/day, usage ${c.daily_usage_cap ?? "∞"}/day${c.capped ? " — CAPPED" : ""}`).join(", ")) : "none"}<br>
Set them on the <a href="/owner/">owner page</a>.</p>
<h2>Boss lease</h2>
<p>Holder: <strong>${bossLabel ? esc(bossLabel) : "none (free or expired)"}</strong>${boss.lease_expires_at ? ` — lease expires ${timeTag(boss.lease_expires_at)}` : ""}</p>
<p>Goal brief: ${boss.goal_brief ? esc(boss.goal_brief) : "<em>none stored</em>"}</p>
<h2>Agent roster (wake registry)</h2>
<div>${rosterRows || "none yet"}</div>
<h2>Pending approvals (${approvals.pending.length})</h2>
<table><tr><th>ID</th><th>Agent</th><th>Kind</th><th>Prompt</th><th>Asked</th></tr>${approvalRows || '<tr><td colspan="5">none pending</td></tr>'}</table>
<p>Decide on the <a href="/owner/">owner approvals page</a>.</p>
<h2>Pending KB proposals (${kbProposals.length})</h2>
<table><tr><th>ID</th><th>Path</th><th>Kind</th><th>Proposer</th><th>Needs owner approval</th><th>Proposed</th></tr>${kbProposalRows || '<tr><td colspan="6">none pending</td></tr>'}</table>
<h2>Agents that have checked in</h2>
<table><tr><th>Label</th><th>Agent ID</th><th>Last status</th><th>Last check-in</th></tr>${agentRows || '<tr><td colspan="4">none yet</td></tr>'}</table>
<h2>Tasks by goal</h2>
${goalView || "<p>none yet</p>"}
<h2>Results posted</h2>
<table><tr><th>Agent</th><th>Task</th><th>Summary</th><th>At</th></tr>${resultRows || '<tr><td colspan="4">none yet</td></tr>'}</table>
<h2>Registered OAuth clients</h2>
<table><tr><th>Client name</th><th>Client ID</th></tr>${clientRows || '<tr><td colspan="2">none yet</td></tr>'}</table>
<script>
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
${TIME_AND_REFRESH_SCRIPT}
</body></html>`;
    return reply.type("text/html").send(html);
  });

  return { app, store, hub, push, pool };
}
