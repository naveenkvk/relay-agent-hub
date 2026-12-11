import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { generateVAPIDKeys } from "web-push";

import { buildApp } from "../src/server.js";
import { makeOwnerSessionToken } from "../src/owner.js";
import type { RelayConfig } from "../src/config.js";
import type { PushSendFn } from "../src/push.js";

/**
 * Phase 2 end-to-end proof, run against the real server over HTTP:
 * ask_owner over MCP and REST → the owner's PWA queue → approve / deny /
 * answer → the answer delivered exactly once at the agent's next check-in,
 * with the AP-6 payload binding intact. Push is exercised through an
 * injected fake sender — no real push service is ever contacted.
 *
 * Database: TEST_DATABASE_URL (or DATABASE_URL) pointing at a real Postgres,
 * same setup as the Phase 1 suite. This suite uses its own database
 * (relay_test_phase2, created if needed) so both suites can run in parallel
 * against one Postgres without dropping each other's schema.
 */

const PORT = 34577;
const HOOK_PORT = 34578;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER_PORT = PORT + 200;
const OWNER_BASE = `http://127.0.0.1:${OWNER_PORT}`;
const REDIRECT = "http://127.0.0.1:9999/callback";
const HERMES_TOKEN = "test-hermes-token";
const VAPID = generateVAPIDKeys();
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
  vapidPublicKey: VAPID.publicKey,
  vapidPrivateKey: VAPID.privateKey,
  vapidSubject: "mailto:owner@example.com",
};

const OWNER_AUTH = {
  Authorization: `Basic ${Buffer.from(`owner:${cfg.ownerPassword}`).toString("base64")}`,
};

let app: FastifyInstance;
let ownerApp: FastifyInstance;
let pool: Pool;
let clientId: string;
let hookServer: Server;
const webhookEvents: { event: string; approval?: { id: string }; task?: { id: string } }[] = [];

// Fake push sender: records deliveries; the "dead" endpoint answers 410.
const pushCalls: { endpoint: string; payload: string }[] = [];
const fakeSender: PushSendFn = async (sub, payload) => {
  if (sub.endpoint.includes("dead")) {
    throw Object.assign(new Error("subscription gone"), { statusCode: 410 });
  }
  pushCalls.push({ endpoint: sub.endpoint, payload });
};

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
  const client = new Client({ name: "phase2-test", version: "0.4.0" });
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

type Answer = { approval_id: string; decision: string; note?: string; action_payload?: string };

async function checkInAnswers(client: Client): Promise<Answer[]> {
  const out = await call(client, "check_in", { status: "idle" });
  expect(out.isError).toBeFalsy();
  return (out.structured as { answers: Answer[] }).answers;
}

