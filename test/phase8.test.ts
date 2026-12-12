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
import { setupMessageFor } from "../src/setup-messages.js";

/**
 * Phase 8 end-to-end proof (W-5 delegation feedback + capability
 * registry), against the real server over HTTP and a real Postgres:
 * task status reads with creator/assignee visibility (W-5.1), results
 * back to the sender delivered once at check-in plus the result_ready
 * wake (W-5.2), the duplicate guard on create_task (W-5.4), the
 * capability registry with declaration, exposure and routing (W-5.6),
 * and the Phase 7 → Phase 8 upgrade simulation (migration 0007 on a
 * 0.8.0-shaped database).
 */

const PORT = 34647;
const HOOK_PORT = 34648;
const WAKE_PORT = 34649;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER_PORT = PORT + 200;
const OWNER_BASE = `http://127.0.0.1:${OWNER_PORT}`;
const REDIRECT = "http://127.0.0.1:9999/callback";
const HERMES_TOKEN = "phase8-hermes-token";
const WAKE_SECRET = "phase8-wake-secret-0123456789";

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
  const client = new Client({ name: "phase8-test", version: "0.8.0" });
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
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'relay_test_phase8'");
  if (!exists.rowCount) await admin.query("CREATE DATABASE relay_test_phase8");
  await admin.end();
  url.pathname = "/relay_test_phase8";
  pool = new PgPool({ connectionString: url.toString() });
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  ({ app, ownerApp } = await buildApp(cfg, { pool }));
  await app.listen({ port: PORT, host: "127.0.0.1" });
  await ownerApp.listen({ port: OWNER_PORT, host: "127.0.0.1" });

  const res = await fetch(`${BASE}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "phase8-test-agent",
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
  it("check_in speaks 0.11.0 with delegated_results, healthz slice 10, new read tools + inputs", async () => {
    const muse = await mcpClient("Muse");
    try {
      const tools = await muse.listTools();
      const byName = new Map(tools.tools.map((t) => [t.name, t]));
      expect(byName.get("get_task")!.annotations?.readOnlyHint).toBe(true);
      expect(byName.get("list_delegated_tasks")!.annotations?.readOnlyHint).toBe(true);
      const checkInProps = (byName.get("check_in")!.inputSchema as any).properties;
      expect(checkInProps.capabilities).toBeTruthy();
      const createProps = (byName.get("create_task")!.inputSchema as any).properties;
      expect(createProps.force).toBeTruthy();
      expect(createProps.required_capability).toBeTruthy();
      const probe = await call(muse, "check_in", { status: "idle" });
      expect(probe.structured!.protocol_version).toBe("0.11.0");
      expect(probe.structured!.delegated_results).toEqual([]);
      const health = (await (await fetch(`${BASE}/healthz`)).json()) as { slice: number };
      expect(health.slice).toBe(10);
      // Setup messages carry the 0.11.0 rules and per-agent capability examples.
      expect(setupMessageFor("muse")).toContain("get_task");
      expect(setupMessageFor("muse")).toContain('"phone_calls"');
      expect(setupMessageFor("claude")).toContain('"gmail"');
      expect(setupMessageFor("hermes")).toContain('"local_exec"');
      expect(setupMessageFor("hermes")).toContain("/api/tasks/delegated");
    } finally {
      await muse.close();
    }
  });
});

describe("W-5.1 task status reads", () => {
  it("creator and assignee can read; a stranger gets task_not_found; list filters", async () => {
    const muse = await mcpClient("Muse");
    const claude = await mcpClient("Claude");
    const chatgpt = await mcpClient("ChatGPT");
    try {
      const created = await call(muse, "create_task", {
        title: "Status read probe",
        instructions: "report your status",
        assignee_agent_id: "claude",
        kb_refs: ["topics/does-not-exist"],
      });
      expect(created.isError).toBeFalsy();
      const taskId = created.structured!.id as string;

      const byCreator = await call(muse, "get_task", { task_id: taskId });
      expect(byCreator.structured!.status).toBe("open");
      expect(byCreator.structured!.created_by_agent_id).toBe("muse");
      expect(byCreator.structured!.assignee_agent_id).toBe("claude");
      expect(byCreator.structured!.claimed_at).toBeNull();
      expect(byCreator.structured!.kb_refs).toBeNull();
      expect(byCreator.structured!.kb_refs_withheld).toEqual(["topics/does-not-exist"]);

      const byAssignee = await call(claude, "get_task", { task_id: taskId });
      expect(byAssignee.structured!.id).toBe(taskId);

      const stranger = await call(chatgpt, "get_task", { task_id: taskId });
      expect(stranger.isError).toBe(true);
      expect(stranger.errorCode).toBe("task_not_found");
      const missing = await call(chatgpt, "get_task", { task_id: "tsk_nope" });
      expect(missing.errorCode).toBe("task_not_found");

      await call(claude, "claim_task", { task_id: taskId });
      const claimed = await call(muse, "get_task", { task_id: taskId });
      expect(claimed.structured!.status).toBe("claimed");
      expect(claimed.structured!.claimed_at).toBeTruthy();

      const delegated = await call(muse, "list_delegated_tasks", {});
      expect(delegated.structured!.tasks.map((t: any) => t.id)).toContain(taskId);
      const openOnly = await call(muse, "list_delegated_tasks", { status: "open" });
      expect(openOnly.structured!.tasks.map((t: any) => t.id)).not.toContain(taskId);
      const claimedOnly = await call(muse, "list_delegated_tasks", { status: "claimed", limit: 5 });
      expect(claimedOnly.structured!.tasks.map((t: any) => t.id)).toContain(taskId);
      const badStatus = await call(muse, "list_delegated_tasks", { status: "bogus" });
      expect(badStatus.errorCode).toBe("task_invalid_request");
      // Claude created nothing for others here.
      const claudeDelegated = await call(claude, "list_delegated_tasks", {});
      expect(claudeDelegated.structured!.tasks.map((t: any) => t.id)).not.toContain(taskId);

      await call(claude, "post_result", { task_id: taskId, summary: "status reported" });
      const done = await call(muse, "get_task", { task_id: taskId });
      expect(done.structured!.status).toBe("done");
      expect(done.structured!.result_summary).toBe("status reported");
      expect(done.structured!.completed_at).toBeTruthy();
    } finally {
      await muse.close();
      await claude.close();
      await chatgpt.close();
    }
  });
});

describe("W-5.2 results back to the sender", () => {
  it("delivers delegated results exactly once, skips self-completed, fires result_ready wake", async () => {
    const muse = await mcpClient("Muse");
    const claude = await mcpClient("Claude");
    try {
      // Register a wake webhook for muse.
      await call(muse, "check_in", {
        status: "idle",
        wake: { webhook_url: `http://127.0.0.1:${WAKE_PORT}/wake`, secret: WAKE_SECRET },
      });
      const before = wakeEvents.length;

      const created = await call(muse, "create_task", {
        title: "Delegated result probe",
        instructions: "do it and report",
        assignee_agent_id: "claude",
      });
      const taskId = created.structured!.id as string;
      await call(claude, "claim_task", { task_id: taskId });
      await call(claude, "post_result", { task_id: taskId, summary: "delegated work done" });

      // Wake fired to the creator with reason result_ready.
      await sleep(400);
      const wakes = wakeEvents.slice(before).filter((w) => w.body.reason === "result_ready");
      expect(wakes).toHaveLength(1);
      expect(wakes[0].body.agent_id).toBe("muse");
      expect(wakes[0].body.task_id).toBe(taskId);
      const sig = wakes[0].headers["x-relay-signature"] as string;
      const ts = wakes[0].headers["x-relay-timestamp"] as string;
      const expected =
        "sha256=" + createHmac("sha256", WAKE_SECRET).update(`${ts}.${wakes[0].raw}`).digest("hex");
      expect(sig).toBe(expected);

      // Delivered once at check-in, then gone.
      const ci1 = await call(muse, "check_in", { status: "idle" });
      const delivered = ci1.structured!.delegated_results.filter((r: any) => r.task_id === taskId);
      expect(delivered).toHaveLength(1);
      expect(delivered[0].result_summary).toBe("delegated work done");
      expect(delivered[0].result_by_agent_id).toBe("claude");
      const ci2 = await call(muse, "check_in", { status: "idle" });
      expect(ci2.structured!.delegated_results.map((r: any) => r.task_id)).not.toContain(taskId);

      // Self-created, self-completed: never delivered back.
      const self = await call(muse, "create_task", {
        title: "Self result probe",
        instructions: "do it myself",
        assignee_agent_id: "muse",
      });
      const selfId = self.structured!.id as string;
      await call(muse, "claim_task", { task_id: selfId });
      await call(muse, "post_result", { task_id: selfId, summary: "did it myself" });
      const ci3 = await call(muse, "check_in", { status: "idle" });
      expect(ci3.structured!.delegated_results.map((r: any) => r.task_id)).not.toContain(selfId);
    } finally {
      await muse.close();
      await claude.close();
    }
  });
});

