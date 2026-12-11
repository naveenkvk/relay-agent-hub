import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";

import { buildApp } from "../src/server.js";
import type { RelayConfig } from "../src/config.js";
import { createDb, runMigrations } from "../src/db/index.js";
import { Hub } from "../src/hub.js";
import { setupMessageForRegistry } from "../src/setup-messages.js";

/**
 * Phase 9 end-to-end proof (W-6 agent onboarding), against the real
 * server over HTTP and a real Postgres: the seeded registry (W-6.1),
 * preset tiles + onboarding form (W-6.2/W-6.3), guided connect steps
 * with the token shown once (W-6.4), the consent screen listing
 * registry agents (W-6.5), pending → active at first check-in (W-6.6),
 * tool-permission enforcement, edit/rotate/retire/reactivate (W-6.7),
 * and the Phase 8 → Phase 9 upgrade simulation (migration 0008 on a
 * 0.9.0-shaped database).
 */

const PORT = 34657;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER_PORT = PORT + 200;
const OWNER_BASE = `http://127.0.0.1:${OWNER_PORT}`;
const REDIRECT = "http://127.0.0.1:9999/callback";
const HERMES_TOKEN = "phase9-hermes-token";

const cfg: RelayConfig = {
  publicUrl: BASE,
  port: PORT,
  ownerPort: OWNER_PORT,
  rateLimitMaxAttempts: 1000,
  rateLimitLockoutThreshold: 1000,
  ownerPassword: "test-owner-password",
  hermesToken: HERMES_TOKEN,
  leaseMs: 30 * 60_000,
  approvalExpiryMs: 24 * 3_600_000,
};

const OWNER_AUTH = { Authorization: `Basic ${Buffer.from("owner:test-owner-password").toString("base64")}` };

let app: FastifyInstance;
let ownerApp: FastifyInstance;
let pool: Pool;
let clientId: string;

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** Consent as a registry agent (W-6.5 pick-by-name path). */
async function mcpClientAsRegistryAgent(agentId: string): Promise<Client> {
  const { verifier, challenge } = pkce();
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "relay",
    state: "xyz",
  });
  const page = await fetch(`${BASE}/authorize?${params}`);
  expect(page.status).toBe(200);
  const form = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: "xyz",
    scope: "relay",
    code_challenge: challenge,
    agent_id: agentId,
    password: "test-owner-password",
  });
  const res = await fetch(`${BASE}/authorize/consent`, { method: "POST", body: form, redirect: "manual" });
  expect(res.status).toBe(302);
  const code = new URL(res.headers.get("location")!).searchParams.get("code");
  const tokenRes = await fetch(`${BASE}/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: REDIRECT,
    }),
  });
  expect(tokenRes.status).toBe(200);
  const { access_token } = (await tokenRes.json()) as { access_token: string };
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${access_token}` } },
  });
  const client = new Client({ name: "phase9-test", version: "0.10.0" });
  await client.connect(transport);
  return client;
}

interface CallOut {
  isError?: boolean;
  structured?: Record<string, any>;
  text: string;
  errorCode?: string;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<CallOut> {
  const res = await client.callTool({ name, arguments: args });
  const first = (res.content as { type: string; text?: string }[])[0];
  const text = first?.text ?? "";
  let errorCode: string | undefined;
  if (res.isError) {
    try {
      errorCode = (JSON.parse(text) as { error?: string }).error;
    } catch {
      // leave undefined
    }
  }
  return { isError: res.isError, structured: res.structuredContent as Record<string, any>, text, errorCode };
}

async function ownerPage(path: string): Promise<string> {
  const res = await fetch(`${OWNER_BASE}${path}`, { headers: OWNER_AUTH });
  expect(res.status).toBe(200);
  return res.text();
}

/** POST an owner form without following the redirect. */
async function ownerPost(path: string, fields: Record<string, string | string[]>): Promise<Response> {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) {
    for (const item of Array.isArray(v) ? v : [v]) body.append(k, item);
  }
  return fetch(`${OWNER_BASE}${path}`, {
    method: "POST",
    headers: { ...OWNER_AUTH, "Content-Type": "application/x-www-form-urlencoded" },
    body,
    redirect: "manual",
  });
}

