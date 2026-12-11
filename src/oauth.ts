import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { RelayConfig } from "./config.js";
import type { RelayStore } from "./db/store.js";
import type { Hub } from "./hub.js";
import { AuthGuard, clientIp, safeEqual } from "./auth-guard.js";
import { newId, newSecret, type OAuthClient, type TokenRecord } from "./store.js";

/**
 * Minimal OAuth 2.1 authorization server:
 * authorization code + PKCE (S256 only), dynamic client registration
 * (RFC 7591), discovery metadata (RFC 8414 / RFC 9728), refresh rotation.
 *
 * Deliberately small — one owner, one scope ("relay"). Phase 1 moved the
 * state (clients, codes, tokens) into Postgres, so grants now survive a
 * server restart; the endpoints, metadata shapes and error strings are
 * unchanged from Slice 0. Endpoints answer in milliseconds locally;
 * Claude's connector budget is 10 s for discovery, registration and token
 * calls (see docs/ANALYSIS.md, C6).
 */

export const RELAY_SCOPE = "relay";
const CODE_TTL_MS = 5 * 60_000;
const ACCESS_TTL_S = 3600;
const REFRESH_TTL_MS = 30 * 24 * 3600_000;

export interface AuthInfo {
  token: string;
  clientId: string;
  scopes: string[];
  expiresAt: number;
  extra: { agentId: string; agentLabel: string };
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function oauthError(reply: FastifyReply, status: number, error: string, description: string) {
  return reply.status(status).send({ error, error_description: description });
}

function slugify(label: string): string {
  const s = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return s || "agent";
}

export async function verifyAccessToken(store: RelayStore, token: string): Promise<AuthInfo | null> {
  const rec = await store.getToken(token);
  if (!rec || rec.kind !== "access" || rec.revoked || rec.expiresAt < Date.now()) return null;
  return {
    token,
    clientId: rec.clientId,
    scopes: rec.scope.split(" ").filter(Boolean),
    expiresAt: Math.floor(rec.expiresAt / 1000),
    extra: { agentId: rec.agentId, agentLabel: rec.agentLabel },
  };
}

async function issueTokens(
  store: RelayStore,
  args: { clientId: string; agentId: string; agentLabel: string; scope: string; resource?: string; familyId?: string },
): Promise<{ access: TokenRecord; refresh: TokenRecord }> {
  const familyId = args.familyId ?? newId("fam");
  const now = Date.now();
  const access: TokenRecord = {
    token: newSecret(),
    kind: "access",
    clientId: args.clientId,
    agentId: args.agentId,
    agentLabel: args.agentLabel,
    scope: args.scope,
    resource: args.resource,
    expiresAt: now + ACCESS_TTL_S * 1000,
    familyId,
  };
  const refresh: TokenRecord = {
    token: newSecret(),
    kind: "refresh",
    clientId: args.clientId,
    agentId: args.agentId,
    agentLabel: args.agentLabel,
    scope: args.scope,
    resource: args.resource,
    expiresAt: now + REFRESH_TTL_MS,
    familyId,
  };
  await store.putToken(access);
  await store.putToken(refresh);
  return { access, refresh };
}

function tokenResponse(access: TokenRecord, refresh: TokenRecord) {
  return {
    access_token: access.token,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_S,
    refresh_token: refresh.token,
    scope: access.scope,
  };
}

export function registerOAuth(
  app: FastifyInstance,
  cfg: RelayConfig,
  store: RelayStore,
  hub: Hub,
  authGuard: AuthGuard,
) {
  const issuer = cfg.publicUrl;
  const resource = `${cfg.publicUrl}/mcp`;

  const protectedResourceMetadata = {
    resource,
    authorization_servers: [issuer],
    scopes_supported: [RELAY_SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Relay",
  };
  app.get("/.well-known/oauth-protected-resource", async () => protectedResourceMetadata);
  app.get("/.well-known/oauth-protected-resource/mcp", async () => protectedResourceMetadata);

  app.get("/.well-known/oauth-authorization-server", async () => ({
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    revocation_endpoint: `${issuer}/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: [RELAY_SCOPE],
  }));

  // --- Dynamic client registration (RFC 7591) ---
  app.post("/register", async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const redirectUris = Array.isArray(body.redirect_uris) ? (body.redirect_uris as string[]) : [];
    if (redirectUris.length === 0) {
      return oauthError(reply, 400, "invalid_redirect_uri", "at least one redirect_uri is required");
    }
    const authMethod = typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : "none";
    const client: OAuthClient = {
      client_id: newId("cli"),
      client_secret: authMethod === "none" ? undefined : newSecret(),
      client_name: typeof body.client_name === "string" ? body.client_name : undefined,
      redirect_uris: redirectUris,
      grant_types: Array.isArray(body.grant_types) ? (body.grant_types as string[]) : ["authorization_code", "refresh_token"],
      response_types: Array.isArray(body.response_types) ? (body.response_types as string[]) : ["code"],
      token_endpoint_auth_method: authMethod,
      scope: typeof body.scope === "string" ? body.scope : RELAY_SCOPE,
      created_at: Math.floor(Date.now() / 1000),
    };
    await store.putClient(client);
    return reply.status(201).send({
      client_id: client.client_id,
      ...(client.client_secret ? { client_secret: client.client_secret } : {}),
      client_id_issued_at: client.created_at,
      client_name: client.client_name,
      redirect_uris: client.redirect_uris,
      grant_types: client.grant_types,
      response_types: client.response_types,
      token_endpoint_auth_method: client.token_endpoint_auth_method,
      scope: client.scope,
    });
  });

  // --- Authorization endpoint: consent screen ---
  app.get("/authorize", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const client = q.client_id ? await store.getClient(q.client_id) : undefined;
    if (!client) return oauthError(reply, 400, "invalid_client", "unknown client_id — register first");
    if (!q.redirect_uri || !client.redirect_uris.includes(q.redirect_uri)) {
      return oauthError(reply, 400, "invalid_redirect_uri", "redirect_uri does not match the registered client");
    }
    if (q.response_type !== "code") return oauthError(reply, 400, "unsupported_response_type", "only response_type=code");
    if (!q.code_challenge || (q.code_challenge_method ?? "S256") !== "S256") {
      return oauthError(reply, 400, "invalid_request", "PKCE with S256 is required");
    }
    const hidden = (name: string, value?: string) =>
      `<input type="hidden" name="${name}" value="${esc(value ?? "")}">`;
    // W-6.5: the consent screen lists registry agents by name, so an
    // agent added on the onboarding page can be approved here with no
    // code change. Retired agents are not offered. The free-text field
    // remains as the legacy path for unregistered ids.
    const registry = (await hub.listRegistryAgents()).filter((a) => a.registry_status !== "retired");
    const agentOptions = registry
      .map(
        (a) =>
          `<option value="${esc(a.agent_id)}">${esc(a.label)} (${esc(a.agent_id)})${a.registry_status === "pending" ? " — awaiting first check-in" : ""}</option>`,
      )
      .join("");
    const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Relay — connect an agent</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui,sans-serif;max-width:30rem;margin:3rem auto;padding:0 1rem}label{display:block;margin:.9rem 0 .3rem}input,select{width:100%;padding:.5rem;font-size:1rem}button{margin-top:1.2rem;padding:.6rem 1.2rem;font-size:1rem}</style>
</head><body>
<h1>Connect to Relay</h1>
<p><strong>${esc(client.client_name ?? client.client_id)}</strong> wants to connect to your Relay hub
with scope <code>${esc(q.scope ?? RELAY_SCOPE)}</code>.</p>
<p>Pick which registered agent this connection acts as — Claude and Duet
share one Claude account connector, so the choice matters. It is bound
to the tokens issued.</p>
<form method="post" action="/authorize/consent">
${hidden("client_id", q.client_id)}${hidden("redirect_uri", q.redirect_uri)}${hidden("state", q.state)}
${hidden("scope", q.scope ?? RELAY_SCOPE)}${hidden("code_challenge", q.code_challenge)}
${hidden("resource", q.resource)}
<label for="agent_id">Act as agent</label>
<select id="agent_id" name="agent_id">
${agentOptions}
<option value="">Other (unregistered — type a name below)</option>
</select>
<label for="agent_label">Other agent name (only when "Other" is picked)</label>
<input id="agent_label" name="agent_label" value="${esc(client.client_name ?? "")}" placeholder="e.g. claude, duet, dots, hermes">
<label for="password">Owner password</label>
<input id="password" name="password" type="password" required autocomplete="current-password">
<button type="submit">Approve connection</button>
</form></body></html>`;
    return reply.type("text/html").send(html);
  });

  // W-3.3: the consent screen is the one public place a password is typed,
  // so it gets its own per-IP attempt limit (5 per 15 min by default).
  // Every failed try is also counted toward the global lockout and logged
  // to the audit timeline.
  app.post(
    "/authorize/consent",
    {
      config: {
        rateLimit: {
          max: cfg.rateLimitMaxAttempts ?? 5,
          timeWindow: (cfg.rateLimitWindowMinutes ?? 15) * 60_000,
        },
      },
    },
    async (req, reply) => {
      const b = (req.body ?? {}) as Record<string, string | undefined>;
      if (!b.password || !safeEqual(b.password, cfg.ownerPassword)) {
        const tripped = authGuard.recordFailure();
        await hub.logAuthEvent("auth.failed_login", "authorize/consent", {
          ip: clientIp(req),
          locked: authGuard.isLocked(),
        });
        if (tripped) {
          await hub.logAuthEvent("auth.lockout_activated", "authorize/consent", {
            failures_in_window: authGuard.failuresInWindow(),
          });
        }
        if (authGuard.isLocked()) {
          return oauthError(
            reply,
            429,
            "temporarily_unavailable",
            "too many failed owner logins — locked until the owner clears it on the owner page",
          );
        }
        return oauthError(reply, 403, "access_denied", "wrong owner password");
      }
    const client = b.client_id ? await store.getClient(b.client_id) : undefined;
    if (!client || !b.redirect_uri || !client.redirect_uris.includes(b.redirect_uri) || !b.code_challenge) {
      return oauthError(reply, 400, "invalid_request", "consent parameters no longer valid — restart the connection");
    }
    // W-6.5: a registry pick binds the grant to that exact identity and
    // its owner-set label; retired agents cannot be approved. The
    // free-text path keeps the pre-registry behavior.
    let label: string;
    let agentId: string;
    if (b.agent_id) {
      const registered = await hub.getRegistryAgent(b.agent_id);
      if (!registered) {
        return oauthError(reply, 400, "invalid_request", `unknown registry agent: ${b.agent_id}`);
      }
      if (registered.registry_status === "retired") {
        return oauthError(reply, 403, "access_denied", `agent '${b.agent_id}' has been retired`);
      }
      agentId = registered.agent_id;
      label = registered.label;
    } else {
      label = (b.agent_label ?? "").trim() || client.client_name || "agent";
      agentId = slugify(label);
      const registered = await hub.getRegistryAgent(agentId);
      if (registered?.registry_status === "retired") {
        return oauthError(reply, 403, "access_denied", `agent '${agentId}' has been retired`);
      }
      if (registered?.agent_type) label = registered.label;
    }
    const code = newSecret(24);
    if (!(await hub.getRegistryAgent(agentId))?.agent_type) {
      await store.upsertAgent(agentId, label);
    }
    await store.putCode({
      code,
      clientId: client.client_id,
      redirectUri: b.redirect_uri,
      codeChallenge: b.code_challenge,
      agentId,
      agentLabel: label,
      scope: b.scope || RELAY_SCOPE,
      resource: b.resource || undefined,
      expiresAt: Date.now() + CODE_TTL_MS,
    });
    const target = new URL(b.redirect_uri);
    target.searchParams.set("code", code);
    if (b.state) target.searchParams.set("state", b.state);
    return reply.redirect(target.toString());
  });

  // --- Token endpoint ---
  app.post("/token", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, string | undefined>;
    // Client authentication: basic auth or form fields; public clients send neither.
    let clientId = b.client_id;
    let clientSecret = b.client_secret;
    const authz = req.headers.authorization;
    if (!clientId && authz?.startsWith("Basic ")) {
      const decoded = Buffer.from(authz.slice(6), "base64").toString("utf8");
      const idx = decoded.indexOf(":");
      if (idx >= 0) {
        clientId = decodeURIComponent(decoded.slice(0, idx));
        clientSecret = decodeURIComponent(decoded.slice(idx + 1));
      }
    }
    const client = clientId ? await store.getClient(clientId) : undefined;
    if (!client) return oauthError(reply, 400, "invalid_client", "unknown client");
    if (client.token_endpoint_auth_method !== "none") {
      if (!clientSecret || !client.client_secret || !safeEqual(clientSecret, client.client_secret)) {
        return oauthError(reply, 401, "invalid_client", "client authentication failed");
      }
    }

    if (b.grant_type === "authorization_code") {
      const rec = b.code ? await store.takeCode(b.code) : undefined;
      if (!rec) return oauthError(reply, 400, "invalid_grant", "unknown authorization code");
      if (rec.expiresAt < Date.now()) return oauthError(reply, 400, "invalid_grant", "authorization code expired");
      if (rec.clientId !== client.client_id) return oauthError(reply, 400, "invalid_grant", "code was issued to another client");
      if (rec.redirectUri !== b.redirect_uri) return oauthError(reply, 400, "invalid_grant", "redirect_uri mismatch");
      if (!b.code_verifier || pkceChallenge(b.code_verifier) !== rec.codeChallenge) {
        return oauthError(reply, 400, "invalid_grant", "PKCE verification failed");
      }
      const { access, refresh } = await issueTokens(store, {
        clientId: client.client_id,
        agentId: rec.agentId,
        agentLabel: rec.agentLabel,
        scope: rec.scope,
        resource: rec.resource,
      });
      return reply.send(tokenResponse(access, refresh));
    }

    if (b.grant_type === "refresh_token") {
      const rec = b.refresh_token ? await store.getToken(b.refresh_token) : undefined;
      if (!rec || rec.kind !== "refresh" || rec.revoked || rec.expiresAt < Date.now() || rec.clientId !== client.client_id) {
        return oauthError(reply, 400, "invalid_grant", "refresh token is not valid");
      }
      // Rotation: the presented refresh token and its family's access tokens die here.
      await store.revokeFamily(rec.familyId);
      const { access, refresh } = await issueTokens(store, {
        clientId: client.client_id,
        agentId: rec.agentId,
        agentLabel: rec.agentLabel,
        scope: rec.scope,
        resource: rec.resource,
        familyId: rec.familyId,
      });
      return reply.send(tokenResponse(access, refresh));
    }

    return oauthError(reply, 400, "unsupported_grant_type", "supported: authorization_code, refresh_token");
  });

  app.post("/revoke", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, string | undefined>;
    if (b.token) await store.revokeToken(b.token);
    return reply.status(200).send({});
  });
}
