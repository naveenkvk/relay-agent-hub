import type { FastifyInstance } from "fastify";
import type { RelayConfig } from "./config.js";
import { Hub, HubError, PROTOCOL_VERSION, type RegistryAgentView } from "./hub.js";
import { AGENT_PRESETS, AGENT_ROLES, ALL_TOOLS, presetFor, type AgentPreset } from "./agent-presets.js";
import { setupMessageFor, setupMessageForRegistry } from "./setup-messages.js";
import { SHARED_CSS, TIME_AND_REFRESH_SCRIPT, esc, timeTag } from "./ui.js";

/**
 * Agent onboarding page (Phase 9, W-6.2/W-6.4/W-6.6/W-6.7).
 *
 * Lives on the owner port behind the same guard as /owner/ (W-3.1) —
 * registerOwnerPages mounts it; there is no public surface here.
 *
 * Flow: pick a tile → form pre-filled from the preset, every field
 * editable → save creates a `pending` registry entry → connect-steps
 * page (connector URL or bearer token shown once, per-app steps, the
 * generated setup message) → the page auto-refreshes while any agent
 * is pending and turns green at its first check-in. Edit / rotate /
 * retire / reactivate live on the same page.
 */

const PAGE_CSS = `
body{font-family:system-ui,sans-serif;max-width:52rem;margin:1rem auto;padding:0 1rem;color:#0f172a}
h1{font-size:1.4rem} h3{margin:.2rem 0}
.card{border:1px solid #cbd5e1;border-radius:.6rem;padding:1rem;margin:0 0 1rem}
.meta{color:#64748b;font-size:.85rem}
.tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(13rem,1fr));gap:.7rem;margin:0 0 1.2rem}
.tile{display:block;border:1px solid #cbd5e1;border-radius:.6rem;padding:.9rem;text-decoration:none;color:inherit}
.tile:hover{border-color:#64748b}
.tile strong{font-size:1.05rem}
input[type=text],select,textarea{width:100%;padding:.5rem;margin:.3rem 0;box-sizing:border-box}
label{display:block;margin:.6rem 0 .2rem}
.opt{display:inline-block;padding:.2rem .7rem .2rem 0}
button{padding:.6rem 1.1rem;border-radius:.5rem;border:1px solid #94a3b8;background:#f8fafc;font-size:1rem}
button.approve{background:#16a34a;color:#fff;border-color:#16a34a}
button.deny{background:#dc2626;color:#fff;border-color:#dc2626}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #cbd5e1;padding:.35rem .5rem;text-align:left;font-size:.9rem;vertical-align:top}
.status-pending{background:#fef9c3}.status-active{background:#dcfce7}.status-retired{background:#fee2e2}
pre{white-space:pre-wrap;word-break:break-word;background:#f1f5f9;border-radius:.4rem;padding:.6rem;font-size:.85rem}
`;

const COPY_SCRIPT = `<script>
function copyText(id, btn) {
  const el = document.getElementById(id);
  if (!el) return;
  const done = () => { if (btn) { const t = btn.textContent; btn.textContent = "Copied"; setTimeout(() => { btn.textContent = t; }, 1500); } };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(el.value).then(done).catch(() => { el.select(); document.execCommand("copy"); done(); });
  } else { el.select(); document.execCommand("copy"); done(); }
}
</script>`;

