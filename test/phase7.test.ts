import { createHash, createHmac, randomBytes } from "node:crypto";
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
import { scanText } from "../src/secrets.js";
import { setupMessageFor } from "../src/setup-messages.js";

/**
 * Phase 7 end-to-end proof (W-4 owner control, wake-ups and results), against the
 * real server over HTTP and a real Postgres: the owner kill switch
 * (pause one / pause all, violation flagging), wake subscriptions with
 * signed events + "Tell it now", the secret scanner (true positives and
 * the Relay-shaped false positives), the Results inbox with one-click
 * second-agent review, setup acknowledgement + the setup-message
 * generator, usage display + low-usage alert state machine, hand-off
 * approval mode, the owner export, and the Phase 6 → Phase 7 upgrade
 * simulation (migration 0006 on a 0.7.0-shaped database).
 */

const PORT = 34637;
const HOOK_PORT = 34638;
const WAKE_PORT = 34639;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER_PORT = PORT + 200;
const OWNER_BASE = `http://127.0.0.1:${OWNER_PORT}`;
const REDIRECT = "http://127.0.0.1:9999/callback";
const HERMES_TOKEN = "phase7-hermes-token";
const WAKE_SECRET = "phase7-wake-secret-0123456789";

const cfg: RelayConfig = {
  publicUrl: BASE,
  port: PORT,
  ownerPort: OWNER_PORT,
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
let wakeServer: Server;
const hookEvents: any[] = [];
const wakeEvents: { headers: Record<string, string | string[] | undefined>; body: any; raw: string }[] = [];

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

async function mcpClient(agentLabel: string): Promise<Client> {
  const { access_token } = await getTokens(agentLabel);
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${access_token}` } },
  });
  const client = new Client({ name: "phase7-test", version: "0.8.0" });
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

async function ownerForm(path: string, fields: Record<string, string>): Promise<Response> {
  const res = await fetch(`${OWNER_BASE}${path}`, {
    method: "POST",
    headers: { ...OWNER_AUTH, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
    redirect: "manual",
  });
  expect(res.status).toBe(303);
  return res;
}

async function ownerPage(path = "/owner/"): Promise<string> {
  const res = await fetch(`${OWNER_BASE}${path}`, { headers: OWNER_AUTH });
  expect(res.status).toBe(200);
  return res.text();
}

async function rest(path: string, body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: REST_AUTH,
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  hookServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        hookEvents.push(JSON.parse(body));
      } catch {
        // ignore
      }
      res.writeHead(200).end("{}");
    });
  });
  await new Promise<void>((resolve) => hookServer.listen(HOOK_PORT, "127.0.0.1", resolve));
  wakeServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      wakeEvents.push({ headers: req.headers, body: JSON.parse(body), raw: body });
      res.writeHead(200).end("{}");
    });
  });
  await new Promise<void>((resolve) => wakeServer.listen(WAKE_PORT, "127.0.0.1", resolve));

  const testUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!testUrl) throw new Error("Set TEST_DATABASE_URL to a Postgres connection string.");
  const { Pool: PgPool } = await import("pg");
  const url = new URL(testUrl);
  const admin = new PgPool({ connectionString: testUrl });
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'relay_test_phase7'");
  if (!exists.rowCount) await admin.query("CREATE DATABASE relay_test_phase7");
  await admin.end();
  url.pathname = "/relay_test_phase7";
  pool = new PgPool({ connectionString: url.toString() });
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  ({ app, ownerApp } = await buildApp(cfg, { pool }));
  await app.listen({ port: PORT, host: "127.0.0.1" });
  await ownerApp.listen({ port: OWNER_PORT, host: "127.0.0.1" });

  const res = await fetch(`${BASE}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "phase7-test-agent",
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
  wakeServer.close();
});

