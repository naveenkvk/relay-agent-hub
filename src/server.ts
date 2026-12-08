import Fastify, { type FastifyInstance } from "fastify";
import formbody from "@fastify/formbody";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { RelayConfig } from "./config.js";
import { Store } from "./store.js";
import { registerOAuth, verifyAccessToken } from "./oauth.js";
import { buildMcpServer } from "./mcp.js";

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export async function buildApp(cfg: RelayConfig): Promise<{ app: FastifyInstance; store: Store }> {
  const store = new Store(cfg.dataFile);
  const app = Fastify({ logger: true });

  await app.register(formbody);
  registerOAuth(app, cfg, store);

  app.get("/healthz", async () => ({ ok: true, service: "relay", slice: 0 }));
  app.get("/", async () => ({ service: "relay", mcp: "/mcp", status: "/spike/status" }));

  // --- MCP endpoint (Streamable HTTP, stateless, bearer-protected) ---
  app.all("/mcp", async (req, reply) => {
    const header = req.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    const auth = token ? verifyAccessToken(store, token) : null;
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
    const server = buildMcpServer(store);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });

  // --- Spike status page (owner-only, HTTP Basic over TLS/tailnet) ---
  app.get("/spike/status", async (req, reply) => {
    const header = req.headers.authorization;
    let ok = false;
    if (header?.startsWith("Basic ")) {
      const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
      ok = decoded.slice(decoded.indexOf(":") + 1) === cfg.ownerPassword;
    }
    if (!ok) {
      return reply
        .status(401)
        .header("WWW-Authenticate", 'Basic realm="Relay spike status"')
        .send("owner password required");
    }
    const latestByAgent = new Map<string, (typeof store.checkins)[number]>();
    for (const c of store.checkins) latestByAgent.set(c.agentId, c);
    const rows = [...latestByAgent.values()]
      .map(
        (c) =>
          `<tr><td>${esc(c.agentLabel)}</td><td>${esc(c.agentId)}</td><td>${esc(c.status)}</td><td>${esc(c.at)}</td></tr>`,
      )
      .join("");
    const resultRows = store.results
      .map(
        (r) =>
          `<tr><td>${esc(r.agentLabel)}</td><td>${esc(r.taskId)}</td><td>${esc(r.summary)}</td><td>${esc(r.at)}</td></tr>`,
      )
      .join("");
    const clientRows = [...store.clients.values()]
      .map((c) => `<tr><td>${esc(c.client_name ?? "")}</td><td>${esc(c.client_id)}</td></tr>`)
      .join("");
    const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Relay — spike status</title>
<style>body{font-family:system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem}table{border-collapse:collapse;width:100%;margin-bottom:2rem}td,th{border:1px solid #ccc;padding:.4rem .6rem;text-align:left}</style>
</head><body>
<h1>Relay — Slice 0 spike status</h1>
<h2>Agents that have checked in</h2>
<table><tr><th>Label</th><th>Agent ID</th><th>Last status</th><th>Last check-in (UTC)</th></tr>${rows || '<tr><td colspan="4">none yet</td></tr>'}</table>
<h2>Results posted</h2>
<table><tr><th>Agent</th><th>Task</th><th>Summary</th><th>At (UTC)</th></tr>${resultRows || '<tr><td colspan="4">none yet</td></tr>'}</table>
<h2>Registered OAuth clients</h2>
<table><tr><th>Client name</th><th>Client ID</th></tr>${clientRows || '<tr><td colspan="2">none yet</td></tr>'}</table>
</body></html>`;
    return reply.type("text/html").send(html);
  });

  return { app, store };
}
