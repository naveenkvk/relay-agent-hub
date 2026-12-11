import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";

import { buildApp } from "../src/server.js";
import type { RelayConfig } from "../src/config.js";

/**
 * Phase 4 end-to-end proof, run against the real server over HTTP:
 * the boss lease (claim / held / renew / failover with the goal brief),
 * the boss-only roster with staleness, delegation hop limits, the plan
 * gate, the read-only REST boss endpoint, and the backup/restore scripts
 * — all against a real Postgres. Config leaves the Phase 4 knobs unset so
 * the documented defaults apply (boss lease 10 min, MAX_HOPS 4, plan gate
 * threshold 3).
 *
 * Database: TEST_DATABASE_URL (or DATABASE_URL), same setup as the earlier
 * suites. This suite uses its own database (relay_test_phase4).
 */

const PORT = 34597;
const HOOK_PORT = 34598;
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
let dbUrl: string;
let clientId: string;
let hookServer: Server;
const webhookEvents: { event: string; boss?: { failover?: boolean }; plan_gate?: { goal_id?: string } }[] = [];
/** Set by the hop-chain test; the backup test asserts this row survives a round trip. */
let knownTaskId = "";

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
  const client = new Client({ name: "phase4-test", version: "0.8.0" });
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

/** Raise an approval as `client` and have the owner approve it in the PWA. */
async function approvedPlan(client: Client, payload: string): Promise<string> {
  const asked = await call(client, "ask_owner", {
    kind: "approval",
    prompt: "Approve this plan?",
    action_payload: payload,
  });
  expect(asked.isError).toBeFalsy();
  const id = asked.structured!.id as string;
  await ownerDecide(id, "approved");
  return id;
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { env }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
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
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'relay_test_phase4'");
  if (!exists.rowCount) await admin.query("CREATE DATABASE relay_test_phase4");
  await admin.end();
  url.pathname = "/relay_test_phase4";
  dbUrl = url.toString();
  pool = new PgPool({ connectionString: dbUrl });
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  ({ app, ownerApp } = await buildApp(cfg, { pool }));
  await app.listen({ port: PORT, host: "127.0.0.1" });
  await ownerApp.listen({ port: OWNER_PORT, host: "127.0.0.1" });

  const res = await fetch(`${BASE}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "phase4-test-agent",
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

describe("boss tool surface", () => {
  it("exposes boss_status (read) and boss_claim (write) at protocol 0.10.0, and check_in carries the boss field", async () => {
    const muse = await mcpClient((await getTokens("Muse")).access_token);
    try {
      const tools = await muse.listTools();
      const byName = new Map(tools.tools.map((t) => [t.name, t]));
      expect(byName.get("boss_status")!.annotations?.readOnlyHint).toBe(true);
      expect(byName.get("boss_claim")!.annotations?.readOnlyHint).toBe(false);

      const probe = await call(muse, "check_in", { status: "idle" });
      expect((probe.structured as { protocol_version: string }).protocol_version).toBe("0.10.0");
      const boss = (probe.structured as { boss: Record<string, unknown> }).boss;
      expect(boss.holder_agent_id).toBeNull();
      expect(boss.you_are_boss).toBe(false);
      // No roster for a non-boss caller.
      expect((probe.structured as { agents?: unknown }).agents).toBeUndefined();

      const status = await call(muse, "boss_status", {});
      expect(status.isError).toBeFalsy();
      expect(status.structured!.holder_agent_id).toBeNull();
      expect(status.structured!.goal_brief).toBeNull();
    } finally {
      await muse.close();
    }
  });
});

describe("boss lease (TK-5)", () => {
  it("claim → held for others → renewal extends → failover hands over the goal brief", async () => {
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    const dots = await mcpClient((await getTokens("Dots")).access_token);
    try {
      // Muse (the primary boss) claims, storing the goal brief.
      const claim1 = await call(Muse, "boss_claim", { goal_brief: "Ship the Alaska itinerary v2" });
      expect(claim1.isError).toBeFalsy();
      expect(claim1.structured!.holder_agent_id).toBe("muse");
      expect(claim1.structured!.failover).toBe(false);
      expect(claim1.structured!.goal_brief).toBe("Ship the Alaska itinerary v2");
      const expiry1 = claim1.structured!.lease_expires_at as string;
      expect(new Date(expiry1).getTime()).toBeGreaterThan(Date.now());

      // check_in shows the holder to everyone, and you_are_boss only to Muse.
      const dotsIn = await call(dots, "check_in", { status: "idle" });
      expect((dotsIn.structured as { boss: Record<string, unknown> }).boss.holder_agent_id).toBe("muse");
      expect((dotsIn.structured as { boss: Record<string, unknown> }).boss.you_are_boss).toBe(false);
      const claudeIn = await call(Muse, "check_in", { status: "working" });
      expect((claudeIn.structured as { boss: Record<string, unknown> }).boss.you_are_boss).toBe(true);

      // Another agent cannot take a live lease; the brief stays readable.
      const blocked = await call(dots, "boss_claim", {});
      expect(blocked.isError).toBe(true);
      expect(blocked.errorCode).toBe("boss_held");
      const status = await call(dots, "boss_status", {});
      expect(status.structured!.holder_agent_id).toBe("muse");
      expect(status.structured!.goal_brief).toBe("Ship the Alaska itinerary v2");

      // The holder renews: expiry moves out, and the brief can be updated.
      await new Promise((r) => setTimeout(r, 30));
      const claim2 = await call(Muse, "boss_claim", { goal_brief: "Ship the Alaska itinerary v2 — hotels next" });
      expect(claim2.isError).toBeFalsy();
      expect(claim2.structured!.failover).toBe(false);
      expect(new Date(claim2.structured!.lease_expires_at as string).getTime()).toBeGreaterThan(new Date(expiry1).getTime());
      expect(claim2.structured!.goal_brief).toContain("hotels next");

      // Failover: the lease lapses (forced here; in life Muse stops
      // renewing) and Dots claims — inheriting the previous brief.
      await pool.query("UPDATE boss_lease SET lease_expires_at = now() - interval '1 minute' WHERE id = 1");
      const takeover = await call(dots, "boss_claim", {});
      expect(takeover.isError).toBeFalsy();
      expect(takeover.structured!.holder_agent_id).toBe("dots");
      expect(takeover.structured!.failover).toBe(true);
      expect(takeover.structured!.previous_holder_agent_id).toBe("muse");
      expect(takeover.structured!.previous_goal_brief).toContain("hotels next");
      // No new brief passed → the stored brief carries over.
      expect(takeover.structured!.goal_brief).toContain("hotels next");

      const after = await call(Muse, "check_in", { status: "idle" });
      expect((after.structured as { boss: Record<string, unknown> }).boss.holder_agent_id).toBe("dots");
      expect((after.structured as { boss: Record<string, unknown> }).boss.you_are_boss).toBe(false);

      // The failover claim fired the boss.claimed webhook with the flag set.
      await waitFor(
        () => webhookEvents.some((e) => e.event === "boss.claimed" && e.boss?.failover === true),
        "boss.claimed webhook with failover",
      );
    } finally {
      await Muse.close();
      await dots.close();
    }
  });
});

describe("agent roster (boss-only, AG-1)", () => {
  it("the boss's check_in lists agents with wake modes and staleness; a non-boss gets no roster", async () => {
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    const dots = await mcpClient((await getTokens("Dots")).access_token);
    try {
      // Dots holds the lease from the previous test.
      const bossIn = await call(dots, "check_in", { status: "idle" });
      const roster = (bossIn.structured as { agents?: Record<string, unknown>[] }).agents;
      expect(roster).toBeTruthy();
      const byId = new Map(roster!.map((r) => [r.agent_id as string, r]));
      expect(byId.get("muse")!.wake_mode).toBe("scheduled");
      expect(byId.get("muse")!.expected_cadence_minutes).toBe(30);
      expect(byId.get("muse")!.stale).toBe(false);
      expect(byId.get("dots")!.wake_mode).toBe("scheduled");
      expect(byId.get("dots")!.expected_cadence_minutes).toBeNull();
      expect(byId.get("dots")!.stale).toBe(false);

      // A non-boss check_in omits the field entirely.
      const plainIn = await call(Muse, "check_in", { status: "idle" });
      expect((plainIn.structured as { agents?: unknown }).agents).toBeUndefined();

      // Muse goes quiet for over 2× its 30-minute cadence → stale for the
      // boss; Dots, with no cadence expectation, can never be stale.
      await pool.query("UPDATE agents SET last_checkin_at = now() - interval '61 minutes' WHERE id = 'muse'");
      const bossIn2 = await call(dots, "check_in", { status: "idle" });
      const roster2 = (bossIn2.structured as { agents: Record<string, unknown>[] }).agents;
      const byId2 = new Map(roster2.map((r) => [r.agent_id as string, r]));
      expect(byId2.get("muse")!.stale).toBe(true);
      expect(byId2.get("dots")!.stale).toBe(false);

      // The owner's status page shows the same roster.
      const page = await fetch(`${OWNER_BASE}/spike/status`, { headers: OWNER_AUTH });
      const html = await page.text();
      expect(html).toContain("Agent roster");
      expect(html).toContain("dots");
      expect(html).toContain("STALE");
    } finally {
      await Muse.close();
      await dots.close();
    }
  });
});

describe("delegation chains and hop limits (TK-4, TK-10)", () => {
  it("computes hop_count server-side, refuses past MAX_HOPS, and errors on an unknown parent", async () => {
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    try {
      const root = await call(Muse, "create_task", { title: "Root goal task", instructions: "Coordinate the chain." });
      expect(root.isError).toBeFalsy();
      expect(root.structured!.hop_count).toBe(0);
      expect(root.structured!.parent_task_id).toBeNull();
      expect(root.structured!.goal_id).toBeNull();
      knownTaskId = root.structured!.id as string;

      let parentId = knownTaskId;
      for (let hop = 1; hop <= 4; hop++) {
        const child = await call(Muse, "create_task", {
          title: `Chain hop ${hop}`,
          instructions: `One level deeper (hop ${hop}).`,
          parent_task_id: parentId,
        });
        expect(child.isError).toBeFalsy();
        expect(child.structured!.hop_count).toBe(hop);
        expect(child.structured!.parent_task_id).toBe(parentId);
        parentId = child.structured!.id as string;
      }

      // Hop 5 would exceed MAX_HOPS (default 4).
      const tooDeep = await call(Muse, "create_task", {
        title: "One hop too far",
        instructions: "This must be refused.",
        parent_task_id: parentId,
      });
      expect(tooDeep.isError).toBe(true);
      expect(tooDeep.errorCode).toBe("hop_limit_exceeded");

      const orphan = await call(Muse, "create_task", {
        title: "Orphan",
        instructions: "Parent does not exist.",
        parent_task_id: "tsk_does_not_exist",
      });
      expect(orphan.isError).toBe(true);
      expect(orphan.errorCode).toBe("task_parent_not_found");
    } finally {
      await Muse.close();
    }
  });
});

describe("plan gate (TK-6)", () => {
  it("fans out to the threshold, then requires an owner-approved plan naming the goal, from the same agent", async () => {
    const Muse = await mcpClient((await getTokens("Muse")).access_token);
    const dots = await mcpClient((await getTokens("Dots")).access_token);
    const goal = "goal-gate";
    try {
      // Three tasks (the default threshold) fan out freely.
      for (let i = 1; i <= 3; i++) {
        const t = await call(Muse, "create_task", {
          title: `Gated task ${i}`,
          instructions: `Part of the gated goal (${i}).`,
          goal_id: goal,
        });
        expect(t.isError).toBeFalsy();
        expect(t.structured!.goal_id).toBe(goal);
      }

      // The fourth hits the gate — and the webhook says so.
      const blocked = await call(Muse, "create_task", {
        title: "Gated task 4",
        instructions: "Needs a plan first.",
        goal_id: goal,
      });
      expect(blocked.isError).toBe(true);
      expect(blocked.errorCode).toBe("plan_gate_required");
      await waitFor(
        () => webhookEvents.some((e) => e.event === "plan_gate.required" && e.plan_gate?.goal_id === goal),
        "plan_gate.required webhook",
      );

      // An approved plan for a DIFFERENT goal does not unlock this one.
      const otherPlan = await approvedPlan(Muse, "PLAN for goal some-other-goal: unrelated work");
      const stillBlocked = await call(Muse, "create_task", {
        title: "Gated task 4",
        instructions: "Wrong plan.",
        goal_id: goal,
        plan_approval_id: otherPlan,
      });
      expect(stillBlocked.errorCode).toBe("plan_gate_required");

      // The right plan, approved by the owner, unlocks creation — and keeps
      // covering further tasks for the goal while it stays approved.
      const plan = await approvedPlan(Muse, `PLAN for goal ${goal}: research, draft, review, ship`);
      const fourth = await call(Muse, "create_task", {
        title: "Gated task 4",
        instructions: "Covered by the plan.",
        goal_id: goal,
        plan_approval_id: plan,
      });
      expect(fourth.isError).toBeFalsy();
      const fifth = await call(Muse, "create_task", {
        title: "Gated task 5",
        instructions: "Also covered by the same plan.",
        goal_id: goal,
        plan_approval_id: plan,
      });
      expect(fifth.isError).toBeFalsy();

      // The approval must be the creating agent's own: Dots' approved plan
      // for a fresh goal does not unlock Muse's creation under it.
      const goal2 = "goal-agent";
      for (let i = 1; i <= 3; i++) {
        const t = await call(Muse, "create_task", {
          title: `Agent-gate task ${i}`,
          instructions: `Fill the gate (${i}).`,
          goal_id: goal2,
        });
        expect(t.isError).toBeFalsy();
      }
      const dotsPlan = await approvedPlan(dots, `PLAN for goal ${goal2}: dots leads this one`);
      const wrongAgent = await call(Muse, "create_task", {
        title: "Agent-gate task 4",
        instructions: "Muse borrowing Dots' plan.",
        goal_id: goal2,
        plan_approval_id: dotsPlan,
      });
      expect(wrongAgent.errorCode).toBe("plan_gate_required");
      const dotsOwn = await call(dots, "create_task", {
        title: "Agent-gate task 4",
        instructions: "Dots using its own plan.",
        goal_id: goal2,
        plan_approval_id: dotsPlan,
      });
      expect(dotsOwn.isError).toBeFalsy();
    } finally {
      await Muse.close();
      await dots.close();
    }
  });
});

describe("Hermes REST boss view", () => {
  it("401s without the bearer token, and reports the live holder with it", async () => {
    const noToken = await fetch(`${BASE}/api/boss`);
    expect(noToken.status).toBe(401);

    const res = await fetch(`${BASE}/api/boss`, { headers: REST_AUTH });
    expect(res.status).toBe(200);
    const body = await res.json();
    // Dots holds the lease (failover test above); Hermes is not the boss.
    expect(body.holder_agent_id).toBe("dots");
    expect(body.you_are_boss).toBe(false);
    expect(body.goal_brief).toContain("hotels next");
  });
});

describe("backup and restore scripts", () => {
  it("dumps the database, refuses a restore without --yes, restores into a scratch DB, and prunes", async () => {
    const backupDir = mkdtempSync(join(tmpdir(), "relay-backup-"));
    const scriptsDir = fileURLToPath(new URL("../scripts", import.meta.url));
    const env = { ...process.env, DATABASE_URL: dbUrl, BACKUP_DIR: backupDir, BACKUP_KEEP: "14" };

    const out = await run("sh", [join(scriptsDir, "backup.sh")], env);
    expect(out.stdout).toContain("backup written:");
    const dumps = readdirSync(backupDir).filter((f) => /^relay-.*\.sql\.gz$/.test(f));
    expect(dumps).toHaveLength(1);
    const dumpPath = join(backupDir, dumps[0]);

    // Restore without --yes is refused, loudly.
    const scratchUrl = new URL(dbUrl);
    scratchUrl.pathname = "/relay_test_phase4_restore";
    await expect(
      run("sh", [join(scriptsDir, "restore.sh"), dumpPath], { ...process.env, DATABASE_URL: scratchUrl.toString() }),
    ).rejects.toMatchObject({ stderr: expect.stringContaining("REFUSING") });

    // Create the scratch database and restore into it.
    const { Pool: PgPool } = await import("pg");
    const admin = new PgPool({ connectionString: process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL });
    await admin.query("DROP DATABASE IF EXISTS relay_test_phase4_restore");
    await admin.query("CREATE DATABASE relay_test_phase4_restore");
    await admin.end();
    const restored = await run("sh", [join(scriptsDir, "restore.sh"), dumpPath, "--yes"], {
      ...process.env,
      DATABASE_URL: scratchUrl.toString(),
    });
    expect(restored.stdout).toContain("restore complete.");

    const scratch = new PgPool({ connectionString: scratchUrl.toString() });
    try {
      const { rows } = await scratch.query("SELECT title FROM tasks WHERE id = $1", [knownTaskId]);
      expect(rows).toHaveLength(1);
      expect(rows[0].title).toBe("Root goal task");
      const lease = await scratch.query("SELECT holder_agent_id FROM boss_lease WHERE id = 1");
      expect(lease.rows[0].holder_agent_id).toBe("dots");
    } finally {
      await scratch.end();
    }

    // Pruning: two backdated fakes + a fresh run with BACKUP_KEEP=2 leaves 2.
    // (Dump filenames have one-second resolution, so wait a beat to give
    // the second dump a distinct timestamp from the first.)
    await new Promise((r) => setTimeout(r, 1100));
    const old = new Date(Date.now() - 86_400_000);
    for (const name of ["relay-20000101T000000Z.sql.gz", "relay-20000102T000000Z.sql.gz"]) {
      writeFileSync(join(backupDir, name), "fake");
      utimesSync(join(backupDir, name), old, old);
    }
    await run("sh", [join(scriptsDir, "backup.sh")], { ...env, BACKUP_KEEP: "2" });
    const remaining = readdirSync(backupDir).filter((f) => /^relay-.*\.sql\.gz$/.test(f));
    expect(remaining).toHaveLength(2);
    expect(remaining.some((f) => f.startsWith("relay-2000"))).toBe(false);
  }, 60_000);
});