describe("tool surface (protocol 0.11.0)", () => {
  it("check_in speaks 0.11.0, healthz reports slice 10, check_in carries setup/wake inputs", async () => {
    const muse = await mcpClient("Muse");
    try {
      const tools = await muse.listTools();
      const checkIn = tools.tools.find((t) => t.name === "check_in")!;
      const props = (checkIn.inputSchema as any).properties;
      expect(props.setup).toBeTruthy();
      expect(props.wake).toBeTruthy();
      const probe = await call(muse, "check_in", { status: "idle" });
      expect(probe.structured!.protocol_version).toBe("0.11.0");
      const health = (await (await fetch(`${BASE}/healthz`)).json()) as { slice: number };
      expect(health.slice).toBe(10);
    } finally {
      await muse.close();
    }
  });
});

describe("W-4.1 pause kill switch", () => {
  it("pauses one agent: no tasks surfaced, claims/assignments refused, violation flagged once, resume restores", async () => {
    const muse = await mcpClient("Muse");
    const chatgpt = await mcpClient("ChatGPT");
    try {
      // A task for chatgpt, created before the pause.
      const created = await call(muse, "create_task", {
        title: "Pause test task",
        instructions: "do the pause test thing",
        assignee_agent_id: "chatgpt",
      });
      expect(created.isError).toBeFalsy();
      const taskId = created.structured!.id as string;

      await ownerForm("/owner/pause", { agent_id: "chatgpt", paused: "1" });

      const ci = await call(chatgpt, "check_in", { status: "idle" });
      expect(ci.structured!.paused).toBe(true);
      expect(ci.structured!.pause.owner_paused).toBe(true);
      expect(ci.structured!.tasks).toEqual([]);

      // Claiming while paused: refused + flagged.
      const claim = await call(chatgpt, "claim_task", { task_id: taskId });
      expect(claim.errorCode).toBe("agent_paused");

      // New assignments to a paused agent are refused.
      const assign = await call(muse, "create_task", {
        title: "Another for chatgpt",
        instructions: "should be refused",
        assignee_agent_id: "chatgpt",
      });
      expect(assign.errorCode).toBe("agent_paused");

      // The violation is visible to the owner, notified once per episode.
      const page = await ownerPage();
      expect(page).toContain("worked while paused");
      await sleep(150);
      const violations = hookEvents.filter((e) => e.event === "agent.pause_violation" && e.agent_id === "chatgpt");
      expect(violations.length).toBe(1);

      // A second violation attempt does not re-notify.
      await call(chatgpt, "claim_task", { task_id: taskId });
      await sleep(150);
      expect(hookEvents.filter((e) => e.event === "agent.pause_violation" && e.agent_id === "chatgpt").length).toBe(1);

      // Resume: the task surfaces and claims normally; flag cleared.
      await ownerForm("/owner/pause", { agent_id: "chatgpt", paused: "0" });
      const ci2 = await call(chatgpt, "check_in", { status: "idle" });
      expect(ci2.structured!.paused).toBe(false);
      expect(ci2.structured!.tasks.map((t: any) => t.id)).toContain(taskId);
      const claim2 = await call(chatgpt, "claim_task", { task_id: taskId });
      expect(claim2.isError).toBeFalsy();
      const done = await call(chatgpt, "post_result", { task_id: taskId, summary: "pause test done" });
      expect(done.isError).toBeFalsy();
    } finally {
      await muse.close();
      await chatgpt.close();
    }
  });

  it("pause-all stops every agent and composes with budget caps", async () => {
    const muse = await mcpClient("Muse");
    try {
      await ownerForm("/owner/pause-all", { paused: "1" });
      const ci = await call(muse, "check_in", { status: "idle" });
      expect(ci.structured!.paused).toBe(true);
      expect(ci.structured!.pause.pause_all).toBe(true);
      expect(ci.structured!.tasks).toEqual([]);
      await ownerForm("/owner/pause-all", { paused: "0" });
      const ci2 = await call(muse, "check_in", { status: "idle" });
      expect(ci2.structured!.paused).toBe(false);
      expect(ci2.structured!.pause).toBeUndefined();
    } finally {
      await muse.close();
    }
  });

  it("completing work while paused is recorded but flagged", async () => {
    const claude = await mcpClient("Claude");
    const muse = await mcpClient("Muse");
    try {
      const created = await call(muse, "create_task", {
        title: "Mid-flight pause task",
        instructions: "start this, then get paused",
        assignee_agent_id: "claude",
      });
      const taskId = created.structured!.id as string;
      const claim = await call(claude, "claim_task", { task_id: taskId });
      expect(claim.isError).toBeFalsy();
      await ownerForm("/owner/pause", { agent_id: "claude", paused: "1" });
      const done = await call(claude, "post_result", { task_id: taskId, summary: "finished anyway" });
      expect(done.isError).toBeFalsy();
      const page = await ownerPage();
      expect(page).toContain("worked while paused");
      await ownerForm("/owner/pause", { agent_id: "claude", paused: "0" });
    } finally {
      await claude.close();
      await muse.close();
    }
  });
});