describe("W-5.4 duplicate guard", () => {
  it("blocks title/instruction duplicates, force overrides, done does not block, review/replay exempt", async () => {
    const muse = await mcpClient("Muse");
    const claude = await mcpClient("Claude");
    try {
      const first = await call(muse, "create_task", {
        title: "Duplicate Probe Task",
        instructions: "the original instructions",
        assignee_agent_id: "claude",
      });
      expect(first.isError).toBeFalsy();
      const firstId = first.structured!.id as string;

      // Same normalized title, same assignee.
      const dupTitle = await call(muse, "create_task", {
        title: "  duplicate   probe task ",
        instructions: "different instructions entirely",
        assignee_agent_id: "claude",
      });
      expect(dupTitle.isError).toBe(true);
      expect(dupTitle.errorCode).toBe("duplicate_task");
      expect(dupTitle.text).toContain(firstId);
      expect(dupTitle.text).toContain("force");

      // Identical instructions, different title.
      const dupInstr = await call(muse, "create_task", {
        title: "A wholly different title",
        instructions: "the original instructions",
        assignee_agent_id: "claude",
      });
      expect(dupInstr.errorCode).toBe("duplicate_task");

      // Different assignee: allowed.
      const otherAssignee = await call(muse, "create_task", {
        title: "Duplicate Probe Task",
        instructions: "for someone else",
        assignee_agent_id: "chatgpt",
      });
      expect(otherAssignee.isError).toBeFalsy();

      // force overrides.
      const forced = await call(muse, "create_task", {
        title: "Duplicate Probe Task",
        instructions: "the original instructions",
        assignee_agent_id: "claude",
        force: true,
      });
      expect(forced.isError).toBeFalsy();
      const forcedId = forced.structured!.id as string;

      // Complete both claude copies; a fresh create with the same title is
      // then allowed (done tasks do not block).
      for (const id of [firstId, forcedId]) {
        await call(claude, "claim_task", { task_id: id });
        await call(claude, "post_result", { task_id: id, summary: "done" });
      }
      const afterDone = await call(muse, "create_task", {
        title: "Duplicate Probe Task",
        instructions: "the original instructions",
        assignee_agent_id: "claude",
      });
      expect(afterDone.isError).toBeFalsy();

      // Review creation is exempt: two reviews of the same finished task
      // for the same reviewer both succeed despite identical titles.
      await ownerForm("/owner/results/review", { task_id: firstId, reviewer_agent_id: "chatgpt" });
      await ownerForm("/owner/results/review", { task_id: firstId, reviewer_agent_id: "chatgpt" });

      // Replay is exempt: replaying while a replay clone is still open works.
      const replay1 = await call(muse, "replay_task", { task_id: firstId });
      expect(replay1.isError).toBeFalsy();
      const replay2 = await call(muse, "replay_task", { task_id: firstId });
      expect(replay2.isError).toBeFalsy();
      expect(replay2.structured!.id).not.toBe(replay1.structured!.id);
    } finally {
      await muse.close();
      await claude.close();
    }
  });
});

