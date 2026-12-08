import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { RelayConfig } from "./config.js";
import { Store, newId, newSecret, type OAuthClient, type TokenRecord } from "./store.js";

/**
 * Minimal OAuth 2.1 authorization server for the spike:
 * authorization code + PKCE (S256 only), dynamic client registration
 * (RFC 7591), discovery metadata (RFC 8414 / RFC 9728), refresh rotation.
 *
 * Deliberately small — one owner, one scope ("relay"). Slice 2 hardens this
 * (CIMD, fine-grained scopes, persistent token store). Endpoints answer in
 * milliseconds locally; Claude's connector budget is 10 s for discovery,
 * registration and token calls (see docs/ANALYSIS.md, C6).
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

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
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

export function verifyAccessToken(store: Store, token: string): AuthInfo | null {
  const rec = store.tokens.get(token);
  if (!rec || rec.kind !== "access" || rec.revoked || rec.expiresAt < Date.now()) return null;
  return {
    token,
    clientId: rec.clientId,
    scopes: rec.scope.split(" ").filter(Boolean),
    expiresAt: Math.floor(rec.expiresAt / 1000),
    extra: { agentId: rec.agentId, agentLabel: rec.agentLabel },
  };
}

function issueTokens(
  store: Store,
  args: { clientId: string; agentId: string; agentLabel: string; scope: string; resource?: string; familyId?: string },
): { access: TokenRecord; refresh: TokenRecord } {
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
  store.tokens.set(access.token, access);
  store.tokens.set(refresh.token, refresh);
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

export function registerOAuth(app: FastifyInstance, cfg: RelayConfig, store: Store) {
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
    store.clients.set(client.client_id, client);
    store.save();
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
    const client = q.client_id ? store.clients.get(q.client_id) : undefined;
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
    const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Relay — connect an agent</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui,sans-serif;max-width:30rem;margin:3rem auto;padding:0 1rem}label{display:block;margin:.9rem 0 .3rem}input{width:100%;padding:.5rem;font-size:1rem}button{margin-top:1.2rem;padding:.6rem 1.2rem;font-size:1rem}</style>
</head><body>
<h1>Connect to Relay</h1>
<p><strong>${esc(client.client_name ?? client.client_id)}</strong> wants to connect to your Relay hub
with scope <code>${esc(q.scope ?? RELAY_SCOPE)}</code>.</p>
<p>Claude and Duet share one Claude account connector — pick which agent this
connection acts as. The choice is bound to the tokens issued.</p>
<form method="post" action="/authorize/consent">
${hidden("client_id", q.client_id)}${hidden("redirect_uri", q.redirect_uri)}${hidden("state", q.state)}
${hidden("scope", q.scope ?? RELAY_SCOPE)}${hidden("code_challenge", q.code_challenge)}
${hidden("resource", q.resource)}
<label for="agent_label">Act as agent</label>
<input id="agent_label" name="agent_label" required value="${esc(client.client_name ?? "")}" placeholder="e.g. claude, duet, dots, hermes">
<label for="password">Owner password</label>
<input id="password" name="password" type="password" required autocomplete="current-password">
<button type="submit">Approve connection</button>
</form></body></html>`;
    return reply.type("text/html").send(html);
  });

  app.post("/authorize/consent", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, string | undefined>;
    if (!b.password || !safeEqual(b.password, cfg.ownerPassword)) {
      return oauthError(reply, 403, "access_denied", "wrong owner password");
    }
    const client = b.client_id ? store.clients.get(b.client_id) : undefined;
    if (!client || !b.redirect_uri || !client.redirect_uris.includes(b.redirect_uri) || !b.code_challenge) {
      return oauthError(reply, 400, "invalid_request", "consent parameters no longer valid — restart the connection");
    }
    const label = (b.agent_label ?? "").trim() || client.client_name || "agent";
    const code = newSecret(24);
    store.codes.set(code, {
      code,
      clientId: client.client_id,
      redirectUri: b.redirect_uri,
      codeChallenge: b.code_challenge,
      agentId: slugify(label),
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
    const client = clientId ? store.clients.get(clientId) : undefined;
    if (!client) return oauthError(reply, 400, "invalid_client", "unknown client");
    if (client.token_endpoint_auth_method !== "none") {
      if (!clientSecret || !client.client_secret || !safeEqual(clientSecret, client.client_secret)) {
        return oauthError(reply, 401, "invalid_client", "client authentication failed");
      }
    }

    if (b.grant_type === "authorization_code") {
      const rec = b.code ? store.codes.get(b.code) : undefined;
      if (!rec) return oauthError(reply, 400, "invalid_grant", "unknown authorization code");
      store.codes.delete(b.code!);
      if (rec.expiresAt < Date.now()) return oauthError(reply, 400, "invalid_grant", "authorization code expired");
      if (rec.clientId !== client.client_id) return oauthError(reply, 400, "invalid_grant", "code was issued to another client");
      if (rec.redirectUri !== b.redirect_uri) return oauthError(reply, 400, "invalid_grant", "redirect_uri mismatch");
      if (!b.code_verifier || pkceChallenge(b.code_verifier) !== rec.codeChallenge) {
        return oauthError(reply, 400, "invalid_grant", "PKCE verification failed");
      }
      const { access, refresh } = issueTokens(store, {
        clientId: client.client_id,
        agentId: rec.agentId,
        agentLabel: rec.agentLabel,
        scope: rec.scope,
        resource: rec.resource,
      });
      return reply.send(tokenResponse(access, refresh));
    }

    if (b.grant_type === "refresh_token") {
      const rec = b.refresh_token ? store.tokens.get(b.refresh_token) : undefined;
      if (!rec || rec.kind !== "refresh" || rec.revoked || rec.expiresAt < Date.now() || rec.clientId !== client.client_id) {
        return oauthError(reply, 400, "invalid_grant", "refresh token is not valid");
      }
      // Rotation: the presented refresh token and its family's access tokens die here.
      for (const t of store.tokens.values()) {
        if (t.familyId === rec.familyId) t.revoked = true;
      }
      const { access, refresh } = issueTokens(store, {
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
    if (b.token) {
      const rec = store.tokens.get(b.token);
      if (rec) rec.revoked = true;
    }
    return reply.status(200).send({});
  });
}