describe("W-4.2 wake-ups and Tell it now", () => {
  it("registers a wake subscription and fires a signed event when work arrives", async () => {
    const chatgpt = await mcpClient("ChatGPT");
    const muse = await mcpClient("Muse");
    try {
      // Bad registrations are refused with a clear error.
      const bad = await call(chatgpt, "check_in", {
        status: "idle",
        wake: { webhook_url: "http://example.com/wake", secret: WAKE_SECRET },
      });
      expect(bad.errorCode).toBe("wake_invalid");
      const shortSecret = await call(chatgpt, "check_in", {
        status: "idle",
        wake: { webhook_url: `http://127.0.0.1:${WAKE_PORT}/wake`, secret: "short" },
      });
      expect(shortSecret.errorCode).toBe("wake_invalid");

      const ok = await call(chatgpt, "check_in", {
        status: "idle",
        wake: { webhook_url: `http://127.0.0.1:${WAKE_PORT}/wake`, secret: WAKE_SECRET },
      });
      expect(ok.isError).toBeFalsy();

      const before = wakeEvents.length;
      const created = await call(muse, "create_task", {
        title: "Wake test task",
        instructions: "wake up and do this",
        assignee_agent_id: "chatgpt",
      });
      expect(created.isError).toBeFalsy();
      await sleep(250);
      const wakes = wakeEvents.slice(before).filter((w) => w.body.reason === "task_assigned");
      expect(wakes.length).toBe(1);
      const wake = wakes[0];
      expect(wake.body.agent_id).toBe("chatgpt");
      expect(wake.body.task_id).toBe(created.structured!.id);
      // Signature verifies per the documented scheme.
      const ts = wake.headers["x-relay-timestamp"] as string;
      const expected =
        "sha256=" + createHmac("sha256", WAKE_SECRET).update(`${ts}.${wake.raw}`).digest("hex");
      expect(wake.headers["x-relay-signature"]).toBe(expected);
      expect(wake.headers["x-relay-event-id"]).toBeTruthy();

      // "Tell it now" is rendered for the owner with the waiting count.
      const page = await ownerPage();
      expect(page).toContain("Tell it now");
      expect(page).toContain("please check in with Relay now");
      const status = await ownerPage("/spike/status");
      expect(status).toContain("Tell it now");
    } finally {
      await chatgpt.close();
      await muse.close();
    }
  });
});

