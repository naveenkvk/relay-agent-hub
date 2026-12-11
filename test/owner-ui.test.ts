import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { buildApp } from "../src/server.js";
import type { RelayConfig } from "../src/config.js";

/**
 * Owner-page relevance-first ordering: both owner pages lead with what
 * needs the owner (pending approvals, pause-all state), then agents,
 * tasks and results, with settings/trust/audit collapsed at the bottom.
 * The status page tags pending approvals with a banner linking to
 * /owner/ so a waiting decision can't be missed.
 */

const PORT = 34657;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER_PORT = PORT + 200;
const OWNER_BASE = `http://127.0.0.1:${OWNER_PORT}`;
const REDIRECT = "http://127.0.0.1:9999/callback";

const cfg: RelayConfig = {
  publicUrl: BASE,
  port: PORT,
  ownerPort: OWNER_PORT,
  rateLimitMaxAttempts: 1000,
  rateLimitLockoutThreshold: 1000,
  ownerPassword: "test-owner-password",
  hermesToken: "test-hermes-token",
  leaseMs: 30 * 60_000,
  approvalExpiryMs: 24 * 3_600_000,
};

const OWNER_AUTH = {
  Authorization: `Basic ${Buffer.from("owner:test-owner-password").toString("base64")}`,
};

let app: FastifyInstance;
let ownerApp: FastifyInstance;
let pool: Pool;
let clientId: string;

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function getTokens(agentLabel: string) {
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
    agent_label: agentLabel,
    password: "test-owner-password",
  });
  const consent = await fetch(`${BASE}/authorize/consent`, { method: "POST", body: form, redirect: "manual" });
  expect(consent.status).toBe(302);
  const code = new URL(consent.headers.get("location")!).searchParams.get("code");
  const res = await fetch(`${BASE}/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: REDIRECT,
    }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { access_token: string };
}

async function mcpClient(accessToken: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
  const client = new Client({ name: "owner-ui-test", version: "0.9.0" });
  await client.connect(transport);
  return client;
}

async function ownerForm(path: string, fields: Record<string, string>): Promise<void> {
  const res = await fetch(`${OWNER_BASE}${path}`, {
    method: "POST",
    headers: { ...OWNER_AUTH, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
    redirect: "manual",
  });
  expect(res.status).toBe(303);
}

async function ownerPage(): Promise<string> {
  const res = await fetch(`${OWNER_BASE}/owner/`, { headers: OWNER_AUTH });
  expect(res.status).toBe(200);
  return res.text();
}

async function statusPage(): Promise<string> {
  const res = await fetch(`${OWNER_BASE}/spike/status`, { headers: OWNER_AUTH });
  expect(res.status).toBe(200);
  return res.text();
}

/** Assert each marker appears, in the given order. */
function expectOrder(html: string, markers: string[]): void {
  let last = -1;
  for (const marker of markers) {
    const at = html.indexOf(marker);
    expect(at, `marker missing: ${marker}`).toBeGreaterThan(-1);
    expect(at, `marker out of order: ${marker}`).toBeGreaterThan(last);
    last = at;
  }
}

beforeAll(async () => {
  const testUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!testUrl) throw new Error("Set TEST_DATABASE_URL to a Postgres connection string.");
  const { Pool: PgPool } = await import("pg");
  const url = new URL(testUrl);
  const admin = new PgPool({ connectionString: testUrl });
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'relay_test_owner_ui'");
  if (!exists.rowCount) await admin.query("CREATE DATABASE relay_test_owner_ui");
  await admin.end();
  url.pathname = "/relay_test_owner_ui";
  pool = new PgPool({ connectionString: url.toString() });
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  ({ app, ownerApp } = await buildApp(cfg, { pool }));
  await app.listen({ port: PORT, host: "127.0.0.1" });
  await ownerApp.listen({ port: OWNER_PORT, host: "127.0.0.1" });

  const res = await fetch(`${BASE}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "owner-ui-test-agent",
      redirect_uris: [REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(res.status).toBe(201);
  clientId = (await res.json()).client_id;

  // One pending approval waiting on the owner.
  const muse = await mcpClient((await getTokens("Muse")).access_token);
  try {
    await muse.callTool({ name: "check_in", arguments: { status: "idle" } });
    const asked = await muse.callTool({
      name: "ask_owner",
      arguments: {
        kind: "approval",
        prompt: "Send the launch email?",
        action_payload: "send email to the launch list",
      },
    });
    expect(asked.isError).toBeFalsy();
  } finally {
    await muse.close();
  }
}, 60_000);

afterAll(async () => {
  await ownerApp.close();
  await app.close();
});

describe("owner page ordering (/owner/)", () => {
  it("leads with needs-your-attention, then agents, decided, and collapsed settings", async () => {
    const html = await ownerPage();
    expect(html).toContain("1 waiting on you".replace("1 ", "")); // strip label
    expectOrder(html, [
      "Needs your attention",
      "Send the launch email?",
      "<h2>Agents</h2>",
      "<h2>Decided</h2>",
      "Settings &amp; reference",
      "Approval rules &amp; budget caps",
      "Trust tiers &amp; compartments",
    ]);
    // Settings sections are collapsed by default.
    expect(html).toContain('<details class="section"><summary>Approval rules');
    expect(html).toContain('<details class="section"><summary>Trust tiers');
    // The approval card keeps its decide form and payload hash.
    expect(html).toContain('action="/owner/decide"');
    expect(html).toContain("sha256");
  });

  it("surfaces the pause-all kill switch as a top banner while it is on", async () => {
    await ownerForm("/owner/pause-all", { paused: "1" });
    try {
      const html = await ownerPage();
      expectOrder(html, ["Needs your attention", "All agents are paused", "Send the launch email?"]);
      expect(html).toContain("Resume all agents");
      const status = await statusPage();
      expectOrder(status, ["Needs your attention", "All agents are paused"]);
    } finally {
      await ownerForm("/owner/pause-all", { paused: "0" });
    }
  });
});

describe("status page ordering (/spike/status)", () => {
  it("tags pending approvals prominently and puts the audit timeline last, collapsed", async () => {
    const html = await statusPage();
    expect(html).toContain("1 approval waiting on you");
    expect(html).toContain('href="/owner/"');
    expectOrder(html, [
      "Needs your attention",
      "approval waiting on you",
      "Pending approvals (1)",
      "Agent roster (wake registry)",
      "Boss lease",
      "Tasks by goal",
      "Results posted",
      "Pending KB proposals",
      "Audit timeline",
      "Registered OAuth clients",
    ]);
    // Audit is collapsed by default but fully present.
    expect(html).toMatch(/<details class="section"><summary>Audit timeline/);
    expect(html).not.toMatch(/<details class="section" open><summary>Audit timeline/);
  });
});