function page(title: string, body: string, refreshSeconds?: number): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${refreshSeconds ? `<meta http-equiv="refresh" content="${refreshSeconds}">` : ""}
<title>Relay — ${esc(title)}</title>
<style>${PAGE_CSS}${SHARED_CSS}</style></head><body>
<p><a href="/owner/">Approvals &amp; agent control</a> · <a href="/owner/agents">Agents</a> · <a href="/spike/status">Status page</a></p>
${body}
${COPY_SCRIPT}
${TIME_AND_REFRESH_SCRIPT}
</body></html>`;
}

function statusBadge(a: RegistryAgentView): string {
  if (a.registry_status === "active") {
    return `<span class="badge">● active${a.first_checkin_at ? ` — first check-in ${timeTag(a.first_checkin_at)}` : ""}</span>`;
  }
  if (a.registry_status === "pending") {
    return `<span class="badge risk">● pending — waiting for first check-in</span>`;
  }
  return `<span class="badge risk">● retired${a.retired_at ? ` ${timeTag(a.retired_at)}` : ""}</span>`;
}

function toolCheckboxes(selected: string[] | null, name = "tool_permissions"): string {
  const set = new Set(selected ?? ALL_TOOLS);
  return ALL_TOOLS.map(
    (t) =>
      `<label class="opt"><input type="checkbox" name="${name}" value="${t}"${set.has(t) ? " checked" : ""}${t === "check_in" ? " checked disabled" : ""}> ${t}</label>`,
  ).join("");
}

function agentFieldsForm(args: {
  action: string;
  submitLabel: string;
  preset?: AgentPreset;
  agent?: RegistryAgentView;
  error?: string;
}): string {
  const p = args.preset;
  const a = args.agent;
  const v = {
    agentId: a?.agent_id ?? p?.defaultAgentId ?? "",
    label: a?.label ?? p?.defaultLabel ?? "",
    role: a?.role ?? p?.role ?? "observer",
    trustTier: a?.trust_tier ?? p?.trustTier ?? 3,
    compartments: a?.compartments ?? p?.compartments ?? ["personal"],
    tools: a ? a.tool_permissions : (p?.toolPermissions ?? null),
    transport: a?.transport ?? p?.transport ?? "mcp",
    authMethod: a?.auth_method ?? p?.authMethod ?? "oauth",
    wakeMode: a?.wake_mode ?? p?.wakeMode ?? "none",
    cadence: a?.expected_cadence_minutes ?? p?.expectedCadenceMinutes ?? null,
  };
  const select = (name: string, options: string[], current: string) =>
    `<select name="${name}">${options
      .map((o) => `<option value="${esc(o)}"${o === current ? " selected" : ""}>${esc(o)}</option>`)
      .join("")}</select>`;
  return `${args.error ? `<section class="card"><p><strong>Could not save:</strong> ${esc(args.error)}</p></section>` : ""}
<form method="post" action="${esc(args.action)}">
${p ? `<input type="hidden" name="preset" value="${esc(p.type)}">` : ""}
${
  a
    ? `<p class="meta">Agent id <code>${esc(a.agent_id)}</code> (fixed — tasks and grants are bound to it)</p>`
    : `<label>Agent id (identity tasks are addressed to; lowercase, hyphens ok)<br>
<input type="text" name="agent_id" required value="${esc(v.agentId)}"></label>`
}
<label>Label<br><input type="text" name="label" required value="${esc(v.label)}"></label>
<label>Role<br>${select("role", [...AGENT_ROLES], v.role)}</label>
<label>Trust tier (1 = most trusted, 3 = least)<br>${select("trust_tier", ["1", "2", "3"], String(v.trustTier))}</label>
<label>Compartments</label>
<label class="opt"><input type="checkbox" name="compartments" value="personal"${v.compartments.includes("personal") ? " checked" : ""}> personal</label>
<label class="opt"><input type="checkbox" name="compartments" value="work"${v.compartments.includes("work") ? " checked" : ""}> work</label>
<label>Transport<br>${select("transport", ["mcp", "rest"], v.transport)}</label>
<label>Auth method<br>${select("auth_method", ["oauth", "bearer"], v.authMethod)}</label>
<label>Wake mode<br>${select("wake_mode", ["scheduled", "background", "local", "none"], v.wakeMode)}</label>
<label>Expected check-in cadence, minutes (blank = no expectation)<br>
<input type="text" name="expected_cadence_minutes" inputmode="numeric" value="${v.cadence ?? ""}"></label>
<label>Tool permissions (check_in is always allowed)</label>
<div>${toolCheckboxes(v.tools)}</div>
<label class="opt"><input type="checkbox" name="unrestricted_tools" value="1"${v.tools === null ? " checked" : ""}> Unrestricted (every tool — pre-registry behavior)</label>
<p><button type="submit" class="approve">${esc(args.submitLabel)}</button></p>
</form>`;
}

function renderAgentsPage(agents: RegistryAgentView[], msg: string | null): string {
  const tiles = AGENT_PRESETS.map(
    (p) =>
      `<a class="tile" href="/owner/agents/new?preset=${esc(p.type)}"><strong>${esc(p.tileLabel)}</strong><br>` +
      `<span class="meta">${esc(p.blurb)}</span><br>` +
      `<span class="meta">${esc(p.transport)} · ${esc(p.authMethod)} · tier ${p.trustTier} · ${esc(p.role)}</span></a>`,
  ).join("");
  const rows = agents
    .map((a) => {
      const setup =
        a.setup_protocol_version == null
          ? "setup not reported"
          : a.setup_protocol_version === PROTOCOL_VERSION
            ? `setup ${esc(a.setup_protocol_version)}`
            : `setup ${esc(a.setup_protocol_version)} (stale — current is ${PROTOCOL_VERSION})`;
      const declined = a.setup_permissions?.declined?.length
        ? `<br><span class="meta">declined: ${esc(a.setup_permissions.declined.join(", "))}</span>`
        : "";
      const actions =
        a.registry_status === "retired"
          ? `<form method="post" action="/owner/agents/${esc(a.agent_id)}/reactivate"><button type="submit">Reactivate</button></form>`
          : `<a href="/owner/agents/${esc(a.agent_id)}/connect"><button type="button">Connect steps</button></a>
