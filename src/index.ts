import { configFromEnv } from "./config.js";
import { buildApp } from "./server.js";

const cfg = configFromEnv();
const { app } = await buildApp(cfg);
await app.listen({ port: cfg.port, host: "0.0.0.0" });
app.log.info(`Relay Phase 4 listening locally on :${cfg.port}, public URL ${cfg.publicUrl}`);
