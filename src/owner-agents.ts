import type { FastifyInstance } from "fastify";
import type { RelayConfig } from "./config.js";
import { Hub, HubError, PROTOCOL_VERSION, type AgentWaitingView, type RegistryAgentView } from "./hub.js";
import { tellItNowMessage } from "./tell-it-now.js";
import { AGENT_PRESETS, AGENT_ROLES, ALL_TOOLS, presetFor, type AgentPreset } from "./agent-presets.js";
import { setupMessageFor, setupMessageForRegistry } from "./setup-messages.js";
import { COPY_SCRIPT, TIME_AND_REFRESH_SCRIPT, avatar, emptyState, esc, pageShell, timeTag } from "./ui.js";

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

function page(title: string, body: string, refreshSeconds?: number): string {
  return pageShell({
    title,
    active: "agents",
    protocolVersion: PROTOCOL_VERSION,
    headExtra: refreshSeconds ? `<meta http-equiv="refresh" content="${refreshSeconds}">` : "",
    body,
    scripts: COPY_SCRIPT + TIME_AND_REFRESH_SCRIPT,
  });
}

function statusBadge(a: RegistryAgentView): string {
  if (a.registry_status === "active") {
    return `<span class="badge ok"><span class="dot green"></span>active</span>${a.first_checkin_at ? ` <span class="meta">first check-in ${timeTag(a.first_checkin_at)}</span>` : ""}`;
  }
  if (a.registry_status === "pending") {
    return `<span class="badge risk"><span class="dot amber"></span>pending — waiting for first check-in</span>`;
  }
  return `<span class="badge bad"><span class="dot red"></span>retired</span>${a.retired_at ? ` <span class="meta">${timeTag(a.retired_at)}</span>` : ""}`;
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
  return `${args.error ? `<div class="banner danger"><span><strong>Could not save:</strong> ${esc(args.error)}</span></div>` : ""}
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
<div class="btn-row"><button type="submit" class="primary">${esc(args.submitLabel)}</button></div>
</form>`;
}


/**
 * Outbound trigger section (Phase 11, W-10.1/W-10.2): add/edit/test-fire/
 * disable the owner-configured wake trigger for one agent. The secret
 * field is write-only — rendered empty with a "set" hint, never with
 * its value — and a blank submit keeps the stored secret.
 */
function triggerSection(a: RegistryAgentView): string {
  const typeOptions = [
    ["none", "None — polling / Tell-it-now only"],
    ["webhook", "Webhook — signed POST to my URL"],
    ["claude_code_routine", "Claude Code routine — API trigger"],
  ]
    .map(([v, label]) => `<option value="${v}"${a.trigger_type === v ? " selected" : ""}>${label}</option>`)
    .join("");
  const last = a.trigger_last_fired_at
    ? `<span class="meta">last wake ${timeTag(a.trigger_last_fired_at)} — ${esc(a.trigger_last_result ?? "")}</span>`
    : `<span class="meta">never fired</span>`;
  const state =
    a.trigger_type === "none"
      ? `<span class="badge">no trigger</span>`
      : `<span class="badge${a.trigger_enabled ? " ok" : " risk"}">${esc(a.trigger_type)} ${a.trigger_enabled ? "on" : "off"}</span>`;
  return `<details><summary>Wake trigger (W-10)</summary>
<p>${state} ${last}</p>
<form method="post" action="/owner/agents/${esc(a.agent_id)}/trigger">
<label>Trigger type<br><select name="trigger_type">${typeOptions}</select></label>
<label>Trigger URL (https; for a routine, the api.anthropic.com fire URL)<br>
<input type="text" name="trigger_url" value="${esc(a.trigger_url ?? "")}" autocomplete="off" spellcheck="false"></label>
<label>Secret ${a.has_trigger_secret ? "(set — leave blank to keep, paste to rotate)" : "(webhook signing secret, or the routine bearer token)"}<br>
<input type="password" name="trigger_secret" value="" autocomplete="new-password" spellcheck="false"></label>
<label>Daily wake cap (blank = no cap; 1 wake / 2 min always applies)<br>
<input type="text" name="trigger_daily_cap" inputmode="numeric" value="${a.trigger_daily_cap ?? ""}"></label>
<label class="opt"><input type="checkbox" name="trigger_enabled" value="1"${a.trigger_enabled ? " checked" : ""}> Enabled</label>
<div class="btn-row"><button type="submit" class="primary small">Save trigger</button></div>
</form>
<form method="post" action="/owner/agents/${esc(a.agent_id)}/trigger/test">
<button type="submit" class="small ghost">Test-fire now</button>
<span class="meta">Starts a real run on the target platform.</span></form>
</details>`;
}

