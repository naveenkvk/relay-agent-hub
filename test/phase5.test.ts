import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";

import { buildApp } from "../src/server.js";
import type { RelayConfig } from "../src/config.js";
import { relativeTime } from "../src/ui.js";

/**
 * Phase 5 end-to-end proof (wishlist tranche 1), against the real server
 * over HTTP and a real Postgres: approval rules (AP-5) with AP-6 intact,
 * task replay, KB hygiene, budget caps, and track-record routing stats.
 * Owner control for rules/caps is exercised through the real owner-page
 * forms, exactly as the owner uses them.
 */

const PORT = 34607;
const HOOK_PORT = 34608;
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
const webhookEvents: { event: string; budget?: { agent_id?: string } }[] = [];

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
  const client = new Client({ name: "phase5-test", version: "0.8.0" });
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

async function ownerForm(path: string, fields: Record<string, string>): Promise<void> {
  const res = await fetch(`${OWNER_BASE}${path}`, {
    method: "POST",
    headers: { ...OWNER_AUTH, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
    redirect: "manual",
  });
  expect(res.status).toBe(303);
}

async function waitFor(pred: () => boolean | Promise<boolean>, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

/** Create → claim → complete a task for `client`, returning the task id. */
async function completeTask(client: Client, title: string): Promise<string> {
  const created = await call(client, "create_task", { title, instructions: `Do: ${title}` });
  expect(created.isError).toBeFalsy();
  const id = created.structured!.id as string;
  const claimed = await call(client, "claim_task", { task_id: id });
  expect(claimed.isError).toBeFalsy();
  const done = await call(client, "post_result", { task_id: id, summary: `Done: ${title}` });
  expect(done.isError).toBeFalsy();
  return id;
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
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'relay_test_phase5'");
  if (!exists.rowCount) await admin.query("CREATE DATABASE relay_test_phase5");
  await admin.end();
  url.pathname = "/relay_test_phase5";
  pool = new PgPool({ connectionString: url.toString() });
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  ({ app, ownerApp } = await buildApp(cfg, { pool }));
  await app.listen({ port: PORT, host: "127.0.0.1" });
  await ownerApp.listen({ port: OWNER_PORT, host: "127.0.0.1" });

  const res = await fetch(`${BASE}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "phase5-test-agent",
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

describe("tool surface (protocol 0.11.0)", () => {
  it("exposes list_agents / kb_hygiene as reads and replay_task as a write, at protocol 0.11.0", async () => {
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    try {
      const tools = await Muse.listTools();
      const byName = new Map(tools.tools.map((t) => [t.name, t]));
      expect(byName.get("list_agents")!.annotations?.readOnlyHint).toBe(true);
      expect(byName.get("kb_hygiene")!.annotations?.readOnlyHint).toBe(true);
      expect(byName.get("replay_task")!.annotations?.readOnlyHint).toBe(false);
      const probe = await call(Muse, "check_in", { status: "idle" });
      expect((probe.structured as { protocol_version: string }).protocol_version).toBe("0.11.0");
      const health = await (await fetch(`${BASE}/healthz`)).json();
      expect(health.slice).toBe(10);
    } finally {
      await Muse.close();
    }
  });
});

describe("approval rules (AP-5, wishlist #4)", () => {
  it("auto-approves only an exact agent+category approval, keeps AP-6 binding, and audit-logs it", async () => {
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    const dots = await mcpClient((await getTokens("Dots")).access_token);
    try {
      // The owner sets the rule through the owner page form.
      await ownerForm("/owner/rules", { agent_id: "muse", category: "low-risk-email", enabled: "1" });
      const ownerPage = await (await fetch(`${OWNER_BASE}/owner/`, { headers: OWNER_AUTH })).text();
      expect(ownerPage).toContain("low-risk-email");

      // Exact match → auto-approved, hash-bound, flagged as auto.
      const payload = "send the weekly digest email to the team list";
      const auto = await call(Muse, "ask_owner", {
        kind: "approval",
        prompt: "Send the digest?",
        action_payload: payload,
        category: "low-risk-email",
      });
      expect(auto.isError).toBeFalsy();
      expect(auto.structured!.status).toBe("approved");
      expect(auto.structured!.auto_approved).toBe(true);
      expect(auto.structured!.category).toBe("low-risk-email");
      expect(auto.structured!.approval_rule_id).toBeTypeOf("number");
      expect(auto.structured!.action_hash).toBe(createHash("sha256").update(payload, "utf8").digest("hex"));

      // The verbatim approved payload is delivered at the next check-in (AP-6).
      const ci = await call(Muse, "check_in", { status: "idle" });
      const answers = (ci.structured as { answers: { approval_id: string; decision: string; action_payload?: string }[] }).answers;
      const mine = answers.find((a) => a.approval_id === (auto.structured!.id as string));
      expect(mine?.decision).toBe("approved");
      expect(mine?.action_payload).toBe(payload);

      // Category mismatch → stays pending for the owner.
      const other = await call(Muse, "ask_owner", {
        kind: "approval",
        prompt: "Send a contract?",
        action_payload: "send the contract",
        category: "contracts",
      });
      expect(other.structured!.status).toBe("pending");
      expect(other.structured!.auto_approved).toBe(false);

      // No category → never auto-approved.
      const none = await call(Muse, "ask_owner", {
        kind: "approval",
        prompt: "Uncategorised?",
        action_payload: "do a thing",
      });
      expect(none.structured!.status).toBe("pending");

      // Agent mismatch → pending (the rule is Muse's, not Dots').
      const dotsAsk = await call(dots, "ask_owner", {
        kind: "approval",
        prompt: "Dots sends the digest?",
        action_payload: payload,
        category: "low-risk-email",
      });
      expect(dotsAsk.structured!.status).toBe("pending");

      // Questions are never auto-approved, even in a ruled category.
      const question = await call(Muse, "ask_owner", {
        kind: "question",
        prompt: "Which list?",
        options: ["team", "all"],
        category: "low-risk-email",
      });
      expect(question.structured!.status).toBe("pending");

      // Disabling the rule (checkbox off) stops auto-approval.
      await ownerForm("/owner/rules", { agent_id: "muse", category: "low-risk-email" });
      const afterDisable = await call(Muse, "ask_owner", {
        kind: "approval",
        prompt: "Send the digest again?",
        action_payload: payload,
        category: "low-risk-email",
      });
      expect(afterDisable.structured!.status).toBe("pending");

      // The auto-approval is in the audit timeline on the status page.
      const status = await (await fetch(`${OWNER_BASE}/spike/status`, { headers: OWNER_AUTH })).text();
      expect(status).toContain("approval.auto_approved");
      const { rows } = await pool.query("SELECT action FROM audit_events WHERE action = 'approval.auto_approved'");
      expect(rows).toHaveLength(1);
    } finally {
      await Muse.close();
      await dots.close();
    }
  });
});

describe("audit & replay (wishlist #5)", () => {
  it("clones a done task with its context, resets linkage, links both ways, and refuses an unfinished task", async () => {
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    try {
      const originalId = await completeTask(Muse, "Research ferry times");

      // Replaying an open task is refused.
      const open = await call(Muse, "create_task", { title: "Still open", instructions: "Not done yet." });
      const refused = await call(Muse, "replay_task", { task_id: open.structured!.id as string });
      expect(refused.isError).toBe(true);
      expect(refused.errorCode).toBe("task_not_done");

      // Replay to a different agent.
      const replay = await call(Muse, "replay_task", { task_id: originalId, assignee_agent_id: "dots" });
      expect(replay.isError).toBeFalsy();
      expect(replay.structured!.id).not.toBe(originalId);
      expect(replay.structured!.title).toBe("Research ferry times");
      expect(replay.structured!.instructions).toBe("Do: Research ferry times");
      expect(replay.structured!.status).toBe("open");
      expect(replay.structured!.assignee_agent_id).toBe("dots");
      expect(replay.structured!.replay_of).toBe(originalId);
      expect(replay.structured!.parent_task_id).toBeNull();
      expect(replay.structured!.goal_id).toBeNull();
      expect(replay.structured!.hop_count).toBe(0);

      // The original now points at the clone, in the DB and on the status page.
      const { rows } = await pool.query("SELECT replayed_as FROM tasks WHERE id = $1", [originalId]);
      expect(rows[0].replayed_as).toBe(replay.structured!.id);
      const status = await (await fetch(`${OWNER_BASE}/spike/status`, { headers: OWNER_AUTH })).text();
      expect(status).toContain("task.replayed");
      expect(status).toContain(`replayed as ${replay.structured!.id as string}`);

      // REST replay (Hermes) works the same way.
      const rest = await fetch(`${BASE}/api/tasks/${originalId}/replay`, {
        method: "POST",
        headers: REST_AUTH,
        body: JSON.stringify({}),
      });
      expect(rest.status).toBe(201);
      const restBody = await rest.json();
      expect(restBody.replay_of).toBe(originalId);
      expect(restBody.assignee_agent_id).toBe("muse");
    } finally {
      await Muse.close();
    }
  });
});

describe("KB hygiene (wishlist #10)", () => {
  it("flags stale documents and conflicting pending proposals, without editing anything", async () => {
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    try {
      // Hermes creates a document over REST and applies its own proposal.
      const propose = await fetch(`${BASE}/api/kb/propose`, {
        method: "POST",
        headers: REST_AUTH,
        body: JSON.stringify({ kind: "create", path: "topics/old-note", title: "Old note", body: "An old fact." }),
      });
      expect(propose.status).toBe(201);
      const proposal = await propose.json();
      const applied = await fetch(`${BASE}/api/kb/proposals/${proposal.id}/apply`, {
        method: "POST",
        headers: REST_AUTH,
        body: JSON.stringify({}),
      });
      expect(applied.status).toBe(200);

      // Age the document past the 90-day default threshold.
      await pool.query("UPDATE kb_documents SET updated_at = now() - interval '100 days' WHERE path = 'topics/old-note'");

      const report = await call(Muse, "kb_hygiene", {});
      expect(report.isError).toBeFalsy();
      expect(report.structured!.stale_threshold_days).toBe(90);
      const stale = report.structured!.stale as { path: string; age_days: number }[];
      const old = stale.find((s) => s.path === "topics/old-note");
      expect(old).toBeTruthy();
      expect(old!.age_days).toBeGreaterThanOrEqual(100);

      // A wider threshold clears it.
      const wide = await call(Muse, "kb_hygiene", { stale_days: 200 });
      expect((wide.structured!.stale as { path: string }[]).some((s) => s.path === "topics/old-note")).toBe(false);

      // Conflicts: a second document, moved to v2, with a pending proposal
      // still based on v1 — plus a second pending proposal on the same path.
      const p2 = await fetch(`${BASE}/api/kb/propose`, {
        method: "POST",
        headers: REST_AUTH,
        body: JSON.stringify({ kind: "create", path: "topics/conflict", title: "Conflict", body: "Version one." }),
      });
      const p2Body = await p2.json();
      await fetch(`${BASE}/api/kb/proposals/${p2Body.id}/apply`, { method: "POST", headers: REST_AUTH, body: "{}" });
      const upd = await call(Muse, "kb_propose", {
        kind: "update",
        path: "topics/conflict",
        title: "Conflict",
        body: "Version two.",
        base_version: 1,
      });
      await fetch(`${BASE}/api/kb/proposals/${upd.structured!.id as string}/apply`, {
        method: "POST",
        headers: REST_AUTH,
        body: "{}",
      });
      const staleBase = await call(Muse, "kb_propose", {
        kind: "update",
        path: "topics/conflict",
        title: "Conflict",
        body: "Based on v1, now stale.",
        base_version: 1,
      });
      expect(staleBase.isError).toBeFalsy();
      await call(Muse, "kb_propose", {
        kind: "update",
        path: "topics/conflict",
        title: "Conflict",
        body: "A second pending edit.",
        base_version: 2,
      });

      const report2 = await call(Muse, "kb_hygiene", {});
      const conflicting = report2.structured!.conflicting as { path: string; proposal_id: string; reason: string }[];
      const mine = conflicting.filter((c) => c.path === "topics/conflict");
      expect(mine.length).toBeGreaterThanOrEqual(2);
      expect(mine.some((c) => c.proposal_id === (staleBase.structured!.id as string) && c.reason.includes("version 1"))).toBe(true);

      // REST twin for the curator.
      const rest = await fetch(`${BASE}/api/kb/hygiene`, { headers: REST_AUTH });
      expect(rest.status).toBe(200);
      const restBody = await rest.json();
      expect(restBody.stale.some((s: { path: string }) => s.path === "topics/old-note")).toBe(true);

      // Nothing was edited: the old note is still version 1 with its body.
      // (Read back as the curator over REST: since Phase 6 the note —
      // proposed by Hermes — sits at sensitivity tier 1, so Muse's
      // kb_read can no longer see it. That is W-1 working as intended.)
      const docRes = await fetch(`${BASE}/api/kb?path=topics/old-note`, { headers: REST_AUTH });
      expect(docRes.status).toBe(200);
      const doc = (await docRes.json()) as { document: { body: string; version: number } };
      expect(doc.document.body).toBe("An old fact.");
      expect(doc.document.version).toBe(1);
    } finally {
      await Muse.close();
    }
  });
});

describe("budget & usage caps (wishlist #8)", () => {
  it("pauses a capped agent's new work, surfaces it at check-in, notifies once, and clears when the owner lifts the cap", async () => {
    const dots = await mcpClient((await getTokens("Dots")).access_token);
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    try {
      // Owner caps Dots at 1 completed task per day.
      await ownerForm("/owner/caps", { agent_id: "dots", daily_task_cap: "1", daily_usage_cap: "" });

      const firstId = await completeTask(dots, "Dots capped task one");

      // Next check-in: capped, paused, no tasks surfaced, budget present.
      const waiting = await call(Muse, "create_task", {
        title: "For dots later",
        instructions: "Dots should not see this while capped.",
      });
      expect(waiting.isError).toBeFalsy();
      const ci = await call(dots, "check_in", { status: "idle" });
      expect((ci.structured as { paused: boolean }).paused).toBe(true);
      const budget = (ci.structured as { budget: { capped: boolean; tasks_completed_today: number; daily_task_cap: number } }).budget;
      expect(budget.capped).toBe(true);
      expect(budget.tasks_completed_today).toBe(1);
      expect(budget.daily_task_cap).toBe(1);
      expect((ci.structured as { tasks: unknown[] }).tasks).toHaveLength(0);

      // Claiming new work is refused, and so is assigning new work to Dots.
      const claim = await call(dots, "claim_task", { task_id: waiting.structured!.id as string });
      expect(claim.isError).toBe(true);
      expect(claim.errorCode).toBe("agent_capped");
      const assign = await call(Muse, "create_task", {
        title: "Assign to capped dots",
        instructions: "Must be refused.",
        assignee_agent_id: "dots",
      });
      expect(assign.errorCode).toBe("agent_capped");

      // The owner was notified exactly once despite repeated capped check-ins.
      await call(dots, "check_in", { status: "idle" });
      await call(dots, "check_in", { status: "idle" });
      await waitFor(
        () => webhookEvents.some((e) => e.event === "budget.cap_reached" && e.budget?.agent_id === "dots"),
        "budget.cap_reached webhook",
      );
      expect(webhookEvents.filter((e) => e.event === "budget.cap_reached" && e.budget?.agent_id === "dots")).toHaveLength(1);
      const { rows } = await pool.query("SELECT 1 FROM audit_events WHERE action = 'budget.cap_reached' AND target = 'dots'");
      expect(rows).toHaveLength(1);
      void firstId;

      // Owner lifts the cap (blank form) → work flows again.
      await ownerForm("/owner/caps", { agent_id: "dots", daily_task_cap: "", daily_usage_cap: "" });
      const ci2 = await call(dots, "check_in", { status: "idle" });
      expect((ci2.structured as { paused: boolean }).paused).toBe(false);
      const claim2 = await call(dots, "claim_task", { task_id: waiting.structured!.id as string });
      expect(claim2.isError).toBeFalsy();
    } finally {
      await dots.close();
      await Muse.close();
    }
  });

  it("counts usage units reported at check-in against a usage cap", async () => {
    const duet = await mcpClient((await getTokens("Duet")).access_token);
    try {
      await ownerForm("/owner/caps", { agent_id: "duet", daily_task_cap: "", daily_usage_cap: "10" });
      const ci = await call(duet, "check_in", { status: "working", usage: { units: 15 } });
      const budget = (ci.structured as { budget: { capped: boolean; usage_units_today: number } }).budget;
      expect(budget.capped).toBe(true);
      expect(budget.usage_units_today).toBe(15);
      expect((ci.structured as { paused: boolean }).paused).toBe(true);
      await ownerForm("/owner/caps", { agent_id: "duet", daily_task_cap: "", daily_usage_cap: "" });
    } finally {
      await duet.close();
    }
  });
});

describe("friendlier owner pages (W-2)", () => {
  it("relativeTime formats plain relative times", () => {
    const now = new Date();
    expect(relativeTime(now.toISOString(), now)).toBe("just now");
    expect(relativeTime(new Date(now.getTime() - 10 * 60_000).toISOString(), now)).toBe("10 min ago");
    expect(relativeTime(new Date(now.getTime() - 3 * 3_600_000).toISOString(), now)).toBe("3 hr ago");
    expect(relativeTime(new Date(now.getTime() - 2 * 86_400_000).toISOString(), now)).toBe("2 days ago");
    expect(relativeTime(new Date(now.getTime() + 5 * 60_000).toISOString(), now)).toBe("in 5 min");
  });

  it("owner cards lead in plain language, hide the payload behind Show details, badge risks, and use relative times + dark mode + auto-refresh", async () => {
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    try {
      const asked = await call(Muse, "ask_owner", {
        kind: "approval",
        prompt: "Send the payment and delete the draft?",
        action_payload: "send a payment of $50 to Dana, then delete the draft file",
      });
      expect(asked.isError).toBeFalsy();
      const html = await (await fetch(`${OWNER_BASE}/owner/`, { headers: OWNER_AUTH })).text();
      // W-2.1 plain-language lead + payload behind the toggle.
      expect(html).toContain("Muse wants to: Send the payment and delete the draft?");
      expect(html).toContain("<summary>Show details</summary>");
      expect(html).toContain("send a payment of $50 to Dana");
      expect(html).toContain("sha256");
      // W-2.3 risk badges: this payload spends, sends and deletes.
      expect(html).toContain("⚠ spends money");
      expect(html).toContain("⚠ sends a message");
      expect(html).toContain("⚠ deletes data");
      // Buttons stay explicit.
      expect(html).toContain('value="approved">Approve</button>');
      expect(html).toContain('value="denied">Deny</button>');
      // W-2.2 relative times (client script re-renders them locally).
      expect(html).toContain("data-rel");
      expect(html).toMatch(/just now|min ago/);
      expect(html).toContain("toLocaleString");
      // W-2.4 dark mode follows the device.
      expect(html).toContain("prefers-color-scheme: dark");
      // W-2.9 auto-refresh.
      expect(html).toContain("location.reload()");
    } finally {
      await Muse.close();
    }
  });

  it("status page has the summary strip, agent cards with dots, the goal tree, readable results and filter chips", async () => {
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    try {
      // A small delegation chain under one goal.
      const root = await call(Muse, "create_task", {
        title: "W2 goal root",
        instructions: "Coordinate the W-2 demo chain.",
        goal_id: "w2-goal",
      });
      const child = await call(Muse, "create_task", {
        title: "W2 goal child",
        instructions: "One level down.",
        goal_id: "w2-goal",
        parent_task_id: root.structured!.id as string,
      });
      expect(child.isError).toBeFalsy();
      // A long result for the Show-more treatment.
      const longId = await completeTask(Muse, "W2 long result task");
      await pool.query("UPDATE task_results SET summary = $1 WHERE task_id = $2", [
        `Short version. ${"Detail sentence that makes this result long. ".repeat(6)}`,
        longId,
      ]);

      const html = await (await fetch(`${OWNER_BASE}/spike/status`, { headers: OWNER_AUTH })).text();
      // W-2.5 summary strip.
      expect(html).toContain("summary-strip");
      expect(html).toContain("agents online");
      expect(html).toContain("tasks running");
      expect(html).toContain("waiting on you");
      expect(html).toContain("boss lease holder");
      // W-2.6 agent cards with a status dot and a friendly name.
      expect(html).toContain("agent-card");
      expect(html).toContain('class="dot ');
      expect(html).toContain("<strong>Muse</strong>");
      // W-2.7 goal view: the chain grouped under its goal as a tree.
      expect(html).toContain("Goal: w2-goal");
      expect(html).toContain("goal-tree");
      expect(html).toContain("W2 goal root");
      expect(html).toContain("W2 goal child");
      // W-2.8 readable results + filter chips.
      expect(html).toContain("Show more");
      expect(html).toContain('data-filter="claimed"');
      expect(html).toContain('data-filter="done"');
      // W-2.2/W-2.4/W-2.9 apply here too.
      expect(html).toContain("data-rel");
      expect(html).toContain("prefers-color-scheme: dark");
      expect(html).toContain("location.reload()");
    } finally {
      await Muse.close();
    }
  });
});

describe("agent routing by track record (wishlist #1)", () => {
  it("list_agents ranks agents by completions with success/failure counts and average completion time", async () => {
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    try {
      await completeTask(Muse, "Stats task for muse");
      const out = await call(Muse, "list_agents", {});
      expect(out.isError).toBeFalsy();
      const agents = out.structured!.agents as {
        agent_id: string;
        completed_count: number;
        success_count: number;
        failure_count: number;
        avg_completion_minutes: number | null;
      }[];
      const museStats = agents.find((a) => a.agent_id === "muse")!;
      expect(museStats.completed_count).toBeGreaterThanOrEqual(2);
      expect(museStats.success_count).toBe(museStats.completed_count);
      expect(museStats.failure_count).toBe(0);
      expect(museStats.avg_completion_minutes).not.toBeNull();
      // Ranked: no agent after Muse has more completions than Muse
      // unless it is faster — the sort is completions desc, then avg time.
      for (let i = 1; i < agents.length; i++) {
        expect(agents[i - 1].completed_count).toBeGreaterThanOrEqual(agents[i].completed_count);
      }
      // REST twin.
      const rest = await fetch(`${BASE}/api/agents`, { headers: REST_AUTH });
      expect(rest.status).toBe(200);
      const restBody = await rest.json();
      expect(restBody.agents.some((a: { agent_id: string }) => a.agent_id === "muse")).toBe(true);
    } finally {
      await Muse.close();
    }
  });
});