<form method="post" action="/owner/agents/${esc(a.agent_id)}/rotate" style="display:inline"><button type="submit">Rotate bearer token</button></form>
<form method="post" action="/owner/agents/${esc(a.agent_id)}/retire" style="display:inline" onsubmit="return confirm('Retire ${esc(a.label)}? Grants are revoked and its open work returns to the pool.')"><button type="submit" class="deny">Retire</button></form>`;
      return `<tr class="status-${esc(a.registry_status)}">
<td><strong>${esc(a.label)}</strong><br><span class="meta">${esc(a.agent_id)}${a.agent_type ? ` · ${esc(a.agent_type)}` : ""}</span></td>
<td>${statusBadge(a)}<br><span class="meta">${setup}${a.last_check_in_at ? ` · last check-in ${timeTag(a.last_check_in_at)}` : ""}</span>${declined}</td>
<td><span class="meta">role ${esc(a.role ?? "—")} · tier ${a.trust_tier} · ${esc(a.compartments.join(", "))}<br>
${esc(a.transport ?? "—")} · ${esc(a.auth_method ?? "—")}${a.has_bearer_token ? " · token set" : ""}<br>
tools: ${a.tool_permissions ? esc(a.tool_permissions.join(", ")) : "unrestricted"}</span></td>
<td>${actions}
<details><summary>Edit</summary>${agentFieldsForm({ action: `/owner/agents/${a.agent_id}/edit`, submitLabel: "Save changes", agent: a })}</details></td>
</tr>`;
    })
    .join("");
  const anyPending = agents.some((a) => a.registry_status === "pending");
  return page(
    "agents",
    `<h1>Relay — agents</h1>
${msg ? `<section class="card"><p>${esc(msg)}</p></section>` : ""}
<p class="meta">Adding an agent is an owner task now (W-6): pick a tile, adjust anything, save, then follow the connect steps. New agents start <strong>pending</strong> and turn active at their first check-in${anyPending ? " — this page refreshes while one is pending" : ""}. Untested platforms start read-only at tier 3; widen them here after they prove out.</p>
<h2>Add an agent</h2>
<div class="tiles">${tiles}</div>
<h2>Registry (${agents.length})</h2>
<table><tr><th>Agent</th><th>Status</th><th>Registry</th><th>Actions</th></tr>${rows || '<tr><td colspan="4">no agents yet</td></tr>'}</table>`,
    anyPending ? 10 : undefined,
  );
}

function setupMessageForAgent(a: RegistryAgentView): string {
  // Incumbents keep their tailored texts; everyone else gets the
  // canonical registry-generated message (W-6.4).
  if (["muse", "chatgpt", "claude", "hermes"].includes(a.agent_id)) return setupMessageFor(a.agent_id);
  return setupMessageForRegistry(a);
}

function renderConnectPage(
  cfg: RelayConfig,
  a: RegistryAgentView,
  bearerToken: string | null,
): string {
  const preset = a.agent_type ? presetFor(a.agent_type) : undefined;
  const steps = (preset?.connectSteps ?? presetFor("custom")!.connectSteps)
    .map((s) => `<li>${esc(s)}</li>`)
    .join("");
  const connectorUrl = `${cfg.publicUrl}/mcp`;
  const tokenBlock = bearerToken
    ? `<section class="card"><h3>Bearer token — shown once</h3>
