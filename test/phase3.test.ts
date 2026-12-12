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
 * Phase 3 end-to-end proof, run against the real server over HTTP:
 * propose → curate → read/search, the KB-7 owner gate, the change feed at
 * check-in, and the Hermes REST parity — all against a real Postgres.
 *
 * Database: TEST_DATABASE_URL (or DATABASE_URL), same setup as the earlier
 * suites. This suite uses its own database (relay_test_phase3, created if
 * needed) so all suites can run in parallel against one Postgres.
 */

const PORT = 34587;
const HOOK_PORT = 34588;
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
  approvalExpiryMs: 24 * 3_600_000,
};

const OWNER_AUTH = {
  Authorization: `Basic ${Buffer.from(`owner:${cfg.ownerPassword}`).toString("base64")}`,
};
const REST_AUTH = { Authorization: `Bearer ${HERMES_TOKEN}`, "Content-Type": "application/json" };

let app: FastifyInstance;
let ownerApp: FastifyInstance;
let pool: Pool;
let clientId: string;
let hookServer: Server;
const webhookEvents: { event: string; proposal?: { id: string } }[] = [];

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
    password: cfg.ownerPassword,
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
  return (await res.json()) as { access_token: string; refresh_token: string };
}

async function mcpClient(accessToken: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
  const client = new Client({ name: "phase3-test", version: "0.4.0" });
  await client.connect(transport);
  return client;
}

interface CallOut {
  isError?: boolean;
  structured?: Record<string, unknown>;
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
  return { isError: res.isError, structured: res.structuredContent as Record<string, unknown>, text, errorCode };
}

async function waitFor(pred: () => boolean | Promise<boolean>, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

async function ownerDecide(id: string, decision: "approved" | "denied"): Promise<void> {
  const res = await fetch(`${OWNER_BASE}/owner/decide`, {
    method: "POST",
    headers: { ...OWNER_AUTH, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ id, decision }),
    redirect: "manual",
  });
  expect(res.status).toBe(303);
}