describe("W-4.3 secret scanner", () => {
  it("rejects credential-shaped content on every surface, without echoing it", async () => {
    const muse = await mcpClient("Muse");
    try {
      const secret = "sk-live-abcdefghijklmnopqrstuvwxyz0123456789";
      const task = await call(muse, "create_task", {
        title: "Use this key",
        instructions: `call the API with ${secret}`,
        assignee_agent_id: "hermes",
      });
      expect(task.errorCode).toBe("secret_detected");
      expect(task.text).toContain("instructions");
      expect(task.text).not.toContain(secret);

      const ask = await call(muse, "ask_owner", {
        kind: "approval",
        prompt: "Send this?",
        action_payload: `the password is Tr0ub4dor&3, send it`,
      });
      expect(ask.errorCode).toBe("secret_detected");
      expect(ask.text).not.toContain("Tr0ub4dor");

      const kb = await call(muse, "kb_propose", {
        kind: "create",
        path: "topics/secret-test",
        title: "Secret test",
        body: "card on file: 4242 4242 4242 4242",
      });
      expect(kb.errorCode).toBe("secret_detected");

      // REST surface (Hermes) gets the same rejection as HTTP 400.
      const restAsk = await rest("/api/ask", {
        kind: "question",
        prompt: "key is ghp_" + "A".repeat(36),
      });
      expect(restAsk.status).toBe(400);
      expect(restAsk.body.error).toBe("secret_detected");

      // The owner was told (webhook), with no secret in the event.
      await sleep(150);
      const hits = hookEvents.filter((e) => e.event === "secret.detected");
      expect(hits.length).toBeGreaterThanOrEqual(3);
      expect(JSON.stringify(hits)).not.toContain(secret);
    } finally {
      await muse.close();
    }
  });

  it("does not flag Relay-shaped ordinary content", () => {
    const clean = [
      `body_sha256=${"a".repeat(64)}`,
      "task tsk_0123456789abcdef0123456789abcdef is done, approval apr_0123456789abcdef approved",
      "the password is required for the owner page and invalid attempts are rate-limited",
      "set OWNER_PASSWORD to a long random value; api_key = process.env.OPENAI_API_KEY",
      "password = <your-password-here> in the example config",
      `discussing the sha256 hash ${"b".repeat(64)} of the payload`,
      "order number 1234567890123456 shipped; call 610-555-0142",
      "the secret scanner rejects credentials; token budgets reset at midnight",
      "https://naveens-macbook-pro-1.taildf4c9c.ts.net/mcp is the endpoint",
    ];
    for (const text of clean) expect(scanText(text), text).toBeNull();
    const dirty: [string, string][] = [
      ["-----BEGIN RSA PRIVATE KEY-----", "private_key"],
      ["AKIAIOSFODNN7EXAMPLE", "aws_access_key"],
      ["xoxb-1234567890-abcdefghij", "slack_token"],
      ["Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789", "bearer_token"],
      ["https://user:s3cretpass@example.com/x", "url_password"],
      ["client_secret = abcdefghijklmnop", "api_key"],
    ];
    for (const [text, kind] of dirty) expect(scanText(text), text).toBe(kind);
  });
});

describe("W-4.4 results inbox + second-agent review", () => {
  it("lists finished work, assigns a linked review, and shows the verdict", async () => {
    const muse = await mcpClient("Muse");
    const chatgpt = await mcpClient("ChatGPT");
    try {
      const created = await call(muse, "create_task", {
        title: "Reviewable work",
        instructions: "produce a reviewable result",
        assignee_agent_id: "muse",
      });
      const taskId = created.structured!.id as string;
      await call(muse, "claim_task", { task_id: taskId });
      await call(muse, "post_result", { task_id: taskId, summary: "the work is done, trust me" });

      const page = await ownerPage("/owner/results");
      expect(page).toContain("Reviewable work");
      expect(page).toContain("the work is done, trust me");
      expect(page).toContain("Request review");

      // The producer cannot review its own work.
      const selfReview = await fetch(`${OWNER_BASE}/owner/results/review`, {
        method: "POST",
        headers: { ...OWNER_AUTH, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ task_id: taskId, reviewer_agent_id: "muse" }),
        redirect: "manual",
      });
      expect(selfReview.headers.get("location")).toContain("second%20agent");

      await ownerForm("/owner/results/review", { task_id: taskId, reviewer_agent_id: "chatgpt" });

      // The review task arrives for chatgpt, linked via review_of.
      const ci = await call(chatgpt, "check_in", { status: "idle" });
      const reviewTask = ci.structured!.tasks.find((t: any) => t.title.startsWith("Review:"));
      expect(reviewTask).toBeTruthy();
      expect(reviewTask.instructions).toContain("the work is done, trust me");
      const claim = await call(chatgpt, "claim_task", { task_id: reviewTask.id });
      expect(claim.structured!.review_of).toBe(taskId);
      await call(chatgpt, "post_result", {
        task_id: reviewTask.id,
        summary: "Confirmed: the result matches the task.",
      });

      const page2 = await ownerPage("/owner/results");
      expect(page2).toContain("Confirmed: the result matches the task.");
      expect(page2).toContain("chatgpt");
    } finally {
      await muse.close();
      await chatgpt.close();
    }
  });
});

