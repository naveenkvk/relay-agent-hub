export interface RelayConfig {
  /** Public HTTPS base URL agents connect to (no trailing slash). */
  publicUrl: string;
  /** Local listen port. */
  port: number;
  /** Owner password for the consent screen and status page. */
  ownerPassword: string;
  /** Postgres connection string (DATABASE_URL). Required unless a pool is injected. */
  databaseUrl?: string;
  /** Bearer token for the Hermes REST API (HERMES_TOKEN). REST routes 503 when unset. */
  hermesToken?: string;
  /** Optional outbound webhook for task.created / task.completed (WEBHOOK_URL). */
  webhookUrl?: string;
  /** Task lease length in milliseconds (TASK_LEASE_MINUTES, default 30). */
  leaseMs: number;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const port = Number(env.PORT ?? 3000);
  const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, "");
  const ownerPassword = env.OWNER_PASSWORD ?? "";
  if (!ownerPassword) {
    throw new Error("OWNER_PASSWORD is required (see .env.example)");
  }
  const leaseMinutes = Number(env.TASK_LEASE_MINUTES ?? 30);
  return {
    publicUrl,
    port,
    ownerPassword,
    databaseUrl: env.DATABASE_URL || undefined,
    hermesToken: env.HERMES_TOKEN || undefined,
    webhookUrl: env.WEBHOOK_URL || undefined,
    leaseMs: (Number.isFinite(leaseMinutes) && leaseMinutes > 0 ? leaseMinutes : 30) * 60_000,
  };
}