/** Convenience: propose as one agent, apply as the Hermes MCP client. */
async function proposeAndApply(
  proposer: Client,
  hermes: Client,
  args: { kind: "create" | "update"; path: string; title: string; body: string; base_version?: number },
): Promise<Record<string, unknown>> {
  const proposed = await call(proposer, "kb_propose", args);
  expect(proposed.isError).toBeFalsy();
  const applied = await call(hermes, "kb_apply", { proposal_id: proposed.structured!.id });
  expect(applied.isError).toBeFalsy();
  return applied.structured!;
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
    throw new Error("Set TEST_DATABASE_URL to a Postgres connection string.");
  }
  const { Pool: PgPool } = await import("pg");
  const url = new URL(testUrl);
  const admin = new PgPool({ connectionString: testUrl });
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'relay_test_phase3'");
  if (!exists.rowCount) await admin.query("CREATE DATABASE relay_test_phase3");
  await admin.end();
  url.pathname = "/relay_test_phase3";
  pool = new PgPool({ connectionString: url.toString() });
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  ({ app, ownerApp } = await buildApp(cfg, { pool }));
  await app.listen({ port: PORT, host: "127.0.0.1" });
  await ownerApp.listen({ port: OWNER_PORT, host: "127.0.0.1" });

  const res = await fetch(`${BASE}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "phase3-test-agent",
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
  hookServer.close();
});

describe("KB tool surface", () => {
  it("exposes the five KB tools with the right annotations, at protocol 0.11.0", async () => {
    const client = await mcpClient((await getTokens("agent-a")).access_token);
    try {
      const tools = await client.listTools();
      const byName = new Map(tools.tools.map((t) => [t.name, t]));
      for (const name of ["kb_read", "kb_search"]) {
        expect(byName.get(name), name).toBeTruthy();
        expect(byName.get(name)!.annotations?.readOnlyHint).toBe(true);
      }
      for (const name of ["kb_propose", "kb_apply", "kb_reject"]) {
        expect(byName.get(name), name).toBeTruthy();
        expect(byName.get(name)!.annotations?.readOnlyHint).toBe(false);
      }
      const probe = await call(client, "check_in", { status: "idle" });
      expect((probe.structured as { protocol_version: string }).protocol_version).toBe("0.11.0");
      // A first check-in establishes the cursor and returns no backlog.
      expect((probe.structured as { kb_changes: unknown[] }).kb_changes).toEqual([]);
      expect(typeof (probe.structured as { next_kb_cursor: string }).next_kb_cursor).toBe("string");
    } finally {
      await client.close();
    }
  });
});

describe("propose → curate → read lifecycle", () => {
  it("runs the full loop: pending → applied → versioned updates, with curator and conflict rules", async () => {
    const a = await mcpClient((await getTokens("agent-a")).access_token);
    const b = await mcpClient((await getTokens("agent-b")).access_token);
    const hermes = await mcpClient((await getTokens("Hermes")).access_token);
    const path = "topics/denali-guide";
    try {
      // Propose a create. Nothing is readable until the curator applies it.
      const proposed = await call(a, "kb_propose", {
        kind: "create",
        path,
        title: "Denali guide",
        body: "The Natural History Tour leaves from the park entrance.",
      });
      expect(proposed.isError).toBeFalsy();
      const proposalId = proposed.structured!.id as string;
      expect(proposalId).toMatch(/^kbp_/);
      expect(proposed.structured!.status).toBe("pending");
      expect(proposed.structured!.requires_owner_approval).toBe(false);

      const early = await call(a, "kb_read", { path });
      expect(early.isError).toBe(true);
      expect(early.errorCode).toBe("kb_not_found");

      // Only the curator may apply or reject.
      const applyByA = await call(a, "kb_apply", { proposal_id: proposalId });
      expect(applyByA.isError).toBe(true);
      expect(applyByA.errorCode).toBe("not_curator");
      const rejectByB = await call(b, "kb_reject", { proposal_id: proposalId });
      expect(rejectByB.isError).toBe(true);
      expect(rejectByB.errorCode).toBe("not_curator");

      // The status page lists the pending proposal.
      const status = await fetch(`${OWNER_BASE}/spike/status`, { headers: OWNER_AUTH });
      const statusHtml = await status.text();
      expect(statusHtml).toContain("Pending KB proposals");
      expect(statusHtml).toContain(path);

      // Curator applies → version 1, readable, authored by the proposer.
      const applied = await call(hermes, "kb_apply", { proposal_id: proposalId });
      expect(applied.isError).toBeFalsy();
      expect(applied.structured!.status).toBe("applied");
      expect(applied.structured!.resulting_version).toBe(1);
      expect(applied.structured!.decided_by_agent_id).toBe("hermes");

      const read1 = await call(b, "kb_read", { path });
      expect(read1.isError).toBeFalsy();
      const doc1 = (read1.structured as { document: Record<string, unknown> }).document;
      expect(doc1.version).toBe(1);
      expect(doc1.body).toContain("Natural History Tour");
      expect(doc1.trust).toBe("curated");
      expect(doc1.updated_by_agent_id).toBe("agent-a");

      // Listing by prefix returns summaries, not bodies.
      const listed = await call(b, "kb_read", { path: "topics/" });
      const summaries = (listed.structured as { documents: Record<string, unknown>[] }).documents;
      const mine = summaries.find((d) => d.path === path);
      expect(mine?.version).toBe(1);
      expect(mine?.body).toBeUndefined();

      // Update with the correct base_version → version 2, history keeps both.
      const upd = await call(b, "kb_propose", {
        kind: "update",
        path,
        title: "Denali guide",
        body: "The Natural History Tour leaves from the park entrance. Pickup is assigned within 48 hours.",
        base_version: 1,
      });
      expect(upd.isError).toBeFalsy();
      const applied2 = await call(hermes, "kb_apply", { proposal_id: upd.structured!.id });
      expect(applied2.structured!.resulting_version).toBe(2);

      const read2 = await call(a, "kb_read", { path });
      const doc2 = (read2.structured as { document: Record<string, unknown> }).document;
      expect(doc2.version).toBe(2);
      expect(doc2.body).toContain("48 hours");

      const { rows } = await pool.query(
        "SELECT version, body FROM kb_versions WHERE document_id = $1 ORDER BY version",
        [doc1.id],
      );
      expect(rows).toHaveLength(2);
      expect(rows[0].body).toContain("Natural History Tour");
      expect(rows[1].body).toContain("48 hours");

      // A stale base_version applies as a conflict, then the curator rejects it.
      const stale = await call(a, "kb_propose", {
        kind: "update",
        path,
        title: "Denali guide",
        body: "Stale edit.",
        base_version: 1,
      });
      expect(stale.isError).toBeFalsy();
      const conflict = await call(hermes, "kb_apply", { proposal_id: stale.structured!.id });
      expect(conflict.isError).toBe(true);
      expect(conflict.errorCode).toBe("kb_version_conflict");

      const rejected = await call(hermes, "kb_reject", {
        proposal_id: stale.structured!.id,
        note: "Based on version 1; the document is at version 2.",
      });
      expect(rejected.isError).toBeFalsy();
      expect(rejected.structured!.status).toBe("rejected");
      expect(rejected.structured!.decision_note).toContain("version 2");

      const applyRejected = await call(hermes, "kb_apply", { proposal_id: stale.structured!.id });
      expect(applyRejected.isError).toBe(true);
      expect(applyRejected.errorCode).toBe("kb_proposal_not_pending");

      // Propose-time validation.
      const dupe = await call(a, "kb_propose", { kind: "create", path, title: "x", body: "y" });
      expect(dupe.errorCode).toBe("kb_already_exists");
      const missing = await call(a, "kb_propose", {
        kind: "update",
        path: "topics/does-not-exist",
        title: "x",
        body: "y",
        base_version: 1,
      });
      expect(missing.errorCode).toBe("kb_not_found");
      const noBase = await call(a, "kb_propose", { kind: "update", path, title: "x", body: "y" });
      expect(noBase.errorCode).toBe("kb_invalid_request");
      const badPath = await call(a, "kb_propose", { kind: "create", path: "noslash", title: "x", body: "y" });
      expect(badPath.errorCode).toBe("kb_invalid_request");
    } finally {
      await a.close();
      await b.close();
      await hermes.close();
    }
  });
});

describe("owner-only namespaces (KB-7)", () => {
  it("blocks apply until the owner approves the linked approval, then applies", async () => {
    const a = await mcpClient((await getTokens("agent-a")).access_token);
    const hermes = await mcpClient((await getTokens("Hermes")).access_token);
    const path = "profile/travel-preferences";
    try {
      const proposed = await call(a, "kb_propose", {
        kind: "create",
        path,
        title: "Travel preferences",
        body: "Window seat; no red-eye flights.",
      });
      expect(proposed.isError).toBeFalsy();
      expect(proposed.structured!.requires_owner_approval).toBe(true);
      const proposalId = proposed.structured!.id as string;

      // First apply attempt raises the approval request and refuses.
      const blocked = await call(hermes, "kb_apply", { proposal_id: proposalId });
      expect(blocked.isError).toBe(true);
      expect(blocked.errorCode).toBe("kb_owner_approval_required");

      const { rows } = await pool.query("SELECT approval_id FROM kb_proposals WHERE id = $1", [proposalId]);
      const approvalId = rows[0].approval_id as string;
      expect(approvalId).toMatch(/^apr_/);
      const { rows: appr } = await pool.query("SELECT agent_id, kind, status FROM approvals WHERE id = $1", [
        approvalId,
      ]);
      expect(appr[0]).toMatchObject({ agent_id: "hermes", kind: "approval", status: "pending" });

      // Still pending → still blocked, and no second approval is raised.
      const blocked2 = await call(hermes, "kb_apply", { proposal_id: proposalId });
      expect(blocked2.errorCode).toBe("kb_owner_approval_required");
      const { rows: rows2 } = await pool.query("SELECT approval_id FROM kb_proposals WHERE id = $1", [proposalId]);
      expect(rows2[0].approval_id).toBe(approvalId);

      // The request is in the owner's queue; the owner approves it there.
      const page = await fetch(`${OWNER_BASE}/owner/`, { headers: OWNER_AUTH });
      expect(await page.text()).toContain(path);
      await ownerDecide(approvalId, "approved");

      const applied = await call(hermes, "kb_apply", { proposal_id: proposalId });
      expect(applied.isError).toBeFalsy();
      expect(applied.structured!.status).toBe("applied");
      expect(applied.structured!.resulting_version).toBe(1);

      const read = await call(a, "kb_read", { path });
      const doc = (read.structured as { document: Record<string, unknown> }).document;
      expect(doc.trust).toBe("owner");
      expect(doc.body).toContain("Window seat");
    } finally {
      await a.close();
      await hermes.close();
    }
  });

  it("raises a fresh approval after a denial, and the second approval can pass", async () => {
    const a = await mcpClient((await getTokens("agent-a")).access_token);
    const hermes = await mcpClient((await getTokens("Hermes")).access_token);
    const path = "decisions/booking-policy";
    try {
      const proposed = await call(a, "kb_propose", {
        kind: "create",
        path,
        title: "Booking policy",
        body: "Muse books nothing without an explicit yes.",
      });
      const proposalId = proposed.structured!.id as string;

      const blocked = await call(hermes, "kb_apply", { proposal_id: proposalId });
      expect(blocked.errorCode).toBe("kb_owner_approval_required");
      const { rows: r1 } = await pool.query("SELECT approval_id FROM kb_proposals WHERE id = $1", [proposalId]);
      await ownerDecide(r1[0].approval_id, "denied");

      // Denied → the next apply raises a NEW approval rather than reusing the dead one.
      const blocked2 = await call(hermes, "kb_apply", { proposal_id: proposalId });
      expect(blocked2.errorCode).toBe("kb_owner_approval_required");
      const { rows: r2 } = await pool.query("SELECT approval_id FROM kb_proposals WHERE id = $1", [proposalId]);
      expect(r2[0].approval_id).not.toBe(r1[0].approval_id);

      await ownerDecide(r2[0].approval_id, "approved");
      const applied = await call(hermes, "kb_apply", { proposal_id: proposalId });
      expect(applied.isError).toBeFalsy();
      expect(applied.structured!.status).toBe("applied");
    } finally {
      await a.close();
      await hermes.close();
    }
  });
});

describe("full-text search", () => {
  it("finds by body text and ranks the title match first", async () => {
    const a = await mcpClient((await getTokens("agent-a")).access_token);
    const hermes = await mcpClient((await getTokens("Hermes")).access_token);
    try {
      await proposeAndApply(a, hermes, {
        kind: "create",
        path: "topics/zebra-facts",
        title: "Zebra handling guide",
        body: "All about animals in the savanna and how they graze at dawn.",
      });
      await proposeAndApply(a, hermes, {
        kind: "create",
        path: "topics/savanna-notes",
        title: "Savanna field notes",
        body: "The zebra grazes quietly near the river in the early morning.",
      });

      const out = await call(a, "kb_search", { query: "zebra" });
      expect(out.isError).toBeFalsy();
      const results = (out.structured as { results: Record<string, unknown>[] }).results;
      expect(results.length).toBeGreaterThanOrEqual(2);
      // The document with the term in its title outranks the body-only match.
      expect(results[0].path).toBe("topics/zebra-facts");
      expect(results[0].rank as number).toBeGreaterThan(results[1].rank as number);
      const bodyHit = results.find((r) => r.path === "topics/savanna-notes");
      expect(bodyHit).toBeTruthy();
      expect(bodyHit!.snippet).toContain("<b>");

      const none = await call(a, "kb_search", { query: "platypus" });
      expect((none.structured as { results: unknown[] }).results).toEqual([]);
    } finally {
      await a.close();
      await hermes.close();
    }
  });
});

describe("change feed at check-in (KB-6)", () => {
  it("delivers changes since the cursor, advances it, and then goes quiet", async () => {
    const a = await mcpClient((await getTokens("agent-a")).access_token);
    const b = await mcpClient((await getTokens("agent-b")).access_token);
    const hermes = await mcpClient((await getTokens("Hermes")).access_token);
    try {
      // Baseline: b's first check-in establishes its cursor.
      const first = await call(b, "check_in", { status: "idle" });
      const cursor1 = (first.structured as { next_kb_cursor: string }).next_kb_cursor;
      expect((first.structured as { kb_changes: unknown[] }).kb_changes).toEqual([]);

      await proposeAndApply(a, hermes, {
        kind: "create",
        path: "topics/feed-test",
        title: "Feed test",
        body: "A document to prove the change feed.",
      });

      const second = await call(b, "check_in", { status: "idle", kb_cursor: cursor1 });
      const changes = (second.structured as { kb_changes: Record<string, unknown>[] }).kb_changes;
      const mine = changes.find((c) => c.path === "topics/feed-test");
      expect(mine).toBeTruthy();
      expect(mine!.version).toBe(1);
      expect(mine!.changed_by_agent_id).toBe("agent-a");
      const cursor2 = (second.structured as { next_kb_cursor: string }).next_kb_cursor;
      expect(Number(cursor2)).toBeGreaterThan(Number(cursor1));

      // With the advanced cursor there is nothing new.
      const third = await call(b, "check_in", { status: "idle", kb_cursor: cursor2 });
      expect((third.structured as { kb_changes: unknown[] }).kb_changes).toEqual([]);

      // The Hermes REST check-in carries the same feed.
      const rest = await fetch(`${BASE}/api/check-in`, {
        method: "POST",
        headers: REST_AUTH,
        body: JSON.stringify({ status: "idle", kb_cursor: cursor1 }),
      });
      expect(rest.status).toBe(200);
      const ci = await rest.json();
      expect(ci.protocol_version).toBe("0.11.0");
      expect((ci.kb_changes as { path: string }[]).some((c) => c.path === "topics/feed-test")).toBe(true);
    } finally {
      await a.close();
      await b.close();
      await hermes.close();
    }
  });
});

describe("Hermes REST KB parity", () => {
  it("401s without the bearer token", async () => {
    const noToken = await fetch(`${BASE}/api/kb`);
    expect(noToken.status).toBe(401);
    const wrong = await fetch(`${BASE}/api/kb/propose`, {
      method: "POST",
      headers: { Authorization: "Bearer nope", "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "create", path: "topics/x", title: "x", body: "y" }),
    });
    expect(wrong.status).toBe(401);
  });

  it("propose → apply → read/search → reject over REST", async () => {
    const bad = await fetch(`${BASE}/api/kb/propose`, {
      method: "POST",
      headers: REST_AUTH,
      body: JSON.stringify({ kind: "maybe", path: "topics/x", title: "x", body: "y" }),
    });
    expect(bad.status).toBe(400);

    const proposed = await fetch(`${BASE}/api/kb/propose`, {
      method: "POST",
      headers: REST_AUTH,
      body: JSON.stringify({
        kind: "create",
        path: "topics/rest-doc",
        title: "REST doc",
        body: "Created over the REST API. The quokka approves.",
      }),
    });
    expect(proposed.status).toBe(201);
    const proposal = await proposed.json();
    expect(proposal.status).toBe("pending");
    expect(proposal.agent_id).toBe("hermes");

    const applied = await fetch(`${BASE}/api/kb/proposals/${proposal.id}/apply`, {
      method: "POST",
      headers: REST_AUTH,
    });
    expect(applied.status).toBe(200);
    const appliedBody = await applied.json();
    expect(appliedBody.status).toBe("applied");
    expect(appliedBody.resulting_version).toBe(1);

    const read = await fetch(`${BASE}/api/kb?path=${encodeURIComponent("topics/rest-doc")}`, {
      headers: REST_AUTH,
    });
    expect(read.status).toBe(200);
    const readBody = await read.json();
    expect(readBody.document.version).toBe(1);
    expect(readBody.document.body).toContain("quokka");

    const list = await fetch(`${BASE}/api/kb`, { headers: REST_AUTH });
    const listBody = await list.json();
    expect((listBody.documents as { path: string }[]).some((d) => d.path === "topics/rest-doc")).toBe(true);

    const search = await fetch(`${BASE}/api/kb/search?q=quokka`, { headers: REST_AUTH });
    expect(search.status).toBe(200);
    const searchBody = await search.json();
    expect((searchBody.results as { path: string }[]).some((r) => r.path === "topics/rest-doc")).toBe(true);

    // Reject over REST.
    const p2 = await fetch(`${BASE}/api/kb/propose`, {
      method: "POST",
      headers: REST_AUTH,
      body: JSON.stringify({ kind: "create", path: "topics/rest-reject", title: "Nope", body: "reject me" }),
    });
    const proposal2 = await p2.json();
    const rejected = await fetch(`${BASE}/api/kb/proposals/${proposal2.id}/reject`, {
      method: "POST",
      headers: REST_AUTH,
      body: JSON.stringify({ note: "not needed" }),
    });
    expect(rejected.status).toBe(200);
    expect((await rejected.json()).status).toBe("rejected");

    // Applying an unknown proposal is a 404 with the hub error code.
    const missing = await fetch(`${BASE}/api/kb/proposals/kbp_nope/apply`, {
      method: "POST",
      headers: REST_AUTH,
    });
    expect(missing.status).toBe(404);
    expect((await missing.json()).error).toBe("kb_proposal_not_found");
  });
});

describe("KB webhooks", () => {
  it("fires kb.proposed, kb.applied and kb.rejected", async () => {
    const a = await mcpClient((await getTokens("agent-a")).access_token);
    const hermes = await mcpClient((await getTokens("Hermes")).access_token);
    try {
      const proposed = await call(a, "kb_propose", {
        kind: "create",
        path: "topics/webhook-doc",
        title: "Webhook doc",
        body: "For the webhook test.",
      });
      const id = proposed.structured!.id as string;
      await waitFor(
        () => webhookEvents.some((e) => e.event === "kb.proposed" && e.proposal?.id === id),
        "kb.proposed webhook",
      );
      await call(hermes, "kb_apply", { proposal_id: id });
      await waitFor(
        () => webhookEvents.some((e) => e.event === "kb.applied" && e.proposal?.id === id),
        "kb.applied webhook",
      );

      const p2 = await call(a, "kb_propose", {
        kind: "create",
        path: "topics/webhook-reject",
        title: "Webhook reject",
        body: "For the webhook test.",
      });
      const id2 = p2.structured!.id as string;
      await call(hermes, "kb_reject", { proposal_id: id2, note: "no" });
      await waitFor(
        () => webhookEvents.some((e) => e.event === "kb.rejected" && e.proposal?.id === id2),
        "kb.rejected webhook",
      );
    } finally {
      await a.close();
      await hermes.close();
    }
  });
});
