import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { buildApp } from "../src/server.js";
import type { RelayConfig } from "../src/config.js";

/**
 * Phase 1 end-to-end proof, run against the real server over HTTP:
 * discovery → DCR → consent → PKCE exchange → MCP task lifecycle
 * (create → check_in → claim → post_result) with lease rules → the Hermes
 * REST path → refresh rotation, plus the OAuth negative cases.
 *
 * Database: TEST_DATABASE_URL (or DATABASE_URL) pointing at a real
 * Postgres — install one locally or use `docker compose up -d postgres`.
 * The production code path is DATABASE_URL in, Postgres out.
 */

const PORT = 34567;
const HOOK_PORT = 34568;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER_PORT = PORT + 200;
const OWNER_BASE = `http://127.0.0.1:${OWNER_PORT}`;
const REDIRECT = "http://127.0.0.1:9999/callback";
const HERMES_TOKEN = "test-hermes-token";
const cfg: RelayConfig = {
  publicUrl: BASE,
  port: PORT,
  ownerPort: OWNER_PORT,
  // W-3 attempt/lockout limits are exercised in test/w3-security.test.ts;
  // this suite makes many legitimate owner calls from one IP.
  rateLimitMaxAttempts: 1000,
  rateLimitLockoutThreshold: 1000,
  ownerPassword: "test-owner-password",
  hermesToken: HERMES_TOKEN,
  webhookUrl: `http://127.0.0.1:${HOOK_PORT}/hook`,
  leaseMs: 30 * 60_000,
};

let app: FastifyInstance;
let ownerApp: FastifyInstance;
let pool: Pool;
let clientId: string;
let hookServer: Server;
const webhookEvents: { event: string; task: { id: string } }[] = [];

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function getAuthCode(challenge: string, agentLabel: string): Promise<string> {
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
  expect(await page.text()).toContain("Connect to Relay");

  const form = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: "xyz",
    scope: "relay",
    code_challenge: challenge,
    agent_label: agentLabel,
    password: cfg.ownerPassword,
  });
  const res = await fetch(`${BASE}/authorize/consent`, {
    method: "POST",
    body: form,
    redirect: "manual",
  });
  expect(res.status).toBe(302);
  const location = res.headers.get("location")!;
  const code = new URL(location).searchParams.get("code");
  expect(code).toBeTruthy();
  return code!;
}

async function exchangeCode(code: string, verifier: string) {
  return fetch(`${BASE}/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: REDIRECT,
    }),
  });
}

async function getTokens(agentLabel: string) {
  const { verifier, challenge } = pkce();
  const code = await getAuthCode(challenge, agentLabel);
  const res = await exchangeCode(code, verifier);
  expect(res.status).toBe(200);
  return (await res.json()) as { access_token: string; refresh_token: string };
}

async function mcpClient(accessToken: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
  const client = new Client({ name: "phase1-test", version: "0.2.0" });
  await client.connect(transport);
  return client;
}

interface CallOut {
  isError?: boolean;
  structured?: Record<string, unknown>;
  text: string;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<CallOut> {
  const res = await client.callTool({ name, arguments: args });
  const first = (res.content as { type: string; text?: string }[])[0];
  return { isError: res.isError, structured: res.structuredContent as Record<string, unknown>, text: first?.text ?? "" };
}

async function checkInTasks(client: Client): Promise<{ id: string; title: string }[]> {
  const out = await call(client, "check_in", { status: "idle" });
  expect(out.isError).toBeFalsy();
  return (out.structured as { tasks: { id: string; title: string }[] }).tasks;
}

beforeAll(async () => {
  hookServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        webhookEvents.push(JSON.parse(body));
      } catch {
        // ignore malformed
      }
      res.writeHead(200).end("{}");
    });
  });
  await new Promise<void>((resolve) => hookServer.listen(HOOK_PORT, "127.0.0.1", resolve));

  const testUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!testUrl) {
    throw new Error(
      "Set TEST_DATABASE_URL to a Postgres connection string (e.g. `docker compose up -d postgres`, then TEST_DATABASE_URL=postgres://relay:relay@localhost:5432/relay npm test).",
    );
  }
  const { Pool: PgPool } = await import("pg");
  pool = new PgPool({ connectionString: testUrl });
  // Clean slate so reruns against a persistent test database are deterministic.
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  ({ app, ownerApp } = await buildApp(cfg, { pool }));
  await app.listen({ port: PORT, host: "127.0.0.1" });
  await ownerApp.listen({ port: OWNER_PORT, host: "127.0.0.1" });
}, 60_000);

afterAll(async () => {
  await ownerApp.close();
  await app.close();
  hookServer.close();
});

describe("discovery + registration", () => {
  it("serves OAuth authorization server metadata", async () => {
    const res = await fetch(`${BASE}/.well-known/oauth-authorization-server`);
    expect(res.status).toBe(200);
    const meta = await res.json();
    expect(meta.issuer).toBe(BASE);
    expect(meta.registration_endpoint).toBe(`${BASE}/register`);
    expect(meta.code_challenge_methods_supported).toContain("S256");
  });

  it("serves protected resource metadata pointing at the issuer", async () => {
    const res = await fetch(`${BASE}/.well-known/oauth-protected-resource`);
    expect(res.status).toBe(200);
    const meta = await res.json();
    expect(meta.resource).toBe(`${BASE}/mcp`);
    expect(meta.authorization_servers).toEqual([BASE]);
  });

  it("registers a client via DCR", async () => {
    const res = await fetch(`${BASE}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "phase1-test-agent",
        redirect_uris: [REDIRECT],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    clientId = body.client_id;
    expect(clientId).toMatch(/^cli_/);
  });
});

