import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { buildApp } from "../src/server.js";
import { AuthGuard } from "../src/auth-guard.js";
import type { RelayConfig } from "../src/config.js";

/**
 * W-3 security hardening, run against the real server over HTTP:
 * - W-3.1: owner pages live on the owner port only (404 on the public
 *   port), refuse Funnel-marked requests, and require the owner's
 *   Tailscale login when OWNER_TAILSCALE_LOGIN is set.
 * - W-3.3: per-IP attempt limits on /authorize/consent, /owner and
 *   /spike; a global lockout after 20 failed logins an hour that only
 *   the owner clears; every failed try in the audit timeline; constant-time
 *   password compares (wrong password still 401s, right password works).
 *
 * W-3.2 is owner action (new secrets), not code — see docs/W3-SECURITY.md.
 * W-3.4 is the deploy/funnel.sh on/off switch — a shell script, not covered
 * here.
 *
 * Database: TEST_DATABASE_URL (or DATABASE_URL) pointing at a real Postgres,
 * same setup as the Phase 2 suite. This suite uses its own database
 * (relay_test_w3, created if needed) so suites can run in parallel.
 *
 * Rate-limit note: the per-IP buckets are keyed by client IP and shared
 * across every app instance in this file, because every request comes
 * from 127.0.0.1. Tests that need a fresh bucket therefore build their own
 * app instance (separate rate-limit store) on its own ports.
 */

const PORT = 34617;
const OWNER_PORT = 34817;
const HOOK_PORT = 34618;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER_BASE = `http://127.0.0.1:${OWNER_PORT}`;
const REDIRECT = "http://127.0.0.1:9999/callback";
const HERMES_TOKEN = "test-hermes-token";

const OWNER_AUTH = {
  Authorization: `Basic ${Buffer.from("owner:test-owner-password").toString("base64")}`,
};
const WRONG_AUTH = {
  Authorization: `Basic ${Buffer.from("owner:nope").toString("base64")}`,
};

function baseCfg(overrides: Partial<RelayConfig> = {}): RelayConfig {
  return {
    publicUrl: BASE,
    port: PORT,
    ownerPort: OWNER_PORT,
    ownerPassword: "test-owner-password",
    hermesToken: HERMES_TOKEN,
    leaseMs: 30 * 60_000,
    // The per-IP limit is exercised on dedicated apps below; this shared
    // app needs headroom so the lockout sequence is not rate-limited first.
    rateLimitMaxAttempts: 100,
    ...overrides,
  };
}