<p class="meta">Copy it now. Relay stores only its hash; if you lose it, rotate to get a new one. Never paste it into a task, result or KB document.</p>
<textarea id="agent-token" rows="2" readonly style="width:100%">${esc(bearerToken)}</textarea>
<p><button type="button" onclick="copyText('agent-token', this)">Copy token</button></p></section>`
    : a.auth_method === "bearer"
      ? `<section class="card"><p class="meta">Bearer token: ${a.has_bearer_token ? "set (shown once at creation; rotate from the agents page if lost)" : "not set — rotate from the agents page to issue one"}.</p></section>`
      : "";
  const urlBlock =
    a.auth_method === "oauth"
      ? `<section class="card"><h3>Relay connector URL</h3>
<textarea id="connector-url" rows="1" readonly style="width:100%">${esc(connectorUrl)}</textarea>
<p><button type="button" onclick="copyText('connector-url', this)">Copy connector URL</button></p></section>`
      : "";
  const waiting =
    a.registry_status === "pending"
      ? `<section class="card status-pending"><p><strong>Waiting for ${esc(a.label)}'s first check-in…</strong> This page refreshes every 10 seconds and turns green when Relay sees it.</p></section>`
      : a.registry_status === "active"
        ? `<section class="card status-active"><p><strong>${esc(a.label)} is active</strong>${a.first_checkin_at ? ` — first check-in ${timeTag(a.first_checkin_at)}` : ""}${a.setup_protocol_version ? `, setup ${esc(a.setup_protocol_version)} adopted` : ", setup version not reported yet"}${a.setup_permissions?.accepted?.length ? `, permissions accepted: ${esc(a.setup_permissions.accepted.join(", "))}` : ""}${a.setup_permissions?.declined?.length ? `; declined: ${esc(a.setup_permissions.declined.join(", "))}` : ""}.</p></section>`
        : `<section class="card status-retired"><p><strong>${esc(a.label)} is retired.</strong> Reactivate it from the agents page before connecting.</p></section>`;
  return page(
    `connect ${a.label}`,
    `<h1>Connect ${esc(a.label)} <span class="meta">(${esc(a.agent_id)})</span></h1>
${waiting}
${tokenBlock}
${urlBlock}
<section class="card"><h3>Steps</h3><ol>${steps}</ol></section>
<section class="card"><h3>Setup message (protocol ${PROTOCOL_VERSION})</h3>
<textarea id="setup-msg" rows="16" readonly style="width:100%">${esc(setupMessageForAgent(a))}</textarea>
<p><button type="button" onclick="copyText('setup-msg', this)">Copy setup message</button></p></section>`,
    a.registry_status === "pending" ? 10 : undefined,
  );
}

type FormBody = Record<string, string | string[] | undefined>;

function listField(v: string | string[] | undefined): string[] {
  if (Array.isArray(v)) return v;
  return v ? [v] : [];
}

function parseFields(b: FormBody) {
  const cadenceRaw = typeof b.expected_cadence_minutes === "string" ? b.expected_cadence_minutes.trim() : "";
  return {
    label: typeof b.label === "string" ? b.label : undefined,
    role: typeof b.role === "string" ? b.role : undefined,
    trustTier: typeof b.trust_tier === "string" ? Number(b.trust_tier) : undefined,
    compartments: listField(b.compartments),
    toolPermissions: b.unrestricted_tools === "1" ? null : listField(b.tool_permissions),
    transport: typeof b.transport === "string" ? b.transport : undefined,
    authMethod: typeof b.auth_method === "string" ? b.auth_method : undefined,
    wakeMode: typeof b.wake_mode === "string" ? b.wake_mode : undefined,
    expectedCadenceMinutes: cadenceRaw === "" ? null : Number(cadenceRaw),
  };
}

