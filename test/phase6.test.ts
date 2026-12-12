import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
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

/**
 * Phase 6 end-to-end proof (W-1 trust tiers and compartments), against
 * the real server over HTTP and a real Postgres: the visibility matrix
 * across agents/tiers/compartments, routing-hint stubs, the filtered
 * change feed, proposal trust fields and the people/ lint, task kb_refs,
 * the combination guard, the owner's trust controls and W-1.9 dashboard,
 * and the Phase 5 → Phase 6 upgrade simulation (migration + backfill on
 * a Phase-5-shaped database).
 */

const PORT = 34627;
const HOOK_PORT = 34628;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER_PORT = PORT + 200;
const OWNER_BASE = `http://127.0.0.1:${OWNER_PORT}`;
const REDIRECT = "http://127.0.0.1:9999/callback";
const HERMES_TOKEN = "phase6-hermes-token";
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
  approvalExpiryMs: 24 * 3_600_000,
};

const OWNER_AUTH = { Authorization: `Basic ${Buffer.from("owner:test-owner-password").toString("base64")}` };
const REST_AUTH = { Authorization: `Bearer ${HERMES_TOKEN}`, "Content-Type": "application/json" };

let app: FastifyInstance;
let ownerApp: FastifyInstance;
let pool: Pool;
let clientId: string;
let hookServer: Server;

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
  const form = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: "xyz",
    scope: "relay",
    code_challenge: challenge,
    agent_label: agentLabel,
    password: "test-owner-password",
  });
  const res = await fetch(`${BASE}/authorize/consent`, { method: "POST", body: form, redirect: "manual" });
  expect(res.status).toBe(302);
  const code = new URL(res.headers.get("location")!).searchParams.get("code");
  expect(code).toBeTruthy();
  return code!;
}

