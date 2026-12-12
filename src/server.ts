import Fastify, { type FastifyInstance } from "fastify";
import formbody from "@fastify/formbody";
import rateLimit from "@fastify/rate-limit";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { RelayConfig } from "./config.js";
import { createDb, createPool, runMigrations, type Pool } from "./db/index.js";
import { RelayStore } from "./db/store.js";
import { Hub } from "./hub.js";
import { PushService, type PushSendFn } from "./push.js";
import { AuthGuard, clientIp } from "./auth-guard.js";
import { hasValidOwnerBasicAuth, hasValidOwnerSession, registerOwnerPages } from "./owner.js";
import { registerOAuth, verifyAccessToken } from "./oauth.js";
import { registerApi } from "./api.js";
import { buildMcpServer } from "./mcp.js";

export interface BuiltApp {
  /** Public app: MCP, OAuth, Hermes REST — the only thing Funnel serves. */
  app: FastifyInstance;
  /** Owner app: /owner and /spike only, on the owner port (W-3.1). */
  ownerApp: FastifyInstance;
  store: RelayStore;
  hub: Hub;
  push: PushService;
  pool: Pool;
  authGuard: AuthGuard;
}

// W-3.3: per-IP attempt limit shared by the consent screen and the owner
// pages (defaults: 5 tries per 15 minutes). The key is the client IP from
// X-Forwarded-For, because Tailscale Serve/Funnel proxy to localhost.
function attemptLimit(cfg: RelayConfig) {
  return {
    max: cfg.rateLimitMaxAttempts ?? 5,
    timeWindow: (cfg.rateLimitWindowMinutes ?? 15) * 60_000,
    keyGenerator: clientIp,
    errorResponseBuilder: (_req: unknown, context: { after: string }) => ({
      statusCode: 429,
      error: "Too Many Requests",
      message: `Too many login attempts from this address — try again in ${context.after}`,
    }),
  };
}

export async function buildApp(
  cfg: RelayConfig,
  opts?: { pool?: Pool; pushSender?: PushSendFn },
): Promise<BuiltApp> {
  const pool = opts?.pool ?? (cfg.databaseUrl ? createPool(cfg.databaseUrl) : undefined);
  if (!pool) {
    throw new Error("DATABASE_URL is required (see .env.example)");
  }
  await runMigrations(pool);
  const db = createDb(pool);
  const store = new RelayStore(db);

  const app = Fastify({ logger: true });
  const push = new PushService(db, cfg, (msg) => app.log.warn(msg), opts?.pushSender);
  const hub = new Hub(db, cfg, (msg) => app.log.warn(msg), {
    onApprovalRequested: (approval) => push.notifyApprovalRequested(approval),
    onBudgetCapReached: (cap) =>
      push.notifyOwner(
        "Relay: budget cap reached",
        `${cap.agent_id} hit its daily cap (${cap.tasks_completed_today} tasks, ${cap.usage_units_today} usage units today) and is paused until ${cap.resets_at}.`,
      ),
    // Phase 7 (W-4): pause violations, blocked secrets, low usage.
    onOwnerAlert: (title, body) => push.notifyOwner(title, body),
  });
  const authGuard = new AuthGuard({ lockoutThreshold: cfg.rateLimitLockoutThreshold ?? 20 });
  app.addHook("onClose", async () => {
    await pool.end();
  });

  await app.register(formbody);
  // W-3.3: per-IP attempt limiting on the consent screen (route-level
  // config in oauth.ts); other public routes are not password surfaces.
  await app.register(rateLimit, { global: false, ...attemptLimit(cfg) });
  // Hermes and other REST clients may POST with a JSON content type and no
  // body (claim, check-in). Fastify's default parser 400s on that; treat an
  // empty body as {} instead.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    const text = (body as string).trim();
    if (text === "") {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(text));
    } catch (err) {
      done(err as Error, undefined);
    }
  });
  // Semantic KB search (Phase 10, W-9): lazily embed any document
  // whose chunks are missing/stale. Non-blocking and best-effort — a
  // down embedding service just leaves keyword search in charge.
  if (hub.embeddingsConfigured()) {
    void hub.backfillEmbeddings().catch((err) => app.log.warn(`kb embedding backfill failed: ${String(err)}`));
  }
  registerOAuth(app, cfg, store, hub, authGuard);
  registerApi(app, cfg, hub);

  // Count only supplied wrong Basic passwords. Anonymous PWA assets and
  // status reloads must still answer 401, not consume attempts; valid Basic
  // must reach the guard even if this IP previously exhausted its bucket.
  const ownerApp = Fastify({ logger: true });
  await ownerApp.register(formbody);
  await ownerApp.register(rateLimit, {
    global: true,
    ...attemptLimit(cfg),
    allowList: (req) =>
      hasValidOwnerSession(cfg, req) ||
      !req.headers.authorization?.startsWith("Basic ") ||
      hasValidOwnerBasicAuth(cfg, req),
  });
  registerOwnerPages(ownerApp, cfg, hub, push, store, authGuard);

  app.get("/healthz", async () => ({ ok: true, service: "relay", slice: 10 }));
  // The owner pages are NOT on this port (W-3.1) — /spike/status and
  // /owner/ live on the owner port. The paths below are informational.
  app.get("/", async () => ({ service: "relay", mcp: "/mcp", status: "/spike/status", owner: "/owner/" }));

  // --- MCP endpoint (Streamable HTTP, stateless, bearer-protected) ---
  app.all("/mcp", async (req, reply) => {
    const header = req.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    const auth = token ? await verifyAccessToken(store, token) : null;
    if (!auth) {
      const metadataUrl = `${cfg.publicUrl}/.well-known/oauth-protected-resource`;
      reply.raw.writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl}"${token ? ', error="invalid_token"' : ""}`,
      });
      reply.raw.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    (req.raw as unknown as { auth: unknown }).auth = auth;
    reply.hijack();
    const server = buildMcpServer(hub);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });

  return { app, ownerApp, store, hub, push, pool, authGuard };
}