/** Mount the onboarding routes. Called inside the owner-port guard. */
export function registerOwnerAgents(app: FastifyInstance, cfg: RelayConfig, hub: Hub) {
  app.get("/owner/agents", async (req, reply) => {
    const q = req.query as { msg?: string };
    const agents = await hub.listRegistryAgents();
    return reply.type("text/html").send(renderAgentsPage(agents, q.msg ?? null));
  });

  app.get("/owner/agents/new", async (req, reply) => {
    const q = req.query as { preset?: string };
    const preset = presetFor(q.preset ?? "custom") ?? presetFor("custom")!;
    return reply.type("text/html").send(
      page(
        `add ${preset.tileLabel}`,
        `<h1>Add agent — ${esc(preset.tileLabel)}</h1>
<p class="meta">${esc(preset.blurb)} Everything below is pre-filled from the preset and editable. Saving creates a pending registry entry; nothing connects until the agent checks in.</p>
<section class="card">${agentFieldsForm({ action: "/owner/agents", submitLabel: "Save agent", preset })}</section>`,
      ),
    );
  });

  app.post("/owner/agents", async (req, reply) => {
    const b = (req.body ?? {}) as FormBody;
    const preset = presetFor(typeof b.preset === "string" ? b.preset : "custom") ?? presetFor("custom")!;
    try {
      const { agent, bearerToken } = await hub.createRegistryAgent({
        presetType: preset.type,
        agentId: typeof b.agent_id === "string" ? b.agent_id : "",
        ...parseFields(b),
      });
      // Rendered directly (no redirect): the bearer token, when issued,
      // exists only in this response — never in a URL or a log line.
      return reply.type("text/html").send(renderConnectPage(cfg, agent, bearerToken));
    } catch (err) {
      const message = err instanceof HubError ? err.message : String(err);
      return reply
        .status(400)
        .type("text/html")
        .send(
          page(
            `add ${preset.tileLabel}`,
            `<h1>Add agent — ${esc(preset.tileLabel)}</h1>
<section class="card">${agentFieldsForm({ action: "/owner/agents", submitLabel: "Save agent", preset, error: message })}</section>`,
          ),
        );
    }
  });

  app.get("/owner/agents/:id/connect", async (req, reply) => {
    const { id } = req.params as { id: string };
    const agent = await hub.getRegistryAgent(id);
    if (!agent) return reply.status(404).send("unknown agent");
    return reply.type("text/html").send(renderConnectPage(cfg, agent, null));
  });

  app.post("/owner/agents/:id/edit", async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as FormBody;
    let msg = `Saved ${id}.`;
    try {
      await hub.updateRegistryAgent(id, parseFields(b));
    } catch (err) {
      msg = `Could not save ${id}: ${err instanceof Error ? err.message : String(err)}`;
    }
    return reply.status(303).header("Location", `/owner/agents?msg=${encodeURIComponent(msg)}`).send();
  });

  app.post("/owner/agents/:id/retire", async (req, reply) => {
    const { id } = req.params as { id: string };
    let msg = `Retired ${id}: grants revoked, open work returned to the pool.`;
    try {
      await hub.retireRegistryAgent(id);
    } catch (err) {
      msg = `Could not retire ${id}: ${err instanceof Error ? err.message : String(err)}`;
    }
    return reply.status(303).header("Location", `/owner/agents?msg=${encodeURIComponent(msg)}`).send();
  });

  app.post("/owner/agents/:id/reactivate", async (req, reply) => {
    const { id } = req.params as { id: string };
    let msg = `Reactivated ${id}.`;
    try {
      await hub.reactivateRegistryAgent(id);
    } catch (err) {
      msg = `Could not reactivate ${id}: ${err instanceof Error ? err.message : String(err)}`;
    }
    return reply.status(303).header("Location", `/owner/agents?msg=${encodeURIComponent(msg)}`).send();
  });

  app.post("/owner/agents/:id/rotate", async (req, reply) => {
    const { id } = req.params as { id: string };
    const agent = await hub.getRegistryAgent(id);
    if (!agent) return reply.status(404).send("unknown agent");
    try {
      const token = await hub.rotateAgentToken(id);
      const updated = (await hub.getRegistryAgent(id))!;
      return reply.type("text/html").send(renderConnectPage(cfg, updated, token));
    } catch (err) {
      const msg = `Could not rotate token for ${id}: ${err instanceof Error ? err.message : String(err)}`;
      return reply.status(303).header("Location", `/owner/agents?msg=${encodeURIComponent(msg)}`).send();
    }
  });
}
