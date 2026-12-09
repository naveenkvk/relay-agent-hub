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
  /** Approval/question expiry in milliseconds (APPROVAL_EXPIRY_HOURS, default 24h). */
  approvalExpiryMs?: number;
  /** Web Push VAPID keys (NT-1). Push is disabled unless both are set. */
  vapidPublicKey?: string;
  vapidPrivateKey?: string;
  /** VAPID subject (mailto: URL). Defaults to mailto:relay@localhost. */
  vapidSubject?: string;
  /**
   * Secret used to sign owner-UI session cookies (OWNER_SESSION_SECRET).
   * Optional: when unset, the signing key is derived from OWNER_PASSWORD,
   * so changing the owner password invalidates all sessions.
   */
  ownerSessionSecret?: string;
  /** Owner-UI session cookie lifetime in days (OWNER_SESSION_DAYS, default 90). */
  ownerSessionDays?: number;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const port = Number(env.PORT ?? 3000);
  const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, "");
  const ownerPassword = env.OWNER_PASSWORD ?? "";
  if (!ownerPassword) {
    throw new Error("OWNER_PASSWORD is required (see .env.example)");
  }
  const leaseMinutes = Number(env.TASK_LEASE_MINUTES ?? 30);
  const approvalExpiryHours = Number(env.APPROVAL_EXPIRY_HOURS ?? 24);
  const ownerSessionDays = Number(env.OWNER_SESSION_DAYS ?? 90);
  return {
    publicUrl,
    port,
    ownerPassword,
    databaseUrl: env.DATABASE_URL || undefined,
    hermesToken: env.HERMES_TOKEN || undefined,
    webhookUrl: env.WEBHOOK_URL || undefined,
    leaseMs: (Number.isFinite(leaseMinutes) && leaseMinutes > 0 ? leaseMinutes : 30) * 60_000,
    approvalExpiryMs:
      (Number.isFinite(approvalExpiryHours) && approvalExpiryHours > 0 ? approvalExpiryHours : 24) * 3_600_000,
    vapidPublicKey: env.VAPID_PUBLIC_KEY || undefined,
    vapidPrivateKey: env.VAPID_PRIVATE_KEY || undefined,
    vapidSubject: env.VAPID_SUBJECT || undefined,
    ownerSessionSecret: env.OWNER_SESSION_SECRET || undefined,
    ownerSessionDays: Number.isFinite(ownerSessionDays) && ownerSessionDays > 0 ? ownerSessionDays : 90,
  };
}