let pool: Pool;
let app: FastifyInstance;
let ownerApp: FastifyInstance;
let authGuard: AuthGuard;
let clientId: string;

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function registerClient(): Promise<string> {
  const res = await fetch(`${BASE}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "w3-test-agent",
      redirect_uris: [REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(res.status).toBe(201);
  return (await res.json()).client_id as string;
}

async function postConsent(password: string, xff?: string): Promise<number> {
  const { challenge } = pkce();
  const form = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: "xyz",
    scope: "relay",
    code_challenge: challenge,
    agent_label: "w3-agent",
    password,
  });
  const res = await fetch(`${BASE}/authorize/consent`, {
    method: "POST",
    headers: xff ? { "X-Forwarded-For": xff } : {},
    body: form,
    redirect: "manual",
  });
  return res.status;
}

async function auditActions(): Promise<string[]> {
  const res = await fetch(`${OWNER_BASE}/spike/status`, { headers: OWNER_AUTH });
  expect(res.status).toBe(200);
  const html = await res.text();
  return [...html.matchAll(/<td>(auth\.[a-z_]+)<\/td>/g)].map((m) => m[1]);
}

beforeAll(async () => {
  const testUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!testUrl) {
    throw new Error("Set TEST_DATABASE_URL to a Postgres connection string.");
  }
  const { Pool: PgPool } = await import("pg");
  const url = new URL(testUrl);
  const admin = new PgPool({ connectionString: testUrl });
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'relay_test_w3'");
  if (exists.rowCount === 0) {
    await admin.query('CREATE DATABASE relay_test_w3');
  }
  await admin.end();
  url.pathname = "/relay_test_w3";
  pool = new PgPool({ connectionString: url.toString() });
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  ({ app, ownerApp, authGuard } = await buildApp(baseCfg(), { pool }));
  await app.listen({ port: PORT, host: "127.0.0.1" });
  await ownerApp.listen({ port: OWNER_PORT, host: "127.0.0.1" });
  clientId = await registerClient();
}, 60_000);

afterAll(async () => {
  await ownerApp.close();
  await app.close(); // also ends the suite pool via buildApp's onClose hook
});

describe("W-3.1 owner pages off the public port", () => {
  it("answers 404 for /owner and /spike on the public port", async () => {
    for (const path of ["/owner", "/owner/", "/spike/status"]) {
      const res = await fetch(`${BASE}${path}`, { headers: OWNER_AUTH });
      expect(res.status).toBe(404);
    }
  });

  it("serves both pages on the owner port behind owner auth", async () => {
    const anon = await fetch(`${OWNER_BASE}/owner/`);
    expect(anon.status).toBe(401);
    const page = await fetch(`${OWNER_BASE}/owner/`, { headers: OWNER_AUTH });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Relay — approvals");
    const status = await fetch(`${OWNER_BASE}/spike/status`, { headers: OWNER_AUTH });
    expect(status.status).toBe(200);
    expect(await status.text()).toContain("Relay — status");
  });

  it("refuses owner pages when the request arrived over Funnel", async () => {
    const res = await fetch(`${OWNER_BASE}/owner/`, {
      headers: { ...OWNER_AUTH, "Tailscale-Funnel-Request": "?1" },
    });
    expect(res.status).toBe(403);
    const status = await fetch(`${OWNER_BASE}/spike/status`, {
      headers: { ...OWNER_AUTH, "Tailscale-Funnel-Request": "?1" },
    });
    expect(status.status).toBe(403);
  });

  it("requires the owner's Tailscale login when one is configured", async () => {
    // A second app on its own ports, sharing this suite's pool, with
    // OWNER_TAILSCALE_LOGIN set — the main app has none configured.
    const port2 = PORT + 10;
    const ownerPort2 = OWNER_PORT + 10;
    const cfg2 = baseCfg({ port: port2, ownerPort: ownerPort2, ownerTailscaleLogin: "naveen@github" });
    const built = await buildApp(cfg2, { pool });
    await built.app.listen({ port: port2, host: "127.0.0.1" });
    await built.ownerApp.listen({ port: ownerPort2, host: "127.0.0.1" });
    try {
      const base2 = `http://127.0.0.1:${ownerPort2}`;
      const noHeader = await fetch(`${base2}/owner/`, { headers: OWNER_AUTH });
      expect(noHeader.status).toBe(403);
      const wrongLogin = await fetch(`${base2}/owner/`, {
        headers: { ...OWNER_AUTH, "Tailscale-User-Login": "someone-else@github" },
      });
      expect(wrongLogin.status).toBe(403);
      const ownerLogin = await fetch(`${base2}/owner/`, {
        headers: { ...OWNER_AUTH, "Tailscale-User-Login": "naveen@github" },
      });
      expect(ownerLogin.status).toBe(200);
    } finally {
      // NB: do NOT close built.app — it shares this suite's pool, and
      // closing it would end the pool for the main app too.
      await built.ownerApp.close();
    }
  });
});