async function restWithToken(
  token: string,
  path: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

beforeAll(async () => {
  const testUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!testUrl) throw new Error("Set TEST_DATABASE_URL to a Postgres connection string.");
  const { Pool: PgPool } = await import("pg");
  const url = new URL(testUrl);
  const admin = new PgPool({ connectionString: testUrl });
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'relay_test_phase9'");
  if (!exists.rowCount) await admin.query("CREATE DATABASE relay_test_phase9");
  await admin.end();
  url.pathname = "/relay_test_phase9";
  pool = new PgPool({ connectionString: url.toString() });
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  ({ app, ownerApp } = await buildApp(cfg, { pool }));
  await app.listen({ port: PORT, host: "127.0.0.1" });
  await ownerApp.listen({ port: OWNER_PORT, host: "127.0.0.1" });

  const res = await fetch(`${BASE}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "phase9-test-agent",
      redirect_uris: [REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(res.status).toBe(201);
  clientId = (await res.json()).client_id;
}, 60_000);

afterAll(async () => {
  await ownerApp.close();
  await app.close();
});

describe("agent registry (W-6.1) and tiles (W-6.2)", () => {
  it("seeds the original four with their tiers, roles and tool sets", async () => {
    const page = await ownerPage("/owner/agents");
    for (const tile of ["Muse", "Dots (ChatGPT)", "Duet (Claude)", "Grok", "Wajo (Fo)", "Hermes", "OpenClaw", "Custom"]) {
      expect(page).toContain(tile);
    }
    expect(page).toContain("Registry (4)");
    const hub = new Hub(createDb(pool), cfg, () => {});
    const registry = await hub.listRegistryAgents();
    const byId = new Map(registry.map((a) => [a.agent_id, a]));
    expect(byId.get("hermes")).toMatchObject({ role: "curator", trust_tier: 1, registry_status: "active" });
    expect(byId.get("chatgpt")).toMatchObject({ role: "backup_boss", trust_tier: 2 });
    expect(byId.get("claude")).toMatchObject({ role: "async", trust_tier: 2 });
    expect(byId.get("muse")).toMatchObject({ role: "boss", trust_tier: 3 });
    expect(byId.get("claude")!.tool_permissions).not.toContain("boss_claim");
    expect(byId.get("hermes")!.compartments).toEqual(["personal", "work"]);
    // The onboarding form is pre-filled from the preset.
    const form = await ownerPage("/owner/agents/new?preset=wajo");
    expect(form).toContain('value="wajo"');
    expect(form).toContain('value="Fo"');
  });
});

describe("onboarding Wajo/Fo over OAuth (W-6.3–W-6.6)", () => {
  it("creates pending, shows connect steps, consent lists it, first check-in activates, tools enforced", async () => {
    const created = await ownerPost("/owner/agents", {
      preset: "wajo",
      agent_id: "wajo",
      label: "Fo",
      role: "observer",
      trust_tier: "3",
      compartments: ["personal"],
      transport: "mcp",
      auth_method: "oauth",
      wake_mode: "none",
      expected_cadence_minutes: "",
      tool_permissions: ["check_in", "boss_status", "get_task", "list_delegated_tasks", "kb_read", "kb_search"],
    });
    expect(created.status).toBe(200);
    const connect = await created.text();
    expect(connect).toContain("Waiting for Fo's first check-in");
    expect(connect).toContain(`${BASE}/mcp`);
    expect(connect).toContain("your Relay agent id is &quot;wajo&quot;");
    expect(connect).toContain("trust tier 3");

    const hub = new Hub(createDb(pool), cfg, () => {});
    expect((await hub.getRegistryAgent("wajo"))!.registry_status).toBe("pending");

    // Consent screen lists the new agent by name (W-6.5).
    const { challenge } = pkce();
    const params = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "relay",
    });
    const consent = await (await fetch(`${BASE}/authorize?${params}`)).text();
    expect(consent).toContain("Fo (wajo) — awaiting first check-in");

    const fo = await mcpClientAsRegistryAgent("wajo");
    try {
      const ci = await call(fo, "check_in", {
        status: "idle",
        setup: {
          protocol_version: "0.10.0",
          permissions_accepted: ["check_in", "kb_read", "kb_search"],
          permissions_declined: [],
        },
      });
      expect(ci.isError).toBeFalsy();
      expect(ci.structured!.protocol_version).toBe("0.10.0");

      const after = await hub.getRegistryAgent("wajo");
      expect(after!.registry_status).toBe("active");
      expect(after!.first_checkin_at).toBeTruthy();
      expect(after!.setup_protocol_version).toBe("0.10.0");

      // Read-only preset: reads pass, writes are refused by name.
      const search = await call(fo, "kb_search", { query: "anything" });
      expect(search.isError).toBeFalsy();
      const create = await call(fo, "create_task", { title: "Nope", instructions: "read-only agent" });
      expect(create.isError).toBe(true);
      expect(create.errorCode).toBe("tool_not_permitted");
      const claim = await call(fo, "boss_claim", {});
      expect(claim.errorCode).toBe("tool_not_permitted");
    } finally {
      await fo.close();
    }

    // Duplicate onboarding is refused, not a silent takeover.
    const dup = await ownerPost("/owner/agents", {
      preset: "wajo",
      agent_id: "wajo",
      label: "Fo again",
      role: "observer",
      trust_tier: "3",
      compartments: ["personal"],
      transport: "mcp",
      auth_method: "oauth",
      wake_mode: "none",
      tool_permissions: ["check_in"],
    });
    expect(dup.status).toBe(400);
    expect(await dup.text()).toContain("already exists");
  });
});

describe("bearer onboarding for a local agent (W-6.3/W-6.4)", () => {
  it("shows the token once, REST identity + permissions, rotation kills the old token", async () => {
    const created = await ownerPost("/owner/agents", {
      preset: "openclaw",
      agent_id: "openclaw",
      label: "OpenClaw",
      role: "observer",
      trust_tier: "3",
      compartments: ["personal"],
      transport: "rest",
      auth_method: "bearer",
      wake_mode: "local",
      expected_cadence_minutes: "",
      tool_permissions: ["check_in", "boss_status", "get_task", "list_delegated_tasks", "kb_read", "kb_search"],
    });
    expect(created.status).toBe(200);
    const html = await created.text();
    expect(html).toContain("Bearer token — shown once");
    const tokenMatch = html.match(/id="agent-token"[^>]*>([^<]+)</);
    expect(tokenMatch).toBeTruthy();
    const token = tokenMatch![1].trim();
    expect(token.length).toBeGreaterThan(20);

    // The token is never rendered again.
    const page = await ownerPage("/owner/agents");
    expect(page).not.toContain(token);
    const connectAgain = await ownerPage("/owner/agents/openclaw/connect");
    expect(connectAgain).not.toContain(token);

    const ci = await restWithToken(token, "/api/check-in", { status: "idle" });
    expect(ci.status).toBe(200);
    expect(ci.body.protocol_version).toBe("0.10.0");

    const write = await restWithToken(token, "/api/tasks", { title: "Nope", instructions: "read-only" });
    expect(write.status).toBe(403);
    expect(write.body.error).toBe("tool_not_permitted");

    const wrong = await restWithToken("not-the-token", "/api/check-in", { status: "idle" });
    expect(wrong.status).toBe(401);

    // Rotation: old token dies at once, new one works.
    const rotated = await ownerPost("/owner/agents/openclaw/rotate", {});
    expect(rotated.status).toBe(200);
    const rotatedHtml = await rotated.text();
    const newToken = rotatedHtml.match(/id="agent-token"[^>]*>([^<]+)</)![1].trim();
    expect(newToken).not.toBe(token);
    expect((await restWithToken(token, "/api/check-in", { status: "idle" })).status).toBe(401);
    expect((await restWithToken(newToken, "/api/check-in", { status: "idle" })).status).toBe(200);

    // Hermes' legacy token still acts as hermes.
    const hermes = await restWithToken(HERMES_TOKEN, "/api/check-in", { status: "idle" });
    expect(hermes.status).toBe(200);
  });
});

describe("edit and retire (W-6.7)", () => {
  it("widens tools by edit, retire returns work and refuses calls, reactivate restores", async () => {
    // Widen Fo to a worker.
    const edited = await ownerPost("/owner/agents/wajo/edit", {
      label: "Fo",
      role: "async",
      trust_tier: "2",
      compartments: ["personal"],
      transport: "mcp",
      auth_method: "oauth",
      wake_mode: "none",
      expected_cadence_minutes: "",
      tool_permissions: [
        "check_in", "boss_status", "create_task", "claim_task", "post_result",
        "ask_owner", "kb_read", "kb_search", "kb_propose", "get_task", "list_delegated_tasks",
      ],
    });
    expect(edited.status).toBe(303);

    const fo = await mcpClientAsRegistryAgent("wajo");
    let taskId: string;
    try {
      const created = await call(fo, "create_task", {
        title: "Fo self task",
        instructions: "prove the widened tool set",
        assignee_agent_id: "wajo",
      });
      expect(created.isError).toBeFalsy();
      taskId = created.structured!.id;
      const claimed = await call(fo, "claim_task", { task_id: taskId });
      expect(claimed.isError).toBeFalsy();
    } finally {
      await fo.close();
    }

    const retired = await ownerPost("/owner/agents/wajo/retire", {});
    expect(retired.status).toBe(303);

    const hub = new Hub(createDb(pool), cfg, () => {});
    expect((await hub.getRegistryAgent("wajo"))!.registry_status).toBe("retired");
    // Claimed work returned to the pool, unassigned.
    const task = await hub.getTaskFor({ agentId: "muse", agentLabel: "Muse" }, taskId!).catch((e) => e);
    // muse neither created nor is assigned, so visibility hides it; check the row directly.
    expect(task.code).toBe("task_not_found");
    const row = await pool.query("SELECT status, assignee_agent_id, lease_owner_agent_id FROM tasks WHERE id = $1", [taskId]);
    expect(row.rows[0]).toMatchObject({ status: "open", assignee_agent_id: null, lease_owner_agent_id: null });

    // Retired: check-in refused, consent no longer offers it, assignment refused.
    const fo2 = await mcpClientAsRegistryAgent("muse").catch(() => null);
    expect(fo2).toBeTruthy();
    await fo2!.close();
    await expect(
      hub.checkIn({ agentId: "wajo", agentLabel: "Fo" }, { status: "idle" }),
    ).rejects.toMatchObject({ code: "agent_retired" });
    await expect(
      hub.createTask(
        { agentId: "muse", agentLabel: "Muse" },
        { title: "For Fo", instructions: "retired", assigneeAgentId: "wajo" },
      ),
    ).rejects.toMatchObject({ code: "agent_retired" });

    const { challenge } = pkce();
    const params = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "relay",
    });
    const consent = await (await fetch(`${BASE}/authorize?${params}`)).text();
    expect(consent).not.toContain("Fo (wajo)");

    const reactivated = await ownerPost("/owner/agents/wajo/reactivate", {});
    expect(reactivated.status).toBe(303);
    expect((await hub.getRegistryAgent("wajo"))!.registry_status).toBe("active");
    const ci = await hub.checkIn({ agentId: "wajo", agentLabel: "Fo" }, { status: "idle" });
    expect(ci.protocol_version).toBe("0.10.0");
  });

  it("setup message generator carries registry facts", () => {
    const text = setupMessageForRegistry({
      agent_id: "grok",
      label: "Grok",
      role: "observer",
      trust_tier: 3,
      compartments: ["personal"],
      tool_permissions: ["check_in", "kb_read"],
      transport: "mcp",
      auth_method: "oauth",
    });
    expect(text).toContain('your Relay agent id is "grok"');
    expect(text).toContain("trust tier 3");
    expect(text).toContain('"check_in", "kb_read"');
    expect(text).toContain("protocol 0.10.0");
    expect(text).not.toMatch(/\{\{|TODO|TBD/);
  });
});

describe("upgrade simulation: Phase 8 database → Phase 9", () => {
  it("applies migration 0008 to a 0.9.0-shaped database, owner-set values preserved", async () => {
    const testUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!testUrl) throw new Error("Set TEST_DATABASE_URL to a Postgres connection string.");
    const { Pool: PgPool } = await import("pg");
    const admin = new PgPool({ connectionString: testUrl });
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'relay_test_phase9_upgrade'");
    if (!exists.rowCount) await admin.query("CREATE DATABASE relay_test_phase9_upgrade");
    await admin.end();
    const url = new URL(testUrl);
    url.pathname = "/relay_test_phase9_upgrade";
    const scratch = new PgPool({ connectionString: url.toString() });
    try {
      await scratch.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
      const drizzleDir = fileURLToPath(new URL("../drizzle", import.meta.url));
      const journal = JSON.parse(readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8")) as {
        entries: { idx: number; tag: string }[];
      };
      await scratch.query(
        `CREATE TABLE "__relay_migrations" ("name" text PRIMARY KEY, "applied_at" timestamptz NOT NULL DEFAULT now())`,
      );
      for (const entry of journal.entries.filter((e) => e.idx <= 7)) {
        const sqlText = readFileSync(join(drizzleDir, `${entry.tag}.sql`), "utf8");
        for (const statement of sqlText.split("--> statement-breakpoint").map((x) => x.trim()).filter(Boolean)) {
          await scratch.query(statement);
        }
        await scratch.query(`INSERT INTO "__relay_migrations" (name) VALUES ($1)`, [entry.tag]);
      }
      // 0.9.0-shaped rows: owner had moved Muse to tier 2 (non-default),
      // Duet never checked in under its registry id, one unknown agent.
      await scratch.query(
        `INSERT INTO agents (id, label, trust_tier, last_checkin_at) VALUES
           ('muse','Muse',2,now()), ('hermes','Hermes',1,now()), ('mystery','Mystery',NULL,now())`,
      );
      await scratch.query(
        `INSERT INTO check_ins (agent_id, agent_label, status, at) VALUES ('muse','Muse','idle',now() - interval '2 days')`,
      );

      await runMigrations(scratch);

      const hub = new Hub(createDb(scratch), cfg, () => {});
      const registry = await hub.listRegistryAgents();
      const byId = new Map(registry.map((a) => [a.agent_id, a]));
      // Seeded: chatgpt + claude rows created by the migration.
      expect([...byId.keys()].sort()).toEqual(["chatgpt", "claude", "hermes", "muse", "mystery"]);
      // Owner-set tier survives; defaults fill the rest.
      expect(byId.get("muse")).toMatchObject({ trust_tier: 2, role: "boss", registry_status: "active" });
      expect(byId.get("hermes")).toMatchObject({ trust_tier: 1, role: "curator" });
      expect(byId.get("claude")).toMatchObject({ trust_tier: 2, role: "async" });
      // Unknown pre-registry agent: untouched, unrestricted, least trusted.
      expect(byId.get("mystery")).toMatchObject({ agent_type: null, trust_tier: 3, tool_permissions: null });
      // First check-in backfilled from history.
      expect(byId.get("muse")!.first_checkin_at).toBeTruthy();
      // Compartments resolution unchanged (registry column left NULL).
      expect(byId.get("hermes")!.compartments).toEqual(["personal", "work"]);
      expect(byId.get("muse")!.compartments).toEqual(["personal"]);

      const ci = await hub.checkIn({ agentId: "muse", agentLabel: "Muse" }, { status: "idle" });
      expect(ci.protocol_version).toBe("0.10.0");
    } finally {
      await scratch.end();
    }
  });
});