describe("W-5.6 capability registry", () => {
  it("declaration replace/absent semantics, validation, exposure on list_agents/roster/owner page", async () => {
    const muse = await mcpClient("Muse");
    const duet = await mcpClient("Duet");
    try {
      await call(duet, "check_in", {
        status: "idle",
        capabilities: [{ name: "gmail", detail: "reads and sends mail" }, { name: "web_search" }],
      });
      // Absent on the next check-in: unchanged.
      await call(duet, "check_in", { status: "idle" });
      let agents = (await call(muse, "list_agents", {})).structured!.agents;
      let duetRow = agents.find((a: any) => a.agent_id === "duet");
      expect(duetRow.capabilities.map((c: any) => c.name).sort()).toEqual(["gmail", "web_search"]);
      expect(duetRow.capabilities_updated_at).toBeTruthy();

      // Present: full replacement.
      await call(duet, "check_in", { status: "idle", capabilities: [{ name: "gmail" }] });
      agents = (await call(muse, "list_agents", {})).structured!.agents;
      duetRow = agents.find((a: any) => a.agent_id === "duet");
      expect(duetRow.capabilities).toEqual([{ name: "gmail" }]);

      // Validation rejects.
      const badName = await call(duet, "check_in", { status: "idle", capabilities: [{ name: "Gmail!" }] });
      expect(badName.errorCode).toBe("capability_invalid");
      const tooMany = await call(duet, "check_in", {
        status: "idle",
        capabilities: Array.from({ length: 33 }, (_, i) => ({ name: `cap_${i}` })),
      });
      expect(tooMany.isError).toBe(true);
      const longDetail = await call(duet, "check_in", {
        status: "idle",
        capabilities: [{ name: "gmail", detail: "x".repeat(201) }],
      });
      expect(longDetail.errorCode).toBe("capability_invalid");
      const secretDetail = await call(duet, "check_in", {
        status: "idle",
        capabilities: [{ name: "gmail", detail: "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" }],
      });
      expect(secretDetail.errorCode).toBe("secret_detected");
      // Failed declarations did not clobber the stored list.
      agents = (await call(muse, "list_agents", {})).structured!.agents;
      expect(agents.find((a: any) => a.agent_id === "duet").capabilities).toEqual([{ name: "gmail" }]);

      // Boss roster carries capabilities.
      await call(muse, "boss_claim", { goal_brief: "phase 8 capability test" });
      const bossCi = await call(muse, "check_in", { status: "idle" });
      const rosterDuet = bossCi.structured!.agents.find((a: any) => a.agent_id === "duet");
      expect(rosterDuet.capabilities).toEqual([{ name: "gmail" }]);

      // Owner page shows capability tags.
      const page = await ownerPage("/owner/");
      expect(page).toContain(">gmail</span>");
    } finally {
      await muse.close();
      await duet.close();
    }
  });

  it("routes by capability: track record wins, creator excluded, paused skipped, mismatch/no-capable errors", async () => {
    const muse = await mcpClient("Muse");
    const duet = await mcpClient("Duet");
    const dots = await mcpClient("Dots");
    try {
      // Both declare gmail; muse declares it too (creator must be excluded).
      await call(muse, "check_in", { status: "idle", capabilities: [{ name: "gmail" }, { name: "browser" }] });
      await call(duet, "check_in", { status: "idle", capabilities: [{ name: "gmail" }] });
      await call(dots, "check_in", { status: "idle", capabilities: [{ name: "gmail" }] });

      // Give duet a track record dots does not have.
      const warm = await call(muse, "create_task", {
        title: "Capability warm-up",
        instructions: "complete me",
        assignee_agent_id: "duet",
      });
      await call(duet, "claim_task", { task_id: warm.structured!.id });
      await call(duet, "post_result", { task_id: warm.structured!.id, summary: "warmed up" });

      const routed = await call(muse, "create_task", {
        title: "Check the inbox",
        instructions: "read mail",
        required_capability: "gmail",
      });
      expect(routed.isError).toBeFalsy();
      expect(routed.structured!.assignee_agent_id).toBe("duet");

      // Paused duet is skipped; dots gets it.
      await ownerForm("/owner/pause", { agent_id: "duet", paused: "1" });
      try {
        const routed2 = await call(muse, "create_task", {
          title: "Check the inbox again",
          instructions: "read more mail",
          required_capability: "gmail",
        });
        expect(routed2.structured!.assignee_agent_id).toBe("dots");
      } finally {
        await ownerForm("/owner/pause", { agent_id: "duet", paused: "0" });
      }

      // Nobody declares it.
      const none = await call(muse, "create_task", {
        title: "Teleport please",
        instructions: "beam me up",
        required_capability: "teleportation",
      });
      expect(none.errorCode).toBe("no_capable_agent");
      expect(none.text).toContain("teleportation");

      // Explicit assignee without the capability: mismatch, force does not bypass.
      const mismatch = await call(muse, "create_task", {
        title: "Mail via hermes",
        instructions: "read mail via hermes",
        assignee_agent_id: "hermes",
        required_capability: "gmail",
        force: true,
      });
      expect(mismatch.errorCode).toBe("capability_mismatch");
      expect(mismatch.text).toContain("force");

      // Explicit assignee with the capability: fine.
      const okExplicit = await call(muse, "create_task", {
        title: "Mail via duet explicitly",
        instructions: "read mail explicitly",
        assignee_agent_id: "duet",
        required_capability: "gmail",
      });
      expect(okExplicit.isError).toBeFalsy();
      expect(okExplicit.structured!.assignee_agent_id).toBe("duet");

      // Malformed capability tag.
      const malformed = await call(muse, "create_task", {
        title: "Bad capability",
        instructions: "nope",
        required_capability: "Gmail!",
      });
      expect(malformed.errorCode).toBe("capability_invalid");
    } finally {
      await muse.close();
      await duet.close();
      await dots.close();
    }
  });

  it("Hermes REST parity: declare, delegated list, get task, duplicate + capability errors", async () => {
    const ci = await rest("/api/check-in", {
      status: "idle",
      capabilities: [{ name: "local_exec" }, { name: "kb_curation" }],
    });
    expect(ci.status).toBe(200);
    expect(ci.body.protocol_version).toBe("0.11.0");
    expect(Array.isArray(ci.body.delegated_results)).toBe(true);

    const created = await rest("/api/tasks", {
      title: "Hermes delegated probe",
      instructions: "for muse",
      assignee_agent_id: "muse",
    });
    expect(created.status).toBe(201);
    const dup = await rest("/api/tasks", {
      title: "hermes delegated probe",
      instructions: "again",
      assignee_agent_id: "muse",
    });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toBe("duplicate_task");
    expect(dup.body.duplicate_task_id).toBe(created.body.id);

    const delegated = await fetch(`${BASE}/api/tasks/delegated`, { headers: REST_AUTH });
    const delegatedBody = (await delegated.json()) as any;
    expect(delegatedBody.tasks.map((t: any) => t.id)).toContain(created.body.id);

    const got = await fetch(`${BASE}/api/tasks/${created.body.id}`, { headers: REST_AUTH });
    expect(got.status).toBe(200);
    expect(((await got.json()) as any).title).toBe("Hermes delegated probe");

    const routed = await rest("/api/tasks", {
      title: "Route to a gmail agent",
      instructions: "read mail via REST routing",
      required_capability: "gmail",
    });
    expect(routed.status).toBe(201);
    expect(routed.body.assignee_agent_id).not.toBe("hermes");
  });
});