async function waitFor(pred: () => boolean | Promise<boolean>, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

async function ownerDecide(id: string, decision: "approved" | "denied", note?: string): Promise<void> {
  const res = await fetch(`${OWNER_BASE}/owner/decide`, {
    method: "POST",
    headers: { ...OWNER_AUTH, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ id, decision, ...(note ? { note } : {}) }),
    redirect: "manual",
  });
  expect(res.status).toBe(303);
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
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'relay_test_phase2'");
  if (!exists.rowCount) await admin.query("CREATE DATABASE relay_test_phase2");
  await admin.end();
  url.pathname = "/relay_test_phase2";
  pool = new PgPool({ connectionString: url.toString() });
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  ({ app, ownerApp } = await buildApp(cfg, { pool, pushSender: fakeSender }));
  await app.listen({ port: PORT, host: "127.0.0.1" });
  await ownerApp.listen({ port: OWNER_PORT, host: "127.0.0.1" });

  const res = await fetch(`${BASE}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "phase2-test-agent",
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

describe("ask_owner over MCP", () => {
  it("is exposed as a write tool, and check_in speaks protocol 0.10.0", async () => {
    const client = await mcpClient((await getTokens("agent-a")).access_token);
    try {
      const tools = await client.listTools();
      const ask = tools.tools.find((t) => t.name === "ask_owner");
      expect(ask, "ask_owner").toBeTruthy();
      expect(ask!.annotations?.readOnlyHint).toBe(false);
      const probe = await call(client, "check_in", { status: "idle" });
      expect((probe.structured as { protocol_version: string }).protocol_version).toBe("0.10.0");
    } finally {
      await client.close();
    }
  });

  it("approval lifecycle: ask → owner page → approve → answer once, payload verbatim", async () => {
    const a = await mcpClient((await getTokens("agent-a")).access_token);
    const b = await mcpClient((await getTokens("agent-b")).access_token);
    const payload = "EMAIL to team@example.com — subject: Launch — body: We ship on Friday.";
    try {
      const asked = await call(a, "ask_owner", {
        kind: "approval",
        prompt: "Send the launch email?",
        context: "Draft is final; marketing signed off.",
        action_payload: payload,
      });
      expect(asked.isError).toBeFalsy();
      const approval = asked.structured!;
      const id = approval.id as string;
      expect(id).toMatch(/^apr_/);
      expect(approval.status).toBe("pending");
      expect(approval.action_hash).toBe(createHash("sha256").update(payload, "utf8").digest("hex"));
      expect(approval.action_payload).toBe(payload);

      // The owner page is behind the owner password and shows the exact payload.
      const anon = await fetch(`${OWNER_BASE}/owner`);
      expect(anon.status).toBe(401);
      const wrong = await fetch(`${OWNER_BASE}/owner`, {
        headers: { Authorization: `Basic ${Buffer.from("owner:nope").toString("base64")}` },
      });
      expect(wrong.status).toBe(401);
      const page = await fetch(`${OWNER_BASE}/owner`, { headers: OWNER_AUTH });
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain("Send the launch email?");
      expect(html).toContain("We ship on Friday.");
      expect(html).toContain("sha256");

      // Status page shows the pending item too.
      const status = await fetch(`${OWNER_BASE}/spike/status`, { headers: OWNER_AUTH });
      expect(await status.text()).toContain("Send the launch email?");

      await ownerDecide(id, "approved", "Ship it");

      // Another agent never receives the answer.
      expect(await checkInAnswers(b)).toEqual([]);

      // The asking agent gets it exactly once, payload verbatim (AP-6).
      const answers = await checkInAnswers(a);
      expect(answers).toHaveLength(1);
      expect(answers[0].approval_id).toBe(id);
      expect(answers[0].decision).toBe("approved");
      expect(answers[0].note).toBe("Ship it");
      expect(answers[0].action_payload).toBe(payload);
      expect(await checkInAnswers(a)).toEqual([]);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("deny path: the answer carries the denial and no payload", async () => {
    const a = await mcpClient((await getTokens("agent-a")).access_token);
    try {
      const asked = await call(a, "ask_owner", {
        kind: "approval",
        prompt: "Delete the staging database?",
        action_payload: "dropdb staging",
      });
      const id = asked.structured!.id as string;
      await ownerDecide(id, "denied", "Too risky");
      const answers = await checkInAnswers(a);
      const mine = answers.find((x) => x.approval_id === id);
      expect(mine?.decision).toBe("denied");
      expect(mine?.note).toBe("Too risky");
      expect(mine?.action_payload).toBeUndefined();
    } finally {
      await a.close();
    }
  });

  it("question path: owner picks an option and adds a note", async () => {
    const c = await mcpClient((await getTokens("agent-c")).access_token);
    try {
      const asked = await call(c, "ask_owner", {
        kind: "question",
        prompt: "Which color for the banner?",
        options: ["Red", "Blue"],
        default_option: "Blue",
      });
      const id = asked.structured!.id as string;
      expect(asked.structured!.status).toBe("pending");

      const page = await fetch(`${OWNER_BASE}/owner`, { headers: OWNER_AUTH });
      const html = await page.text();
      expect(html).toContain("Which color for the banner?");
      expect(html).toContain("Red");
      expect(html).toContain("Blue (default)");

      const res = await fetch(`${OWNER_BASE}/owner/answer`, {
        method: "POST",
        headers: { ...OWNER_AUTH, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ id, choice: "Red", note: "matches the logo" }),
        redirect: "manual",
      });
      expect(res.status).toBe(303);

      const answers = await checkInAnswers(c);
      const mine = answers.find((x) => x.approval_id === id);
      expect(mine?.decision).toBe("answered");
      expect(mine?.note).toContain("Red");
      expect(mine?.note).toContain("matches the logo");
      // Delivered once.
      expect((await checkInAnswers(c)).find((x) => x.approval_id === id)).toBeUndefined();
    } finally {
      await c.close();
    }
  });

  it("expiry resolves to deny (AP-4) and is delivered once", async () => {
    const a = await mcpClient((await getTokens("agent-a")).access_token);
    try {
      const asked = await call(a, "ask_owner", {
        kind: "approval",
        prompt: "Book the flight?",
        action_payload: "book flight UA123",
      });
      const id = asked.structured!.id as string;
      await pool.query("UPDATE approvals SET expires_at = $1 WHERE id = $2", [new Date(Date.now() - 1000), id]);

      const answers = await checkInAnswers(a);
      const mine = answers.find((x) => x.approval_id === id);
      expect(mine?.decision).toBe("denied");
      expect(mine?.note).toContain("expired");
      expect((await checkInAnswers(a)).find((x) => x.approval_id === id)).toBeUndefined();

      const { rows } = await pool.query("SELECT status FROM approvals WHERE id = $1", [id]);
      expect(rows[0].status).toBe("expired");
    } finally {
      await a.close();
    }
  });

  it("a changed payload is a different approval (AP-6, no amend path)", async () => {
    const a = await mcpClient((await getTokens("agent-a")).access_token);
    try {
      const one = await call(a, "ask_owner", { kind: "approval", prompt: "Run it?", action_payload: "run --fast" });
      const two = await call(a, "ask_owner", { kind: "approval", prompt: "Run it?", action_payload: "run --slow" });
      expect(two.structured!.id).not.toBe(one.structured!.id);
      expect(two.structured!.action_hash).not.toBe(one.structured!.action_hash);
      // Clean up: deny both and consume the answers.
      await ownerDecide(one.structured!.id as string, "denied");
      await ownerDecide(two.structured!.id as string, "denied");
      await checkInAnswers(a);
    } finally {
      await a.close();
    }
  });
});

describe("Hermes REST approvals", () => {
  const auth = { Authorization: `Bearer ${HERMES_TOKEN}`, "Content-Type": "application/json" };

  it("401s /api/ask without the token and with a wrong token", async () => {
    const noToken = await fetch(`${BASE}/api/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "question", prompt: "hi" }),
    });
    expect(noToken.status).toBe(401);
    const wrong = await fetch(`${BASE}/api/ask`, {
      method: "POST",
      headers: { Authorization: "Bearer nope", "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "question", prompt: "hi" }),
    });
    expect(wrong.status).toBe(401);
  });

  it("rejects a malformed ask with 400", async () => {
    const res = await fetch(`${BASE}/api/ask`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ kind: "maybe", prompt: "hi" }),
    });
    expect(res.status).toBe(400);
    const noPrompt = await fetch(`${BASE}/api/ask`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ kind: "question" }),
    });
    expect(noPrompt.status).toBe(400);
  });

  it("ask → owner approves → the answer arrives in the REST check-in", async () => {
    const payload = "restart the worker process";
    const asked = await fetch(`${BASE}/api/ask`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ kind: "approval", prompt: "Restart the worker?", action_payload: payload }),
    });
    expect(asked.status).toBe(201);
    const approval = await asked.json();
    expect(approval.status).toBe("pending");
    expect(approval.agent_id).toBe("hermes");
    expect(approval.action_hash).toBe(createHash("sha256").update(payload, "utf8").digest("hex"));

    await ownerDecide(approval.id, "approved");

    const checkIn = await fetch(`${BASE}/api/check-in`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ status: "idle" }),
    });
    expect(checkIn.status).toBe(200);
    const ci = await checkIn.json();
    expect(ci.protocol_version).toBe("0.10.0");
    const mine = (ci.answers as Answer[]).find((x) => x.approval_id === approval.id);
    expect(mine?.decision).toBe("approved");
    expect(mine?.action_payload).toBe(payload);

    const again = await fetch(`${BASE}/api/check-in`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ status: "idle" }),
    });
    const ci2 = await again.json();
    expect((ci2.answers as Answer[]).find((x) => x.approval_id === approval.id)).toBeUndefined();
  });
});