describe("authorization code + PKCE", () => {
  it("rejects a wrong PKCE verifier", async () => {
    const { challenge } = pkce();
    const code = await getAuthCode(challenge, "verifier-test");
    const res = await exchangeCode(code, "the-wrong-verifier-value-000000000000");
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_grant");
  });

  it("rejects consent with the wrong owner password", async () => {
    const { challenge } = pkce();
    const form = new URLSearchParams({
      client_id: clientId,
      redirect_uri: REDIRECT,
      scope: "relay",
      code_challenge: challenge,
      agent_label: "intruder",
      password: "not-the-password",
    });
    const res = await fetch(`${BASE}/authorize/consent`, { method: "POST", body: form });
    expect(res.status).toBe(403);
  });
});

describe("MCP task lifecycle", () => {
  it("401s without a token and advertises resource metadata", async () => {
    const res = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("oauth-protected-resource");
  });

  it("exposes the Phase 1 tools with the right annotations", async () => {
    const tokens = await getTokens("agent-a");
    const client = await mcpClient(tokens.access_token);
    try {
      const tools = await client.listTools();
      const byName = new Map(tools.tools.map((t) => [t.name, t]));
      for (const name of ["check_in", "create_task", "claim_task", "post_result"]) {
        expect(byName.has(name), name).toBe(true);
      }
      expect(byName.get("check_in")!.annotations?.readOnlyHint).toBe(true);
      expect(byName.get("create_task")!.annotations?.readOnlyHint).toBe(false);
      expect(byName.get("claim_task")!.annotations?.readOnlyHint).toBe(false);
      expect(byName.get("post_result")!.annotations?.readOnlyHint).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("create → check_in → claim → post_result, with lease-holder rules", async () => {
    const a = await mcpClient((await getTokens("agent-a")).access_token);
    const b = await mcpClient((await getTokens("agent-b")).access_token);
    try {
      const created = await call(a, "create_task", {
        title: "Lifecycle task",
        instructions: "Do the thing, then post the result.",
      });
      expect(created.isError).toBeFalsy();
      const taskId = created.structured!.id as string;
      expect(taskId).toMatch(/^tsk_/);
      expect(created.structured!.status).toBe("open");

      // check_in at the current protocol (0.8.0 since Phase 6) shows the open task to both agents.
      const probe = await call(a, "check_in", { status: "idle" });
      expect((probe.structured as { protocol_version: string }).protocol_version).toBe("0.11.0");
      expect((await checkInTasks(a)).map((t) => t.id)).toContain(taskId);
      expect((await checkInTasks(b)).map((t) => t.id)).toContain(taskId);

      // Nobody can post a result for an unclaimed task.
      const early = await call(b, "post_result", { task_id: taskId, summary: "too soon" });
      expect(early.isError).toBe(true);
      expect(early.text).toContain("task_not_claimed");

      // B claims it; A can neither claim nor complete it now.
      const claimed = await call(b, "claim_task", { task_id: taskId });
      expect(claimed.isError).toBeFalsy();
      expect(claimed.structured!.status).toBe("claimed");
      expect(claimed.structured!.lease_owner_agent_id).toBe("agent-b");
      expect(claimed.structured!.lease_expires_at).toBeTruthy();

      const aClaim = await call(a, "claim_task", { task_id: taskId });
      expect(aClaim.isError).toBe(true);
      expect(aClaim.text).toContain("task_claimed_by_other");

      const aPost = await call(a, "post_result", { task_id: taskId, summary: "not mine" });
      expect(aPost.isError).toBe(true);
      expect(aPost.text).toContain("task_not_held");

      // While claimed, the task disappears from A's check_in but stays in B's.
      expect((await checkInTasks(a)).map((t) => t.id)).not.toContain(taskId);
      expect((await checkInTasks(b)).map((t) => t.id)).toContain(taskId);

      // The holder completes it; afterwards it is gone for everyone.
      const posted = await call(b, "post_result", { task_id: taskId, summary: "agent-b did the thing." });
      expect(posted.isError).toBeFalsy();
      expect((posted.structured as { ok: boolean }).ok).toBe(true);
      expect((await checkInTasks(a)).map((t) => t.id)).not.toContain(taskId);
      expect((await checkInTasks(b)).map((t) => t.id)).not.toContain(taskId);

      const again = await call(b, "post_result", { task_id: taskId, summary: "twice" });
      expect(again.isError).toBe(true);
      expect(again.text).toContain("task_done");
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("an assigned task is visible only to its assignee until claimed", async () => {
    const a = await mcpClient((await getTokens("agent-a")).access_token);
    const b = await mcpClient((await getTokens("agent-b")).access_token);
    try {
      const created = await call(a, "create_task", {
        title: "For B only",
        instructions: "Reserved for agent-b.",
        assignee_agent_id: "agent-b",
      });
      const taskId = created.structured!.id as string;
      expect((await checkInTasks(a)).map((t) => t.id)).not.toContain(taskId);
      expect((await checkInTasks(b)).map((t) => t.id)).toContain(taskId);
      const aClaim = await call(a, "claim_task", { task_id: taskId });
      expect(aClaim.isError).toBe(true);
      expect(aClaim.text).toContain("task_assigned_to_other");
      const bClaim = await call(b, "claim_task", { task_id: taskId });
      expect(bClaim.isError).toBeFalsy();
      const bPost = await call(b, "post_result", { task_id: taskId, summary: "done by b" });
      expect(bPost.isError).toBeFalsy();
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("an expired lease returns the task to open for another agent", async () => {
    const a = await mcpClient((await getTokens("agent-a")).access_token);
    const b = await mcpClient((await getTokens("agent-b")).access_token);
    try {
      const created = await call(a, "create_task", { title: "Lease task", instructions: "Claim me twice." });
      const taskId = created.structured!.id as string;
      const claimed = await call(a, "claim_task", { task_id: taskId });
      expect(claimed.isError).toBeFalsy();
      expect((await checkInTasks(b)).map((t) => t.id)).not.toContain(taskId);

      // Force the lease into the past, as if 30 minutes had elapsed.
      await pool.query("UPDATE tasks SET lease_expires_at = $1 WHERE id = $2", [new Date(Date.now() - 1000), taskId]);

      // The former holder has lost the task; B sees it, claims it, finishes it.
      const aPost = await call(a, "post_result", { task_id: taskId, summary: "stale holder" });
      expect(aPost.isError).toBe(true);
      expect((await checkInTasks(b)).map((t) => t.id)).toContain(taskId);
      const bClaim = await call(b, "claim_task", { task_id: taskId });
      expect(bClaim.isError).toBeFalsy();
      const bPost = await call(b, "post_result", { task_id: taskId, summary: "finished after lease expiry" });
      expect(bPost.isError).toBeFalsy();
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("fires task.created and task.completed webhooks", async () => {
    const a = await mcpClient((await getTokens("agent-a")).access_token);
    try {
      const created = await call(a, "create_task", { title: "Webhook task", instructions: "Watch the hook." });
      const taskId = created.structured!.id as string;
      await call(a, "claim_task", { task_id: taskId });
      await call(a, "post_result", { task_id: taskId, summary: "hooked" });
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const kinds = webhookEvents.filter((e) => e.task.id === taskId).map((e) => e.event);
        if (kinds.includes("task.created") && kinds.includes("task.completed")) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`webhook events for ${taskId} not received: ${JSON.stringify(webhookEvents)}`);
    } finally {
      await a.close();
    }
  });

  it("rotates refresh tokens and rejects reuse", async () => {
    const tokens = await getTokens("refresh-test");
    const res = await fetch(`${BASE}/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: clientId,
      }),
    });
    expect(res.status).toBe(200);
    const rotated = (await res.json()) as { access_token: string; refresh_token: string };
    expect(rotated.refresh_token).not.toBe(tokens.refresh_token);

    const reuse = await fetch(`${BASE}/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: clientId,
      }),
    });
    expect(reuse.status).toBe(400);
  });
});

describe("Hermes REST API", () => {
  const auth = { Authorization: `Bearer ${HERMES_TOKEN}`, "Content-Type": "application/json" };

  it("401s without the token and with a wrong token", async () => {
    const noToken = await fetch(`${BASE}/api/tasks`);
    expect(noToken.status).toBe(401);
    const wrong = await fetch(`${BASE}/api/tasks`, { headers: { Authorization: "Bearer nope" } });
    expect(wrong.status).toBe(401);
    const checkInNoToken = await fetch(`${BASE}/api/check-in`, { method: "POST", body: "{}" });
    expect(checkInNoToken.status).toBe(401);
  });

  it("Hermes creates, claims and finishes a task end to end", async () => {
    const created = await fetch(`${BASE}/api/tasks`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ title: "Hermes task", instructions: "Gate G1 rehearsal." }),
    });
    expect(created.status).toBe(201);
    const task = await created.json();
    expect(task.status).toBe("open");
    expect(task.created_by_agent_id).toBe("hermes");

    const checkIn = await fetch(`${BASE}/api/check-in`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ status: "working" }),
    });
    expect(checkIn.status).toBe(200);
    const ci = await checkIn.json();
    expect(ci.protocol_version).toBe("0.11.0");
    expect(ci.tasks.map((t: { id: string }) => t.id)).toContain(task.id);

    const claimed = await fetch(`${BASE}/api/tasks/${task.id}/claim`, { method: "POST", headers: auth });
    expect(claimed.status).toBe(200);
    expect((await claimed.json()).lease_owner_agent_id).toBe("hermes");

    const result = await fetch(`${BASE}/api/tasks/${task.id}/result`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ summary: "Hermes finished it." }),
    });
    expect(result.status).toBe(200);
    expect((await result.json()).ok).toBe(true);

    const list = await fetch(`${BASE}/api/tasks`, { headers: auth });
    const { tasks } = await list.json();
    const mine = tasks.find((t: { id: string }) => t.id === task.id);
    expect(mine.status).toBe("done");
    expect(mine.result_summary).toBe("Hermes finished it.");
  });

  it("REST result on an unclaimed task is a conflict, unknown task a 404", async () => {
    const created = await fetch(`${BASE}/api/tasks`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ title: "Unclaimed REST task", instructions: "Post too early." }),
    });
    const task = await created.json();
    const early = await fetch(`${BASE}/api/tasks/${task.id}/result`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ summary: "early" }),
    });
    expect(early.status).toBe(409);
    const missing = await fetch(`${BASE}/api/tasks/tsk_missing/claim`, { method: "POST", headers: auth });
    expect(missing.status).toBe(404);
  });
});

describe("status page", () => {
  it("requires the owner password and then shows agents, tasks and results", async () => {
    const anon = await fetch(`${OWNER_BASE}/spike/status`);
    expect(anon.status).toBe(401);
    const res = await fetch(`${OWNER_BASE}/spike/status`, {
      headers: { Authorization: `Basic ${Buffer.from(`owner:${cfg.ownerPassword}`).toString("base64")}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("agent-a");
    expect(html).toContain("Lifecycle task");
    expect(html).toContain("done");
    expect(html).toContain("Hermes task");
  });
});