/** Tell-it-now (W-10.4): copy-ready paste message with pending counts. */
function tellItNowSection(a: RegistryAgentView, waiting: AgentWaitingView, index: number): string {
  const id = `agents-tell-${index}`;
  return `<details><summary>Tell it now</summary>
<span class="meta">${waiting.open_tasks} open task(s) · ${waiting.pending_answers} answer(s) waiting</span>
<div class="copy-block"><textarea id="${id}" rows="4" readonly>${esc(tellItNowMessage(a.label, waiting, PROTOCOL_VERSION))}</textarea>
<button type="button" class="small copy-btn" onclick="copyText('${id}', this)">Copy</button></div></details>`;
}

function renderAgentsPage(agents: RegistryAgentView[], msg: string | null, waiting: AgentWaitingView[] = []): string {
  const waitingById = new Map(waiting.map((w) => [w.agent_id, w]));
  const tiles = AGENT_PRESETS.map(
    (p) =>
      `<a class="tile" href="/owner/agents/new?preset=${esc(p.type)}">` +
      `<span class="agent-head" style="display:flex;align-items:center;gap:.65rem">${avatar(p.tileLabel, p.type)}<strong>${esc(p.tileLabel)}</strong></span>` +
      `<span class="meta">${esc(p.blurb)}</span>` +
      `<span class="tile-meta"><span class="badge">${esc(p.transport)}</span><span class="badge">${esc(p.authMethod)}</span><span class="badge">tier ${p.trustTier}</span><span class="badge">${esc(p.role)}</span></span></a>`,
  ).join("");
  const rows = agents
    .map((a, i) => {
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
          ? `<form method="post" action="/owner/agents/${esc(a.agent_id)}/reactivate"><button class="small" type="submit">Reactivate</button></form>`
          : `<div class="btn-row" style="margin:0"><a class="btn small" href="/owner/agents/${esc(a.agent_id)}/connect">Connect steps</a>
<form method="post" action="/owner/agents/${esc(a.agent_id)}/rotate"><button class="small ghost" type="submit">Rotate token</button></form>
<form method="post" action="/owner/agents/${esc(a.agent_id)}/retire" onsubmit="return confirm('Retire ${esc(a.label)}? Grants are revoked and its open work returns to the pool.')"><button type="submit" class="small deny">Retire</button></form></div>`;
      return `<tr class="status-${esc(a.registry_status)}">
<td><span style="display:flex;align-items:center;gap:.6rem">${avatar(a.label, a.agent_id)}<span><strong>${esc(a.label)}</strong><br><span class="meta">${esc(a.agent_id)}${a.agent_type ? ` · ${esc(a.agent_type)}` : ""}</span></span></span></td>
<td>${statusBadge(a)}<br><span class="meta">${setup}${a.last_check_in_at ? ` · last check-in ${timeTag(a.last_check_in_at)}` : ""}</span>${declined}</td>
<td><span class="meta">role ${esc(a.role ?? "—")} · tier ${a.trust_tier} · ${esc(a.compartments.join(", "))}<br>
${esc(a.transport ?? "—")} · ${esc(a.auth_method ?? "—")}${a.has_bearer_token ? " · token set" : ""}<br>
tools: ${a.tool_permissions ? esc(a.tool_permissions.join(", ")) : "unrestricted"}</span></td>
<td>${actions}
<details><summary>Edit</summary>${agentFieldsForm({ action: `/owner/agents/${a.agent_id}/edit`, submitLabel: "Save changes", agent: a })}</details>
${a.registry_status === "retired" ? "" : triggerSection(a) + tellItNowSection(a, waitingById.get(a.agent_id) ?? { agent_id: a.agent_id, label: a.label, open_tasks: 0, pending_answers: 0 }, i)}</td>
</tr>`;
    })
    .join("");
  const anyPending = agents.some((a) => a.registry_status === "pending");
  return page(
    "agents",
    `<div class="page-head"><h1>Agents</h1>
<p class="lede">Pick a tile, adjust anything, save, then follow the connect steps. New agents start <strong>pending</strong> and turn active at their first check-in${anyPending ? " — this page refreshes while one is pending" : ""}. Untested platforms start read-only at tier 3; widen them here after they prove out.</p></div>
${msg ? `<div class="banner">${esc(msg)}</div>` : ""}
<h2>Add an agent</h2>
<div class="tiles">${tiles}</div>
<h2>Registry (${agents.length})</h2>
<div class="table-wrap"><table><thead><tr><th>Agent</th><th>Status</th><th>Registry</th><th>Actions</th></tr></thead><tbody>${rows || '<tr><td colspan="4">no agents yet</td></tr>'}</tbody></table></div>`,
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
<div class="copy-block"><textarea id="agent-token" rows="2" readonly>${esc(bearerToken)}</textarea>
<button type="button" class="small copy-btn" onclick="copyText('agent-token', this)">Copy</button></div></section>`
    : a.auth_method === "bearer"
      ? `<section class="card"><p class="meta">Bearer token: ${a.has_bearer_token ? "set (shown once at creation; rotate from the agents page if lost)" : "not set — rotate from the agents page to issue one"}.</p></section>`
      : "";
  const urlBlock =
    a.auth_method === "oauth"
      ? `<section class="card"><h3>Relay connector URL</h3>
<div class="copy-block"><textarea id="connector-url" rows="1" readonly>${esc(connectorUrl)}</textarea>
<button type="button" class="small copy-btn" onclick="copyText('connector-url', this)">Copy</button></div></section>`
      : "";
  const waiting =
    a.registry_status === "pending"
      ? `<section class="card status-pending"><p><strong>Waiting for ${esc(a.label)}'s first check-in…</strong> This page refreshes every 10 seconds and turns green when Relay sees it.</p></section>`
      : a.registry_status === "active"
        ? `<section class="card status-active"><p><strong>${esc(a.label)} is active</strong>${a.first_checkin_at ? ` — first check-in ${timeTag(a.first_checkin_at)}` : ""}${a.setup_protocol_version ? `, setup ${esc(a.setup_protocol_version)} adopted` : ", setup version not reported yet"}${a.setup_permissions?.accepted?.length ? `, permissions accepted: ${esc(a.setup_permissions.accepted.join(", "))}` : ""}${a.setup_permissions?.declined?.length ? `; declined: ${esc(a.setup_permissions.declined.join(", "))}` : ""}.</p></section>`
        : `<section class="card status-retired"><p><strong>${esc(a.label)} is retired.</strong> Reactivate it from the agents page before connecting.</p></section>`;
  return page(
    `connect ${a.label}`,
    `<div class="page-head"><h1>Connect ${esc(a.label)}</h1><p class="lede"><code>${esc(a.agent_id)}</code> · ${esc(a.role ?? "agent")} · tier ${a.trust_tier}</p></div>
${waiting}
${tokenBlock}
${urlBlock}
<section class="card"><h3>Steps</h3><ol class="steps">${steps}</ol></section>
<section class="card"><h3>Setup message (protocol ${PROTOCOL_VERSION})</h3>
<div class="copy-block"><textarea id="setup-msg" rows="16" readonly>${esc(setupMessageForAgent(a))}</textarea>
<button type="button" class="small copy-btn" onclick="copyText('setup-msg', this)">Copy</button></div></section>`,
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
    const waiting = await hub.agentWaitingCounts();
    return reply.type("text/html").send(renderAgentsPage(agents, q.msg ?? null, waiting));
  });

  app.get("/owner/agents/new", async (req, reply) => {
    const q = req.query as { preset?: string };
    const preset = presetFor(q.preset ?? "custom") ?? presetFor("custom")!;
    return reply.type("text/html").send(
      page(
        `add ${preset.tileLabel}`,
        `<div class="page-head"><h1>Add agent — ${esc(preset.tileLabel)}</h1>
<p class="lede">${esc(preset.blurb)} Everything below is pre-filled from the preset and editable. Saving creates a pending registry entry; nothing connects until the agent checks in.</p></div>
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
            `<div class="page-head"><h1>Add agent — ${esc(preset.tileLabel)}</h1></div>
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


  app.post("/owner/agents/:id/trigger", async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as FormBody;
    const capRaw = typeof b.trigger_daily_cap === "string" ? b.trigger_daily_cap.trim() : "";
    let msg = `Saved wake trigger for ${id}.`;
    try {
      await hub.setAgentTrigger(id, {
        type: typeof b.trigger_type === "string" ? b.trigger_type : "none",
        url: typeof b.trigger_url === "string" ? b.trigger_url : undefined,
        secret: typeof b.trigger_secret === "string" ? b.trigger_secret : undefined,
        enabled: b.trigger_enabled === "1",
        dailyCap: capRaw === "" ? null : Number(capRaw),
      });
    } catch (err) {
      msg = `Could not save trigger for ${id}: ${err instanceof Error ? err.message : String(err)}`;
    }
    return reply.status(303).header("Location", `/owner/agents?msg=${encodeURIComponent(msg)}`).send();
  });

  app.post("/owner/agents/:id/trigger/test", async (req, reply) => {
    const { id } = req.params as { id: string };
    let msg: string;
    try {
      const outcome = await hub.testFireTrigger(id);
      msg = outcome.ok
        ? `Test wake for ${id} delivered (${outcome.result}).`
        : `Test wake for ${id} failed: ${outcome.result}.`;
    } catch (err) {
      msg = `Test wake for ${id} failed: ${err instanceof Error ? err.message : String(err)}`;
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