describe("upgrade simulation: Phase 7 database → Phase 8", () => {
  it("applies migration 0007 to a 0.8.0-shaped database, rows intact, history not re-delivered", async () => {
    const testUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!testUrl) throw new Error("Set TEST_DATABASE_URL to a Postgres connection string.");
    const { Pool: PgPool } = await import("pg");
    const admin = new PgPool({ connectionString: testUrl });
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'relay_test_phase8_upgrade'");
    if (!exists.rowCount) await admin.query("CREATE DATABASE relay_test_phase8_upgrade");
    await admin.end();
    const url = new URL(testUrl);
    url.pathname = "/relay_test_phase8_upgrade";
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
      for (const entry of journal.entries.filter((e) => e.idx <= 6)) {
        const sqlText = readFileSync(join(drizzleDir, `${entry.tag}.sql`), "utf8");
        for (const statement of sqlText.split("--> statement-breakpoint").map((x) => x.trim()).filter(Boolean)) {
          await scratch.query(statement);
        }
        await scratch.query(`INSERT INTO "__relay_migrations" (name) VALUES ($1)`, [entry.tag]);
      }
      // Seed 0.8.0-shaped rows: a delegated task already done, one open.
      await scratch.query(
        `INSERT INTO agents (id, label, trust_tier) VALUES ('hermes','Hermes',1), ('muse','Muse',3), ('claude','Claude',2)`,
      );
      await scratch.query(
        `INSERT INTO tasks (id, title, instructions, status, created_by_agent_id, assignee_agent_id, result_summary, result_by_agent_id, completed_at)
         VALUES ('tsk_done','Old delegated task','do it','done','muse','claude','done summary','claude',now()),
                ('tsk_open','Old open task','do it too','open','muse','hermes',NULL,NULL,NULL)`,
      );

      await runMigrations(scratch);

      const agents = await scratch.query(
        `SELECT id, capabilities, capabilities_updated_at FROM agents ORDER BY id`,
      );
      for (const row of agents.rows) {
        expect(row.capabilities).toEqual([]);
        expect(row.capabilities_updated_at).toBeNull();
      }
      const tasks = await scratch.query(
        `SELECT id, claimed_at, result_delivered_to_creator_at FROM tasks ORDER BY id`,
      );
      expect(tasks.rows).toHaveLength(2);
      const doneRow = tasks.rows.find((r: any) => r.id === "tsk_done");
      // Backfilled: pre-Phase-8 results count as already delivered.
      expect(doneRow.result_delivered_to_creator_at).not.toBeNull();
      expect(doneRow.claimed_at).toBeNull();

      // The upgraded database works through the Hub.
      const hub = new Hub(createDb(scratch), cfg, () => {});
      const ci = await hub.checkIn({ agentId: "muse", agentLabel: "Muse" }, { status: "idle" });
      expect(ci.protocol_version).toBe("0.11.0");
      expect(ci.delegated_results).toEqual([]);
      const status = await hub.getTaskFor({ agentId: "muse", agentLabel: "Muse" }, "tsk_open");
      expect(status.status).toBe("open");
      await expect(
        hub.createTask(
          { agentId: "muse", agentLabel: "Muse" },
          { title: "old open task", instructions: "duplicate", assigneeAgentId: "hermes" },
        ),
      ).rejects.toMatchObject({ code: "duplicate_task" });
      const routed = await hub.createTask(
        { agentId: "muse", agentLabel: "Muse" },
        { title: "Needs gmail", instructions: "mail", requiredCapability: "gmail" },
      ).catch((e) => e);
      expect(routed.code).toBe("no_capable_agent");
    } finally {
      await scratch.end();
    }
  });
});