describe("W-3.3 per-IP attempt limits", () => {
  it("allows 5 wrong consent passwords per 15 minutes, then 429s", async () => {
    // Fresh app, so no earlier test has spent this IP's bucket.
    const port3 = PORT + 20;
    const ownerPort3 = OWNER_PORT + 20;
    const cfg3 = baseCfg({
      port: port3,
      ownerPort: ownerPort3,
      rateLimitMaxAttempts: 5,
      rateLimitLockoutThreshold: 1000,
    });
    const built = await buildApp(cfg3, { pool });
    await built.app.listen({ port: port3, host: "127.0.0.1" });
    await built.ownerApp.listen({ port: ownerPort3, host: "127.0.0.1" });
    try {
      const reg = await fetch(`http://127.0.0.1:${port3}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "w3-rate-agent",
          redirect_uris: [REDIRECT],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      });
      expect(reg.status).toBe(201);
      const cid = (await reg.json()).client_id as string;
      const attempt = async () => {
        const { challenge } = pkce();
        const form = new URLSearchParams({
          client_id: cid,
          redirect_uri: REDIRECT,
          state: "xyz",
          scope: "relay",
          code_challenge: challenge,
          agent_label: "w3-rate-agent",
          password: "nope",
        });
        return (
          await fetch(`http://127.0.0.1:${port3}/authorize/consent`, {
            method: "POST",
            body: form,
            redirect: "manual",
          })
        ).status;
      };
      const statuses = [];
      for (let i = 0; i < 6; i++) statuses.push(await attempt());
      expect(statuses.slice(0, 5)).toEqual([403, 403, 403, 403, 403]);
      expect(statuses[5]).toBe(429);
    } finally {
      // NB: do NOT close built.app — it shares this suite's pool, and
      // closing it would end the pool for the main app too.
      await built.ownerApp.close();
    }
  });

  it("rate-limits wrong owner-page passwords per IP but lets a valid session through", async () => {
    // Fresh app: 5 anonymous/wrong attempts, then the 6th is 429 — while a
    // request carrying a valid session cookie is allow-listed.
    const port4 = PORT + 30;
    const ownerPort4 = OWNER_PORT + 30;
    const cfg4 = baseCfg({
      port: port4,
      ownerPort: ownerPort4,
      rateLimitMaxAttempts: 5,
      rateLimitLockoutThreshold: 1000,
    });
    const built = await buildApp(cfg4, { pool });
    await built.app.listen({ port: port4, host: "127.0.0.1" });
    await built.ownerApp.listen({ port: ownerPort4, host: "127.0.0.1" });
    try {
      const base4 = `http://127.0.0.1:${ownerPort4}`;
      const statuses = [];
      for (let i = 0; i < 6; i++) {
        statuses.push((await fetch(`${base4}/owner/`, { headers: WRONG_AUTH })).status);
      }
      expect(statuses.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
      expect(statuses[5]).toBe(429);
      // A valid session cookie is not a password attempt: sign in once
      // (Basic, which sets the cookie) — but the IP bucket is spent, so
      // use the cookie issued by the main app instead.
      const authed = await fetch(`${OWNER_BASE}/owner/`, { headers: OWNER_AUTH });
      expect(authed.status).toBe(200);
      const setCookie = authed.headers.get("set-cookie") ?? "";
      const cookie = setCookie.split(";")[0];
      expect(cookie).toContain("relay_owner_session=");
      const viaCookie = await fetch(`${base4}/owner/`, { headers: { Cookie: cookie } });
      expect(viaCookie.status).toBe(200);
    } finally {
      // NB: do NOT close built.app — it shares this suite's pool, and
      // closing it would end the pool for the main app too.
      await built.ownerApp.close();
    }
  });
});