describe("W-4.5 setup acknowledgement + generator", () => {
  it("stores the adopted version, flags stale setups, and serves canonical setup text", async () => {
    const claude = await mcpClient("Claude");
    try {
      await call(claude, "check_in", {
        status: "idle",
        setup: {
          protocol_version: "0.7.0",
          permissions_accepted: ["check_in", "claim_task"],
          permissions_declined: ["kb_propose"],
        },
      });
      let page = await ownerPage();
      expect(page).toContain("0.7.0 (stale)");
      expect(page).toContain("declined permissions: kb_propose");

      await call(claude, "check_in", {
        status: "idle",
        setup: { protocol_version: "0.8.0", permissions_accepted: ["check_in"], permissions_declined: [] },
      });
      page = await ownerPage();
      expect(page).toContain("setup 0.8.0");
      expect(page).not.toContain("0.7.0 (stale)");

      // The generator serves exactly the canonical template, per agent.
      for (const id of ["muse", "chatgpt", "claude", "hermes"]) {
        const res = await fetch(`${OWNER_BASE}/owner/setup?agent=${id}`, { headers: OWNER_AUTH });
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(text).toBe(setupMessageFor(id));
        expect(text).toContain("protocol 0.11.0");
        expect(text).toContain("Setup acknowledgement");
      }
      // No placeholders in any message.
      for (const id of ["muse", "chatgpt", "claude", "hermes"]) {
        expect(setupMessageFor(id)).not.toMatch(/\{\{|TODO|TBD|<agent|<name/i);
      }
    } finally {
      await claude.close();
    }
  });
});

describe("W-4.6 usage display + low-usage alert", () => {
  it("shows remaining usage and alerts once per threshold crossing", async () => {
    const muse = await mcpClient("Muse");
    try {
      const lowCount = () => hookEvents.filter((e) => e.event === "usage.low" && e.agent_id === "muse").length;
      const before = lowCount();
      await call(muse, "check_in", {
        status: "idle",
        usage: { remaining_pct: 15, resets_at: "2026-12-11T00:00:00.000Z" },
      });
      await sleep(150);
      expect(lowCount()).toBe(before + 1);
      // Still low: no repeat alert.
      await call(muse, "check_in", { status: "idle", usage: { remaining_pct: 10 } });
      await sleep(150);
      expect(lowCount()).toBe(before + 1);
      // Recovery re-arms; crossing again alerts again.
      await call(muse, "check_in", { status: "idle", usage: { remaining_pct: 80 } });
      await call(muse, "check_in", { status: "idle", usage: { remaining_pct: 5 } });
      await sleep(150);
      expect(lowCount()).toBe(before + 2);

      const page = await ownerPage();
      expect(page).toContain("usage 5% left");
      const status = await ownerPage("/spike/status");
      expect(status).toContain("usage 5% left");
    } finally {
      await muse.close();
    }
  });
});

describe("W-4.7 hand-off approval mode", () => {
  it("holds delegations for owner approval when enabled; default stays through", async () => {
    const muse = await mcpClient("Muse");
    const chatgpt = await mcpClient("ChatGPT");
    try {
      // Default: through — claimable at once (pre-Phase-7 behaviour).
      const plain = await call(muse, "create_task", {
        title: "Through hand-off",
        instructions: "no approval needed",
        assignee_agent_id: "chatgpt",
      });
      expect(plain.structured!.status).toBe("open");

      // Turn approval mode on for delegations from muse.
      await ownerForm("/owner/w4/settings", {
        low_usage_threshold_pct: "20",
        handoff_default: "through",
        handoff_agent_id: "muse",
        handoff_agent_mode: "approval",
        handoff_goal_id: "",
        handoff_goal_mode: "",
      });

      const held = await call(muse, "create_task", {
        title: "Held hand-off",
        instructions: "wait for the owner",
        assignee_agent_id: "chatgpt",
      });
      expect(held.structured!.status).toBe("pending_approval");
      expect(held.structured!.handoff_approval_id).toBeTruthy();
      const heldId = held.structured!.id as string;

      // Not surfaced, not claimable.
      const ci = await call(chatgpt, "check_in", { status: "idle" });
      expect(ci.structured!.tasks.map((t: any) => t.id)).not.toContain(heldId);
      const claim = await call(chatgpt, "claim_task", { task_id: heldId });
      expect(claim.errorCode).toBe("task_pending_approval");

      // Owner approves on the owner page → task opens.
      await ownerForm("/owner/decide", { id: held.structured!.handoff_approval_id, decision: "approved" });
      const ci2 = await call(chatgpt, "check_in", { status: "idle" });
      expect(ci2.structured!.tasks.map((t: any) => t.id)).toContain(heldId);
      const claim2 = await call(chatgpt, "claim_task", { task_id: heldId });
      expect(claim2.isError).toBeFalsy();
      await call(chatgpt, "post_result", { task_id: heldId, summary: "held hand-off done" });

      // Denial cancels the held task.
      const held2 = await call(muse, "create_task", {
        title: "Denied hand-off",
        instructions: "the owner will say no",
        assignee_agent_id: "chatgpt",
      });
      expect(held2.structured!.status).toBe("pending_approval");
      await ownerForm("/owner/decide", { id: held2.structured!.handoff_approval_id, decision: "denied" });
      const claim3 = await call(chatgpt, "claim_task", { task_id: held2.structured!.id });
      expect(claim3.errorCode).toBe("task_done");

      // Self-assignment is not a delegation: still through.
      const own = await call(muse, "create_task", {
        title: "Own work",
        instructions: "for myself",
        assignee_agent_id: "muse",
      });
      expect(own.structured!.status).toBe("open");

      // Clear the override again for later suites.
      await ownerForm("/owner/w4/settings", {
        low_usage_threshold_pct: "20",
        handoff_default: "through",
        handoff_agent_id: "muse",
        handoff_agent_mode: "clear",
        handoff_goal_id: "",
        handoff_goal_mode: "",
      });
    } finally {
      await muse.close();
      await chatgpt.close();
    }
  });
});

describe("W-4.8 owner export", () => {
  it("downloads everything Relay holds, with no credentials inside", async () => {
    const res = await fetch(`${OWNER_BASE}/owner/export.json`, { headers: OWNER_AUTH });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("relay-export-");
    const data = (await res.json()) as any;
    expect(data.protocol_version).toBe("0.11.0");
    expect(Array.isArray(data.tasks)).toBe(true);
    expect(data.tasks.length).toBeGreaterThan(0);
    expect(Array.isArray(data.kb_documents)).toBe(true);
    expect(Array.isArray(data.approvals)).toBe(true);
    expect(Array.isArray(data.audit_events)).toBe(true);
    expect(data.agents.map((a: any) => a.id)).toContain("muse");
    expect(data.settings.w4).toBeTruthy();
    const raw = JSON.stringify(data);
    expect(raw).not.toContain(WAKE_SECRET);
    expect(raw).not.toContain(HERMES_TOKEN);
    expect(raw).not.toContain("test-owner-password");
    // Unauthenticated export is refused.
    const anon = await fetch(`${OWNER_BASE}/owner/export.json`);
    expect(anon.status).toBe(401);
  });
});

describe("upgrade simulation: Phase 6 database → Phase 7", () => {
  it("applies migration 0006 to a 0.7.0-shaped database, rows intact", async () => {
    const testUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!testUrl) throw new Error("Set TEST_DATABASE_URL to a Postgres connection string.");
    const { Pool: PgPool } = await import("pg");
    const admin = new PgPool({ connectionString: testUrl });
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'relay_test_phase7_upgrade'");
    if (!exists.rowCount) await admin.query("CREATE DATABASE relay_test_phase7_upgrade");
    await admin.end();
    const url = new URL(testUrl);
    url.pathname = "/relay_test_phase7_upgrade";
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
      for (const entry of journal.entries.filter((e) => e.idx <= 5)) {
        const sqlText = readFileSync(join(drizzleDir, `${entry.tag}.sql`), "utf8");
        for (const statement of sqlText.split("--> statement-breakpoint").map((x) => x.trim()).filter(Boolean)) {
          await scratch.query(statement);
        }
        await scratch.query(`INSERT INTO "__relay_migrations" (name) VALUES ($1)`, [entry.tag]);
      }
      // Seed 0.7.0-shaped rows.
      await scratch.query(
        `INSERT INTO agents (id, label, trust_tier) VALUES ('hermes','Hermes',1), ('muse','Muse',3)`,
      );
      await scratch.query(
        `INSERT INTO tasks (id, title, instructions, status, created_by_agent_id, assignee_agent_id, result_summary, result_by_agent_id, completed_at)
         VALUES ('tsk_done','Old done task','do it','done','muse','muse','done summary','muse',now()),
                ('tsk_open','Old open task','do it too','open','muse','hermes',NULL,NULL,NULL)`,
      );
      await scratch.query(
        `INSERT INTO kb_documents (id, path, title, body, version, trust, sensitivity_tier, compartment, updated_by_agent_id)
         VALUES ('kbd1','topics/old','Old','old body',1,'curated',3,'personal','muse')`,
      );

      await runMigrations(scratch);

      const agents = await scratch.query(
        `SELECT id, paused, setup_protocol_version, wake_webhook_url, last_usage_remaining_pct FROM agents ORDER BY id`,
      );
      for (const row of agents.rows) {
        expect(row.paused).toBe(false);
        expect(row.setup_protocol_version).toBeNull();
        expect(row.wake_webhook_url).toBeNull();
        expect(row.last_usage_remaining_pct).toBeNull();
      }
      const tasks = await scratch.query(`SELECT id, status, review_of, handoff_approval_id FROM tasks ORDER BY id`);
      expect(tasks.rows).toHaveLength(2);
      expect(tasks.rows[0].review_of).toBeNull();
      expect(tasks.rows[0].handoff_approval_id).toBeNull();

      // The upgraded database works through the Hub: pause + review + export.
      const hub = new Hub(createDb(scratch), cfg, () => {});
      const ci = await hub.checkIn({ agentId: "muse", agentLabel: "Muse" }, { status: "idle" });
      expect(ci.protocol_version).toBe("0.11.0");
      await hub.setAgentPaused("hermes", true);
      const hermesCi = await hub.checkIn({ agentId: "hermes", agentLabel: "Hermes" }, { status: "idle" });
      expect(hermesCi.paused).toBe(true);
      expect(hermesCi.tasks).toEqual([]);
      const review = await hub.requestReview("tsk_done", "hermes").catch((e) => e);
      // hermes is paused, so the review assignment is refused — resume, then it works.
      expect(review.code).toBe("agent_paused");
      await hub.setAgentPaused("hermes", false);
      const review2 = await hub.requestReview("tsk_done", "hermes");
      expect(review2.review_of).toBe("tsk_done");
      const exported = (await hub.ownerExport()) as any;
      expect(exported.tasks.length).toBeGreaterThanOrEqual(3);
      expect(exported.kb_documents[0].path).toBe("topics/old");
    } finally {
      await scratch.end();
    }
  });
});