describe("owner PWA surface", () => {
  it("serves manifest, service worker and icons behind owner auth", async () => {
    const anonManifest = await fetch(`${OWNER_BASE}/owner/manifest.webmanifest`);
    expect(anonManifest.status).toBe(401);

    const manifest = await fetch(`${OWNER_BASE}/owner/manifest.webmanifest`, { headers: OWNER_AUTH });
    expect(manifest.status).toBe(200);
    const m = await manifest.json();
    expect(m.short_name).toBe("Relay");
    expect(m.display).toBe("standalone");
    // The canonical page URL is /owner/ — the service worker's scope.
    expect(m.start_url).toBe("/owner/");
    expect(m.scope).toBe("/owner/");
    expect(m.icons.map((i: { sizes: string }) => i.sizes)).toContain("512x512");

    const sw = await fetch(`${OWNER_BASE}/owner/sw.js`, { headers: OWNER_AUTH });
    expect(sw.status).toBe(200);
    expect(await sw.text()).toContain('addEventListener("push"');

    const iconRes = await fetch(`${OWNER_BASE}/owner/icon-192.png`, { headers: OWNER_AUTH });
    expect(iconRes.status).toBe(200);
    expect(iconRes.headers.get("content-type")).toContain("image/png");
    const bytes = Buffer.from(await iconRes.arrayBuffer());
    expect(bytes.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const key = await fetch(`${OWNER_BASE}/owner/push/key`, { headers: OWNER_AUTH });
    expect(key.status).toBe(200);
    expect((await key.json()).publicKey).toBe(VAPID.publicKey);
  });

  it("canonicalizes /owner to /owner/ so the page is inside the service-worker scope", async () => {
    // Unauthenticated requests still get 401 — never the redirect.
    const anon = await fetch(`${OWNER_BASE}/owner`, { redirect: "manual" });
    expect(anon.status).toBe(401);

    const redirect = await fetch(`${OWNER_BASE}/owner`, { headers: OWNER_AUTH, redirect: "manual" });
    expect(redirect.status).toBe(303);
    expect(redirect.headers.get("location")).toBe("/owner/");

    const page = await fetch(`${OWNER_BASE}/owner/`, { headers: OWNER_AUTH });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const html = await page.text();
    expect(html).toContain("Relay — approvals");
    // The page registers the worker with the explicit scope and the
    // subscribe flow no longer waits on navigator.serviceWorker.ready.
    expect(html).toContain('scope: "/owner/"');
    expect(html).not.toContain("await navigator.serviceWorker.ready");
  });
});

describe("owner session cookie", () => {
  function sessionSetCookie(res: Response): string | undefined {
    const all = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    return all.find((c) => c.startsWith("relay_owner_session="));
  }

  it("issues a persistent session cookie on password auth, then accepts the cookie alone", async () => {
    // A Basic-authenticated page load sets the session cookie (90-day default).
    const page = await fetch(`${OWNER_BASE}/owner/`, { headers: OWNER_AUTH });
    expect(page.status).toBe(200);
    const setCookie = sessionSetCookie(page);
    expect(setCookie, "Set-Cookie for relay_owner_session").toBeTruthy();
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    // W-3.1: the session covers both owner pages on the owner port, so its
    // path is / (it also authenticates /spike/status there).
    expect(setCookie).toContain("Path=/;");
    expect(setCookie).toContain(`Max-Age=${90 * 86_400}`);
    const value = setCookie!.slice("relay_owner_session=".length, setCookie!.indexOf(";"));
    expect(value.split(".")).toHaveLength(2);

    // The cookie alone (no Authorization header) authenticates — this is
    // what a notification click in the home-screen PWA relies on — and a
    // request with a valid cookie is not re-issued one.
    const viaCookie = await fetch(`${OWNER_BASE}/owner/`, {
      headers: { Cookie: `relay_owner_session=${value}` },
    });
    expect(viaCookie.status).toBe(200);
    expect(await viaCookie.text()).toContain("Relay — approvals");
    expect(sessionSetCookie(viaCookie)).toBeUndefined();
  });

  it("rejects a tampered session cookie", async () => {
    const page = await fetch(`${OWNER_BASE}/owner/`, { headers: OWNER_AUTH });
    const setCookie = sessionSetCookie(page)!;
    const value = setCookie.slice("relay_owner_session=".length, setCookie.indexOf(";"));
    const [exp, sig] = value.split(".");
    const flipped = (sig[0] === "A" ? "B" : "A") + sig.slice(1);
    const res = await fetch(`${OWNER_BASE}/owner/`, {
      headers: { Cookie: `relay_owner_session=${exp}.${flipped}` },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("Basic");
  });

  it("rejects an expired session cookie", async () => {
    // Correctly signed (with the password-derived key, as the server does)
    // but with an expiry in the past.
    const expired = makeOwnerSessionToken(cfg, Math.floor(Date.now() / 1000) - 3600);
    const res = await fetch(`${OWNER_BASE}/owner/`, {
      headers: { Cookie: `relay_owner_session=${expired}` },
    });
    expect(res.status).toBe(401);
  });
});

describe("web push (fake sender)", () => {
  it("stores subscriptions, delivers on ask, and prunes a 410", async () => {
    const subscribe = (endpoint: string) =>
      fetch(`${OWNER_BASE}/owner/push/subscribe`, {
        method: "POST",
        headers: { ...OWNER_AUTH, "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint, keys: { p256dh: "p", auth: "a" }, device_label: "test" }),
      });

    const anon = await fetch(`${OWNER_BASE}/owner/push/subscribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: "https://push.example/anon", keys: { p256dh: "p", auth: "a" } }),
    });
    expect(anon.status).toBe(401);

    expect((await subscribe("https://push.example/good")).status).toBe(201);
    expect((await subscribe("https://push.example/dead")).status).toBe(201);
    // Re-subscribing the same endpoint refreshes instead of duplicating.
    expect((await subscribe("https://push.example/good")).status).toBe(201);
    let { rows } = await pool.query("SELECT endpoint FROM push_subscriptions ORDER BY endpoint");
    expect(rows.map((r: { endpoint: string }) => r.endpoint)).toEqual([
      "https://push.example/dead",
      "https://push.example/good",
    ]);

    const a = await mcpClient((await getTokens("agent-a")).access_token);
    try {
      const asked = await call(a, "ask_owner", { kind: "question", prompt: "Push me?" });
      const id = asked.structured!.id as string;

      await waitFor(
        () => pushCalls.some((c) => c.endpoint === "https://push.example/good"),
        "fake push delivery",
      );
      const delivered = pushCalls.find((c) => c.endpoint === "https://push.example/good")!;
      const payload = JSON.parse(delivered.payload) as { approval_id: string; title: string; body: string };
      expect(payload.approval_id).toBe(id);
      expect(payload.title).toContain("Relay");
      expect(payload.body).toContain("Push me?");

      // The 410 subscription is pruned; the good one stays.
      await waitFor(async () => {
        const res = await pool.query("SELECT endpoint FROM push_subscriptions");
        return res.rows.length === 1;
      }, "410 prune");
      ({ rows } = await pool.query("SELECT endpoint FROM push_subscriptions"));
      expect(rows[0].endpoint).toBe("https://push.example/good");

      // Clean up: answer the question and consume the answer.
      const res = await fetch(`${OWNER_BASE}/owner/answer`, {
        method: "POST",
        headers: { ...OWNER_AUTH, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ id, note: "cleaned up" }),
        redirect: "manual",
      });
      expect(res.status).toBe(303);
      await checkInAnswers(a);
    } finally {
      await a.close();
    }
  });
});

describe("approval webhooks", () => {
  it("fires approval.requested and approval.answered", async () => {
    const a = await mcpClient((await getTokens("agent-a")).access_token);
    try {
      const asked = await call(a, "ask_owner", {
        kind: "approval",
        prompt: "Webhook approval?",
        action_payload: "noop",
      });
      const id = asked.structured!.id as string;
      await waitFor(
        () => webhookEvents.some((e) => e.event === "approval.requested" && e.approval?.id === id),
        "approval.requested webhook",
      );
      await ownerDecide(id, "approved");
      await waitFor(
        () => webhookEvents.some((e) => e.event === "approval.answered" && e.approval?.id === id),
        "approval.answered webhook",
      );
      await checkInAnswers(a); // consume the answer
    } finally {
      await a.close();
    }
  });
});
