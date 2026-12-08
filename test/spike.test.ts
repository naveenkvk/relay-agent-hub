import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server.js";
import type { RelayConfig } from "../src/config.js";

/**
 * End-to-end spike proof, run against the real server over HTTP:
 * discovery → DCR → consent → PKCE token exchange → MCP check_in →
 * post_result → check_in again (task gone) → refresh rotation.
 * This is the Phase 0 gate, automated: any MCP client that can do this
 * flow can join Relay.
 */

const PORT = 34567;
const BASE = `http://127.0.0.1:${PORT}`;
const REDIRECT = "http://127.0.0.1:9999/callback";
const cfg: RelayConfig = { publicUrl: BASE, port: PORT, ownerPassword: "test-owner-password" };

let app: FastifyInstance;
let clientId: string;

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
  return res;
}

async function getTokens(agentLabel: string) {
  const { verifier, challenge } = pkce();
  const code = await getAuthCode(challenge, agentLabel);
  const res = await exchangeCode(code, verifier);
  expect(res.status).toBe(200);
  return (await res.json()) as { access_token: string; refresh_token: string };
}

beforeAll(async () => {
  ({ app } = await buildApp(cfg));
  await app.listen({ port: PORT, host: "127.0.0.1" });
}, 30_000);

afterAll(async () => {
  await app.close();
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
        client_name: "spike-test-agent",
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

describe("MCP loop", () => {
  it("401s without a token and advertises resource metadata", async () => {
    const res = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("oauth-protected-resource");
  });

  it("check_in delivers the spike task, post_result closes it", async () => {
    const tokens = await getTokens("claude-test");
    const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
    });
    const client = new Client({ name: "spike-test", version: "0.1.0" });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toContain("check_in");
      expect(names).toContain("post_result");

      const first = await client.callTool({ name: "check_in", arguments: { status: "idle" } });
      const firstOut = first.structuredContent as { tasks: { id: string }[]; protocol_version: string };
      expect(firstOut.protocol_version).toBe("0.1.0");
      expect(firstOut.tasks.map((t) => t.id)).toEqual(["tsk_spike_1"]);

      const posted = await client.callTool({
        name: "post_result",
        arguments: { task_id: "tsk_spike_1", summary: "claude-test: I can call MCP tools on a schedule." },
      });
      expect((posted.structuredContent as { ok: boolean }).ok).toBe(true);

      const second = await client.callTool({ name: "check_in", arguments: { status: "idle" } });
      const secondOut = second.structuredContent as { tasks: unknown[] };
      expect(secondOut.tasks).toEqual([]);
    } finally {
      await client.close();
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

describe("spike status page", () => {
  it("requires the owner password and then shows the evidence", async () => {
    const anon = await fetch(`${BASE}/spike/status`);
    expect(anon.status).toBe(401);
    const res = await fetch(`${BASE}/spike/status`, {
      headers: { Authorization: `Basic ${Buffer.from(`owner:${cfg.ownerPassword}`).toString("base64")}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("claude-test");
    expect(html).toContain("tsk_spike_1");
  });
});