describe("W-3.3 owner password attempts, not background requests", () => {
  it("does not rate-limit or globally lock out repeated anonymous PWA and status fetches", async () => {
    const cfg = baseCfg({
      port: PORT + 40,
      ownerPort: OWNER_PORT + 40,
      rateLimitMaxAttempts: 5,
      rateLimitLockoutThreshold: 20,
    });
    const built = await buildApp(cfg, { pool });
    await built.ownerApp.listen({ port: cfg.ownerPort, host: "127.0.0.1" });
    try {
      const base = `http://127.0.0.1:${cfg.ownerPort}`;
      const ip = "10.42.0.123";
      for (let i = 0; i < 22; i++) {
        const path = i % 2 ? "/spike/status" : "/owner/manifest.webmanifest";
        const res = await fetch(`${base}${path}`, { headers: { "X-Forwarded-For": ip } });
        expect(res.status).toBe(401);
      }
      for (const authorization of ["Bearer nope", "Basic"]) {
        const res = await fetch(`${base}/owner/`, {
          headers: { Authorization: authorization, "X-Forwarded-For": ip },
        });
        expect(res.status).toBe(401);
      }
      expect(built.authGuard.failuresInWindow()).toBe(0);
      expect(built.authGuard.isLocked()).toBe(false);
      const audit = await pool.query(
        "SELECT count(*)::integer AS n FROM audit_events WHERE action = 'auth.failed_login' AND detail->>'ip' = $1",
        [ip],
      );
      expect(audit.rows[0].n).toBe(0);
      const owner = await fetch(`${base}/owner/`, {
        headers: { ...OWNER_AUTH, "X-Forwarded-For": ip },
      });
      expect(owner.status).toBe(200);
    } finally {
      await built.ownerApp.close();
    }
  });

  it("lets a valid Basic password sign in after wrong passwords exhaust the per-IP bucket", async () => {
    const cfg = baseCfg({
      port: PORT + 50,
      ownerPort: OWNER_PORT + 50,
      rateLimitMaxAttempts: 5,
      rateLimitLockoutThreshold: 5,
    });
    const built = await buildApp(cfg, { pool });
    await built.ownerApp.listen({ port: cfg.ownerPort, host: "127.0.0.1" });
    try {
      const base = `http://127.0.0.1:${cfg.ownerPort}`;
      const ip = "10.42.0.124";
      for (let i = 0; i < 5; i++) {
        const res = await fetch(`${base}/owner/`, {
          headers: { ...WRONG_AUTH, "X-Forwarded-For": ip },
        });
        expect(res.status).toBe(i === 4 ? 429 : 401);
      }
      expect(built.authGuard.isLocked()).toBe(true);
      const owner = await fetch(`${base}/owner/`, {
        headers: { ...OWNER_AUTH, "X-Forwarded-For": ip },
      });
      expect(owner.status).toBe(200);
      expect(await owner.text()).toContain("Login lockout active");
      expect(built.authGuard.failuresInWindow()).toBe(5);
    } finally {
      await built.ownerApp.close();
    }
  });
});

describe("W-3.3 global lockout and audit", () => {
  it("locks out after 20 failed logins, logs every try, and only the owner clears it", async () => {
    // The main app's lockout threshold is the default 20. Earlier tests in
    // this file made only a few failed owner logins against it, so drive
    // the rest here. Consent failures count toward the same lockout. Each
    // attempt carries a distinct X-Forwarded-For address: the per-IP limit
    // is 5 per 15 minutes, so one address could never record 20 failures —
    // the lockout exists precisely for guessing spread across addresses.
    // Count from this app's guard, not the audit timeline: the timeline is
    // shared with the other app instances in this file, the guard is not.
    const remaining = 20 - authGuard.failuresInWindow();
    expect(remaining).toBeGreaterThan(0);
    for (let i = 0; i < remaining; i++) {
      const status = await postConsent("nope", `10.0.0.${i + 1}`);
      // The attempt that trips the lockout answers 429, earlier ones 403.
      expect([403, 429]).toContain(status);
    }
    // Locked now: one more failed try answers 429, not 403.
    expect(await postConsent("nope", "10.0.0.99")).toBe(429);
    const lockedOwner = await fetch(`${OWNER_BASE}/owner/`, { headers: WRONG_AUTH });
    expect(lockedOwner.status).toBe(429);

    // The audit timeline shows every failed try and the lockout.
    const actions = await auditActions();
    expect(actions.filter((a) => a === "auth.failed_login").length).toBeGreaterThanOrEqual(20);
    expect(actions).toContain("auth.lockout_activated");

    // A correct password still signs in while locked, so the owner can
    // reach the Unlock button.
    const page = await fetch(`${OWNER_BASE}/owner/`, { headers: OWNER_AUTH });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Login lockout active");

    // Only the owner clears it: anonymous unlock is refused (429 while the
    // lockout is active — the guard answers failures with 429), owner unlock works.
    const anonUnlock = await fetch(`${OWNER_BASE}/owner/unlock`, { method: "POST", redirect: "manual" });
    expect(anonUnlock.status).toBe(429);
    const unlock = await fetch(`${OWNER_BASE}/owner/unlock`, {
      method: "POST",
      headers: { ...OWNER_AUTH, "Content-Type": "application/x-www-form-urlencoded" },
      redirect: "manual",
    });
    expect(unlock.status).toBe(303);
    // Lockout cleared: a failed owner login answers 401 again, not 429.
    const afterClear = await fetch(`${OWNER_BASE}/owner/`, { headers: WRONG_AUTH });
    expect(afterClear.status).toBe(401);
    expect((await auditActions()).filter((a) => a === "auth.lockout_cleared").length).toBeGreaterThanOrEqual(1);
  });
});
