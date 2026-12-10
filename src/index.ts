import { configFromEnv } from "./config.js";
import { buildApp } from "./server.js";

const cfg = configFromEnv();
const { app, ownerApp } = await buildApp(cfg);
await app.listen({ port: cfg.port, host: "0.0.0.0" });
// W-3.1: the owner pages (/owner, /spike) listen on their own port so
// Tailscale Serve can mount them tailnet-only while Funnel serves only
// the public paths on the main port. Both are localhost-only in Compose;
// neither is published on the LAN or router.
await ownerApp.listen({ port: cfg.ownerPort, host: "0.0.0.0" });
app.log.info(
  `Relay listening locally on :${cfg.port} (public), owner pages on :${cfg.ownerPort}, public URL ${cfg.publicUrl}`,
);