async function getTokens(agentLabel: string) {
  const { verifier, challenge } = pkce();
  const code = await getAuthCode(challenge, agentLabel);
  const res = await fetch(`${BASE}/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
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
  const client = new Client({ name: "phase6-test", version: "0.8.0" });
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

async function restPropose(body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const res = await fetch(`${BASE}/api/kb/propose`, {
    method: "POST",
    headers: REST_AUTH,
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function restApply(id: string): Promise<any> {
  const res = await fetch(`${BASE}/api/kb/proposals/${id}/apply`, {
    method: "POST",
    headers: REST_AUTH,
    body: "{}",
  });
  expect(res.status).toBe(200);
  return res.json();
}

/** Propose (as Hermes, over REST) and apply a KB document in one step. */
async function seedDocViaRest(args: Record<string, unknown> & { path: string }): Promise<void> {
  const p = await restPropose({ kind: "create", title: args.path, body: "", ...args });
  expect(p.status).toBe(201);
  await restApply(p.body.id);
}

/** Propose via an MCP client and apply as the curator over REST. */
async function seedDocViaMcp(client: Client, args: Record<string, unknown> & { path: string }): Promise<void> {
  const proposed = await call(client, "kb_propose", { kind: "create", title: args.path, ...args });
  expect(proposed.isError).toBeFalsy();
  await restApply(proposed.structured!.id as string);
}

beforeAll(async () => {
  hookServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.writeHead(200).end("{}");
    });
  });
  await new Promise<void>((resolve) => hookServer.listen(HOOK_PORT, "127.0.0.1", resolve));

  const testUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!testUrl) {
    throw new Error("Set TEST_DATABASE_URL to a Postgres connection string.");
  }
  const { Pool: PgPool } = await import("pg");
  const url = new URL(testUrl);
  const admin = new PgPool({ connectionString: testUrl });
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'relay_test_phase6'");
  if (!exists.rowCount) await admin.query("CREATE DATABASE relay_test_phase6");
  await admin.end();
  url.pathname = "/relay_test_phase6";
  pool = new PgPool({ connectionString: url.toString() });
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  ({ app, ownerApp } = await buildApp(cfg, { pool }));
  await app.listen({ port: PORT, host: "127.0.0.1" });
  await ownerApp.listen({ port: OWNER_PORT, host: "127.0.0.1" });

  const res = await fetch(`${BASE}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "phase6-test-agent",
      redirect_uris: [REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(res.status).toBe(201);
  clientId = (await res.json()).client_id;

  // Seed the visibility-matrix documents. Every body carries the unique
  // search term "quixotic" so one query exercises the whole matrix.
  const chatgpt = await mcpClient((await getTokens("ChatGPT")).access_token);
  const Muse = await mcpClient((await getTokens("Muse")).access_token);
  try {
    // Sensitivity 1 via the default (proposer hermes is tier 1).
    await seedDocViaRest({ path: "topics/s1", body: "alpha quixotic hermes-only note" });
    // Sensitivity 1, but muse is named in allowed_agents.
    await seedDocViaRest({
      path: "topics/s1-allowed",
      body: "delta quixotic shared with muse",
      sensitivity_tier: 1,
      allowed_agents: ["muse"],
    });
    // Sensitivity 3 in the work compartment.
    await seedDocViaRest({
      path: "work/s3",
      body: "echo quixotic work note",
      sensitivity_tier: 3,
      compartment: "work",
    });
    // Sensitivity 2 via the default (proposer chatgpt is tier 2).
    await seedDocViaMcp(chatgpt, { path: "topics/s2", body: "bravo quixotic dots note" });
    // Sensitivity 3 via the default (proposer muse is tier 3).
    await seedDocViaMcp(Muse, { path: "topics/s3", body: "charlie quixotic muse note" });
  } finally {
    await chatgpt.close();
    await Muse.close();
  }
}, 60_000);

afterAll(async () => {
  await ownerApp.close();
  await app.close();
  hookServer.close();
});

describe("tool surface (protocol 0.11.0)", () => {
  it("check_in speaks protocol 0.11.0, healthz reports slice 10, kb_propose carries the trust fields", async () => {
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    try {
      const probe = await call(Muse, "check_in", { status: "idle" });
      expect((probe.structured as { protocol_version: string }).protocol_version).toBe("0.11.0");
      const health = (await (await fetch(`${BASE}/healthz`)).json()) as { slice: number };
      expect(health.slice).toBe(10);
      const tools = await Muse.listTools();
      const propose = tools.tools.find((t) => t.name === "kb_propose");
      const props = (propose!.inputSchema as { properties: Record<string, unknown> }).properties;
      for (const field of ["sensitivity_tier", "allowed_agents", "compartment", "categories"]) {
        expect(props, field).toHaveProperty(field);
      }
      const create = tools.tools.find((t) => t.name === "create_task");
      expect((create!.inputSchema as { properties: Record<string, unknown> }).properties).toHaveProperty("kb_refs");
    } finally {
      await Muse.close();
    }
  });
});

describe("visibility matrix — kb_read (W-1.2, W-1.3, W-1.5)", () => {
  it("each agent reads exactly the documents its tier and compartments allow", async () => {
    const chatgpt = await mcpClient((await getTokens("ChatGPT")).access_token);
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    const hermes = await mcpClient((await getTokens("Hermes")).access_token);
    try {
      // hermes (tier 1, both compartments) reads everything.
      for (const path of ["topics/s1", "topics/s1-allowed", "topics/s2", "topics/s3", "work/s3"]) {
        const read = await call(hermes, "kb_read", { path });
        expect(read.isError, path).toBeFalsy();
        expect(read.structured!.document.path).toBe(path);
      }
      // chatgpt (tier 2, personal): s2 and s3 only.
      for (const path of ["topics/s2", "topics/s3"]) {
        const read = await call(chatgpt, "kb_read", { path });
        expect(read.isError, path).toBeFalsy();
      }
      for (const path of ["topics/s1", "topics/s1-allowed", "work/s3"]) {
        const read = await call(chatgpt, "kb_read", { path });
        expect(read.isError, path).toBe(true);
        expect(read.errorCode, path).toBe("kb_not_found");
      }
      // muse (tier 3, personal): s3, plus s1-allowed via allowed_agents.
      const allowed = await call(Muse, "kb_read", { path: "topics/s1-allowed" });
      expect(allowed.isError).toBeFalsy();
      expect(allowed.structured!.document.body).toContain("shared with muse");
      for (const path of ["topics/s1", "topics/s2", "work/s3"]) {
        const read = await call(Muse, "kb_read", { path });
        expect(read.isError, path).toBe(true);
        expect(read.errorCode, path).toBe("kb_not_found");
      }
      // Listings are filtered the same way.
      const museList = await call(Muse, "kb_read", {});
      const musePaths = (museList.structured!.documents as { path: string }[]).map((d) => d.path);
      expect(musePaths).toContain("topics/s3");
      expect(musePaths).toContain("topics/s1-allowed");
      expect(musePaths).not.toContain("topics/s1");
      expect(musePaths).not.toContain("topics/s2");
      expect(musePaths).not.toContain("work/s3");
      const topicsList = await call(chatgpt, "kb_read", { path: "topics/" });
      const topicsPaths = (topicsList.structured!.documents as { path: string }[]).map((d) => d.path);
      expect(topicsPaths).toEqual(expect.arrayContaining(["topics/s2", "topics/s3"]));
      expect(topicsPaths).not.toContain("topics/s1");
    } finally {
      await chatgpt.close();
      await Muse.close();
      await hermes.close();
    }
  });
});

describe("visibility matrix — kb_search and routing-hint stubs (W-1.4)", () => {
  it("filters hits, stubs restricted ones for tier 1–2, and hides stubs from tier 3 until the owner enables them", async () => {
    const chatgpt = await mcpClient((await getTokens("ChatGPT")).access_token);
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    const hermes = await mcpClient((await getTokens("Hermes")).access_token);
    try {
      // hermes: five full hits.
      const hermesHits = (await call(hermes, "kb_search", { query: "quixotic" })).structured!.results as any[];
      expect(hermesHits.map((h) => h.path).sort()).toEqual(
        ["topics/s1", "topics/s1-allowed", "topics/s2", "topics/s3", "work/s3"].sort(),
      );
      expect(hermesHits.every((h) => !h.restricted && h.snippet.length > 0)).toBe(true);

      // chatgpt (tier 2): full hits for s2/s3, stubs for the two tier-1
      // personal docs, and nothing at all for the work doc.
      const dotsHits = (await call(chatgpt, "kb_search", { query: "quixotic" })).structured!.results as any[];
      const byPath = new Map(dotsHits.map((h) => [h.path, h]));
      expect(byPath.get("topics/s2")?.restricted).toBeUndefined();
      expect(byPath.get("topics/s3")?.restricted).toBeUndefined();
      expect(byPath.has("work/s3")).toBe(false);
      for (const path of ["topics/s1", "topics/s1-allowed"]) {
        const stub = byPath.get(path);
        expect(stub, path).toBeTruthy();
        expect(stub.restricted).toBe(true);
        expect(stub.snippet).toBe("");
        expect(stub.title).toBe(path);
        expect(stub.visible_to_agent_ids).toContain("hermes");
        expect(stub.visible_to_agent_ids).not.toContain("chatgpt");
      }
      expect(byPath.get("topics/s1")!.visible_to_agent_ids).not.toContain("muse");
      expect(byPath.get("topics/s1-allowed")!.visible_to_agent_ids).toContain("muse");

      // muse (tier 3): full hits only, no stubs by default.
      const museHits = (await call(Muse, "kb_search", { query: "quixotic" })).structured!.results as any[];
      expect(museHits.map((h) => h.path).sort()).toEqual(["topics/s1-allowed", "topics/s3"].sort());
      expect(museHits.every((h) => !h.restricted)).toBe(true);

      // The owner enables stubs for tier 3: muse now sees stubs for the
      // personal docs above its tier — still nothing cross-compartment.
      await ownerForm("/owner/trust/settings", {
        guard_threshold: "3",
        guard_exempt_agents: "",
        search_stubs_for_tier3: "1",
      });
      const museHits2 = (await call(Muse, "kb_search", { query: "quixotic" })).structured!.results as any[];
      const byPath2 = new Map(museHits2.map((h) => [h.path, h]));
      expect(byPath2.get("topics/s1")?.restricted).toBe(true);
      expect(byPath2.get("topics/s2")?.restricted).toBe(true);
      expect(byPath2.has("work/s3")).toBe(false);
      // Restore the default for the rest of the suite.
      await ownerForm("/owner/trust/settings", { guard_threshold: "3", guard_exempt_agents: "" });
    } finally {
      await chatgpt.close();
      await Muse.close();
      await hermes.close();
    }
  });

  it("REST parity: Hermes over REST sees exactly what Hermes over MCP sees", async () => {
    const read = await fetch(`${BASE}/api/kb?path=topics/s1`, { headers: REST_AUTH });
    expect(read.status).toBe(200);
    const readBody = await read.json();
    expect(readBody.document.body).toContain("hermes-only");
    const search = await fetch(`${BASE}/api/kb/search?q=quixotic`, { headers: REST_AUTH });
    expect(search.status).toBe(200);
    const searchBody = await search.json();
    expect((searchBody.results as { path: string }[]).map((r) => r.path).sort()).toEqual(
      ["topics/s1", "topics/s1-allowed", "topics/s2", "topics/s3", "work/s3"].sort(),
    );
  });
});

describe("change feed filtering (W-1.3, KB-6)", () => {
  it("delivers only visible changes while the cursor advances over hidden ones", async () => {
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    const hermes = await mcpClient((await getTokens("Hermes")).access_token);
    try {
      const baseline = await call(Muse, "check_in", { status: "idle" });
      const cursor = baseline.structured!.next_kb_cursor as string;

      // One invisible change (s1, tier 1) and one visible change (s3).
      const upd1 = await call(hermes, "kb_propose", {
        kind: "update",
        path: "topics/s1",
        title: "topics/s1",
        body: "alpha quixotic hermes-only note, revised",
        base_version: 1,
      });
      expect(upd1.isError).toBeFalsy();
      await restApply(upd1.structured!.id as string);
      const upd3 = await call(Muse, "kb_propose", {
        kind: "update",
        path: "topics/s3",
        title: "topics/s3",
        body: "charlie quixotic muse note, revised",
        base_version: 1,
      });
      expect(upd3.isError).toBeFalsy();
      await restApply(upd3.structured!.id as string);

      const feed = await call(Muse, "check_in", { status: "idle", kb_cursor: cursor });
      const changes = feed.structured!.kb_changes as { path: string; version: number }[];
      expect(changes.map((c) => c.path)).toEqual(["topics/s3"]);
      expect(changes[0].version).toBe(2);
      const next = feed.structured!.next_kb_cursor as string;
      expect(Number(next)).toBeGreaterThan(Number(cursor));
      // The cursor moved past the hidden change too: nothing is redelivered.
      const feed2 = await call(Muse, "check_in", { status: "idle", kb_cursor: next });
      expect(feed2.structured!.kb_changes).toEqual([]);
    } finally {
      await Muse.close();
      await hermes.close();
    }
  });
});

describe("proposal trust fields (W-1.2) and the people/ lint (W-1.8)", () => {
  it("defaults sensitivity to the proposer's tier, honours overrides, and preserves them on apply", async () => {
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    const chatgpt = await mcpClient((await getTokens("ChatGPT")).access_token);
    const hermes = await mcpClient((await getTokens("Hermes")).access_token);
    try {
      const plain = await call(Muse, "kb_propose", {
        kind: "create",
        path: "topics/defaults",
        title: "Defaults",
        body: "a plain note",
      });
      expect(plain.isError).toBeFalsy();
      expect(plain.structured!.sensitivity_tier).toBe(3);
      expect(plain.structured!.compartment).toBe("personal");
      expect(plain.structured!.allowed_agents).toEqual([]);
      expect(plain.structured!.categories).toEqual([]);

      const explicit = await call(chatgpt, "kb_propose", {
        kind: "create",
        path: "topics/explicit",
        title: "Explicit",
        body: "a restricted note",
        sensitivity_tier: 1,
        allowed_agents: ["hermes"],
        categories: ["Reference"],
      });
      expect(explicit.isError).toBeFalsy();
      expect(explicit.structured!.sensitivity_tier).toBe(1);
      expect(explicit.structured!.allowed_agents).toEqual(["hermes"]);
      expect(explicit.structured!.categories).toEqual(["reference"]);
      await restApply(explicit.structured!.id as string);
      const doc = await call(hermes, "kb_read", { path: "topics/explicit" });
      expect(doc.structured!.document.sensitivity_tier).toBe(1);
      expect(doc.structured!.document.allowed_agents).toEqual(["hermes"]);
      expect(doc.structured!.document.categories).toEqual(["reference"]);
      // And the restriction is real: the proposer itself can no longer read it.
      const reread = await call(chatgpt, "kb_read", { path: "topics/explicit" });
      expect(reread.errorCode).toBe("kb_not_found");
    } finally {
      await Muse.close();
      await chatgpt.close();
      await hermes.close();
    }
  });

  it("rejects invalid trust fields at propose time (REST surface)", async () => {
    const badTier = await restPropose({
      kind: "create",
      path: "topics/bad-tier",
      title: "Bad",
      body: "x",
      sensitivity_tier: 9,
    });
    expect(badTier.status).toBe(400);
    expect(badTier.body.error).toBe("kb_invalid_request");
    const badCompartment = await restPropose({
      kind: "create",
      path: "topics/bad-compartment",
      title: "Bad",
      body: "x",
      compartment: "secret",
    });
    expect(badCompartment.status).toBe(400);
    expect(badCompartment.body.error).toBe("kb_invalid_request");
  });

  it("lints people/ proposals: no emails, phone numbers, street addresses, or long bodies", async () => {
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    try {
      const cases: { body: string; rule: string }[] = [
        { body: "Bob — a colleague. Reach him at bob@example.com.", rule: "email address" },
        { body: "Bob — a colleague. Call 215-555-1234.", rule: "phone number" },
        { body: "Bob — a colleague. Lives at 123 Main Street.", rule: "street address" },
        { body: `Bob — a colleague. ${"filler ".repeat(300)}`, rule: "2000-character cap" },
      ];
      for (const [i, c] of cases.entries()) {
        const res = await call(Muse, "kb_propose", {
          kind: "create",
          path: `people/lint-${i}`,
          title: "Bob",
          body: c.body,
        });
        expect(res.isError, c.rule).toBe(true);
        expect(res.errorCode).toBe("kb_invalid_request");
        expect(res.text).toContain("W-1.8");
        expect(res.text).toContain(c.rule);
      }
      const clean = await call(Muse, "kb_propose", {
        kind: "create",
        path: "people/smitha",
        title: "Smitha",
        body: "Smitha — Naveen's wife; comes up in family trip planning.",
      });
      expect(clean.isError).toBeFalsy();
      expect(clean.structured!.status).toBe("pending");
    } finally {
      await Muse.close();
    }
  });
});

describe("task kb_refs (W-1.6)", () => {
  it("embeds the refs the claimer may see at claim time and names the rest", async () => {
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    const claude = await mcpClient((await getTokens("Claude")).access_token);
    try {
      const created = await call(Muse, "create_task", {
        title: "Summarise the notes",
        instructions: "Use the attached context.",
        assignee_agent_id: "claude",
        kb_refs: ["topics/s3", "topics/s1", "topics/does-not-exist"],
      });
      expect(created.isError).toBeFalsy();
      expect(created.structured!.kb_refs).toEqual(["topics/s3", "topics/s1", "topics/does-not-exist"]);
      const claimed = await call(claude, "claim_task", { task_id: created.structured!.id as string });
      expect(claimed.isError).toBeFalsy();
      const context = claimed.structured!.kb_context as { path: string; body: string }[];
      expect(context.map((c) => c.path)).toEqual(["topics/s3"]);
      expect(context[0].body).toContain("quixotic");
      expect(claimed.structured!.kb_refs_withheld).toEqual(["topics/s1", "topics/does-not-exist"]);
    } finally {
      await claude.close();
      await Muse.close();
    }
  });

  it("resolves refs identically over REST for Hermes", async () => {
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    try {
      const created = await call(Muse, "create_task", {
        title: "Hermes context task",
        instructions: "Use the attached context.",
        assignee_agent_id: "hermes",
        kb_refs: ["topics/s1"],
      });
      const id = created.structured!.id as string;
      const res = await fetch(`${BASE}/api/tasks/${id}/claim`, {
        method: "POST",
        headers: REST_AUTH,
        body: "{}",
      });
      expect(res.status).toBe(200);
      const claimed = await res.json();
      expect((claimed.kb_context as { path: string }[]).map((c) => c.path)).toEqual(["topics/s1"]);
      expect(claimed.kb_refs_withheld).toEqual([]);
    } finally {
      await Muse.close();
    }
  });
});

describe("combination guard (W-1.7)", () => {
  it("notifies the owner once when an agent below tier 1 is served 3+ sensitive documents in a day", async () => {
    const chatgpt = await mcpClient((await getTokens("ChatGPT")).access_token);
    try {
      const docs: { path: string; category: string }[] = [
        { path: "topics/guard-travel", category: "travel" },
        { path: "topics/guard-location", category: "location" },
        { path: "topics/guard-routine", category: "routine" },
        { path: "topics/guard-people", category: "people" },
      ];
      for (const d of docs) {
        await seedDocViaRest({
          path: d.path,
          body: `sensitive ${d.category} fact`,
          sensitivity_tier: 3,
          categories: [d.category],
        });
      }
      // Two serves: below the threshold, no notice. (The marker includes
      // the agent id — the settings form's own label also says
      // "Combination guard:", so the bare phrase would match the form.)
      await call(chatgpt, "kb_read", { path: "topics/guard-travel" });
      await call(chatgpt, "kb_read", { path: "topics/guard-location" });
      expect(await ownerPage()).not.toContain("Combination guard: chatgpt");
      // The third distinct sensitive document trips the guard.
      await call(chatgpt, "kb_read", { path: "topics/guard-routine" });
      const page1 = await ownerPage();
      expect(page1.split("Combination guard: chatgpt").length - 1).toBe(1);
      // A fourth serve the same day does not notify again.
      await call(chatgpt, "kb_read", { path: "topics/guard-people" });
      const page2 = await ownerPage();
      expect(page2.split("Combination guard: chatgpt").length - 1).toBe(1);
      // Tier 1 is never guarded: Hermes reads all four, still one notice.
      for (const d of docs) {
        const res = await fetch(`${BASE}/api/kb?path=${d.path}`, { headers: REST_AUTH });
        expect(res.status).toBe(200);
      }
      const page3 = await ownerPage();
      expect(page3.split("Combination guard: chatgpt").length - 1).toBe(1);
    } finally {
      await chatgpt.close();
    }
  });
});

describe("owner trust controls and the W-1.9 dashboard", () => {
  it("owner forms set tiers and compartments, and the dashboard shows visibility and exposure", async () => {
    const duet = await mcpClient((await getTokens("Duet")).access_token);
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    try {
      // Duet starts at tier 2: topics/s1 is closed to it.
      const before = await call(duet, "kb_read", { path: "topics/s1" });
      expect(before.errorCode).toBe("kb_not_found");
      await ownerForm("/owner/trust/tier", { agent_id: "duet", trust_tier: "1" });
      const after = await call(duet, "kb_read", { path: "topics/s1" });
      expect(after.isError).toBeFalsy();
      await ownerForm("/owner/trust/tier", { agent_id: "duet", trust_tier: "2" });

      // Muse starts personal-only: the work doc is closed. Assigning
      // the work compartment opens it (its sensitivity is tier 3).
      const workBefore = await call(Muse, "kb_read", { path: "work/s3" });
      expect(workBefore.errorCode).toBe("kb_not_found");
      await ownerForm("/owner/trust/compartments", { agent_id: "muse", compartments: "personal, work" });
      const workAfter = await call(Muse, "kb_read", { path: "work/s3" });
      expect(workAfter.isError).toBeFalsy();
      await ownerForm("/owner/trust/compartments", { agent_id: "muse", compartments: "personal" });

      // The dashboard: per-agent visibility, and per-document exposure.
      // Muse read topics/s3 in the matrix tests; it was never served s1.
      const page = await ownerPage();
      expect(page).toContain("What each agent can see (W-1.9)");
      expect(page).toContain("Trust tiers &amp; compartments");
      const rowFor = (path: string) => {
        const start = page.indexOf(`<td>${path}</td>`);
        expect(start, path).toBeGreaterThanOrEqual(0);
        return page.slice(start, page.indexOf("</tr>", start));
      };
      expect(rowFor("topics/s3")).toContain("muse");
      expect(rowFor("topics/s1")).toContain("hermes");
      expect(rowFor("topics/s1")).not.toContain("muse");
    } finally {
      await duet.close();
      await Muse.close();
    }
  });
});

describe("upgrade simulation: Phase 5 database → Phase 6", () => {
  it("applies migration 0005 to a Phase-5-shaped database and backfills tiers", async () => {
    const testUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!testUrl) throw new Error("Set TEST_DATABASE_URL to a Postgres connection string.");
    const { Pool: PgPool } = await import("pg");
    const admin = new PgPool({ connectionString: testUrl });
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'relay_test_phase6_upgrade'");
    if (!exists.rowCount) await admin.query("CREATE DATABASE relay_test_phase6_upgrade");
    await admin.end();
    const url = new URL(testUrl);
    url.pathname = "/relay_test_phase6_upgrade";
    const scratch = new PgPool({ connectionString: url.toString() });
    try {
      await scratch.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
      // Apply only the Phase 1–5 migrations, exactly as the runner does.
      const drizzleDir = fileURLToPath(new URL("../drizzle", import.meta.url));
      const journal = JSON.parse(readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8")) as {
        entries: { idx: number; tag: string }[];
      };
      await scratch.query(
        `CREATE TABLE "__relay_migrations" ("name" text PRIMARY KEY, "applied_at" timestamptz NOT NULL DEFAULT now())`,
      );
      for (const entry of journal.entries.filter((e) => e.idx <= 4)) {
        const sqlText = readFileSync(join(drizzleDir, `${entry.tag}.sql`), "utf8");
        for (const statement of sqlText.split("--> statement-breakpoint").map((x) => x.trim()).filter(Boolean)) {
          await scratch.query(statement);
        }
        await scratch.query(`INSERT INTO "__relay_migrations" ("name") VALUES ($1)`, [entry.tag]);
      }
      // Seed Phase-5-shaped rows (no trust columns exist yet).
      await scratch.query(
        `INSERT INTO agents (id, label) VALUES ('hermes','Hermes'), ('chatgpt','ChatGPT'), ('muse','Muse'), ('newagent','New Agent')`,
      );
      await scratch.query(
        `INSERT INTO kb_documents (id, path, title, body, version, trust, updated_by_agent_id) VALUES
         ('kbd1','profile/preferences','Prefs','prefs body',1,'owner','muse'),
         ('kbd2','topics/from-hermes','T','b',1,'curated','hermes'),
         ('kbd3','topics/from-chatgpt','T','b',1,'curated','chatgpt'),
         ('kbd4','topics/from-muse','T','b',1,'curated','muse')`,
      );
      await scratch.query(
        `INSERT INTO kb_proposals (id, agent_id, agent_label, kind, path, title, body) VALUES
         ('kbp1','muse','Muse','create','topics/pending-muse','T','b'),
         ('kbp2','chatgpt','ChatGPT','create','profile/pending','T','b')`,
      );
      await scratch.query(
        `INSERT INTO tasks (id, title, instructions, created_by_agent_id) VALUES ('tsk1','T','do it','muse')`,
      );

      // The Phase 6 migration applies on top, in place.
      await runMigrations(scratch);

      const agentTiers = await scratch.query(`SELECT id, trust_tier FROM agents ORDER BY id`);
      const tierOf = new Map(agentTiers.rows.map((r) => [r.id as string, r.trust_tier as number | null]));
      expect(tierOf.get("hermes")).toBe(1);
      expect(tierOf.get("chatgpt")).toBe(2);
      expect(tierOf.get("muse")).toBe(3);
      expect(tierOf.get("newagent")).toBeNull();

      const docTiers = await scratch.query(
        `SELECT path, sensitivity_tier, compartment, allowed_agents, categories FROM kb_documents ORDER BY path`,
      );
      const docOf = new Map(docTiers.rows.map((r) => [r.path as string, r]));
      // Owner-gated namespace wins over the proposer's tier (muse = 3).
      expect(docOf.get("profile/preferences")!.sensitivity_tier).toBe(1);
      expect(docOf.get("topics/from-hermes")!.sensitivity_tier).toBe(1);
      expect(docOf.get("topics/from-chatgpt")!.sensitivity_tier).toBe(2);
      expect(docOf.get("topics/from-muse")!.sensitivity_tier).toBe(3);
      expect(docOf.get("topics/from-muse")!.compartment).toBe("personal");
      expect(docOf.get("topics/from-muse")!.allowed_agents).toEqual([]);
      expect(docOf.get("topics/from-muse")!.categories).toEqual([]);

      const propTiers = await scratch.query(`SELECT id, sensitivity_tier FROM kb_proposals ORDER BY id`);
      expect(new Map(propTiers.rows.map((r) => [r.id, r.sensitivity_tier])).get("kbp1")).toBe(3);
      expect(new Map(propTiers.rows.map((r) => [r.id, r.sensitivity_tier])).get("kbp2")).toBe(1);

      const task = await scratch.query(`SELECT kb_refs FROM tasks WHERE id = 'tsk1'`);
      expect(task.rows[0].kb_refs).toBeNull();
      const settings = await scratch.query(`SELECT to_regclass('relay_settings') AS t`);
      expect(settings.rows[0].t).toBe("relay_settings");

      // And the upgraded database enforces visibility through the Hub:
      // muse (tier 3) cannot read the backfilled tier-1 profile doc,
      // hermes can.
      const hub = new Hub(createDb(scratch), cfg, () => {});
      await expect(
        hub.kbRead({ agentId: "muse", agentLabel: "Muse" }, { path: "profile/preferences" }),
      ).rejects.toMatchObject({ code: "kb_not_found" });
      const hermesRead = await hub.kbRead(
        { agentId: "hermes", agentLabel: "Hermes" },
        { path: "profile/preferences" },
      );
      expect(hermesRead.document?.body).toBe("prefs body");
    } finally {
      await scratch.end();
    }
  });
});
