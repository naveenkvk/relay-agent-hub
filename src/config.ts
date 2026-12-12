import type { EmbeddingProvider } from "./embeddings.js";

export interface RelayConfig {
  /** Public HTTPS base URL agents connect to (no trailing slash). */
  publicUrl: string;
  /** Local listen port. */
  port: number;
  /**
   * Local listen port for the owner pages (/owner, /spike). W-3.1: the
   * owner pages live on their own port (default 8443) so Tailscale Serve
   * can mount them tailnet-only while Funnel serves only the public paths
   * on the main port. Localhost-only in docker-compose; never funneled.
   */
  ownerPort: number;
  /**
   * Owner's Tailscale login (OWNER_TAILSCALE_LOGIN, e.g. "naveen@github").
   * W-3.1: when set, owner pages additionally require the
   * Tailscale-User-Login header Serve adds to equal this value — a request
   * that did not arrive over the tailnet as the owner is refused, even
   * with the right password. Unset keeps password/session auth only
   * (dev machines and tests).
   */
  ownerTailscaleLogin?: string;
  /**
   * Owner-surface rate limits (W-3.3). Max password attempts per IP per
   * window on /authorize/consent, /owner and /spike (defaults 5 / 15 min).
   */
  rateLimitMaxAttempts?: number;
  rateLimitWindowMinutes?: number;
  /** Failed owner logins per hour that trip the global lockout (default 20). */
  rateLimitLockoutThreshold?: number;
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
  /** Boss lease length in milliseconds (BOSS_LEASE_MINUTES, default 10). */
  bossLeaseMs?: number;
  /** Max delegation depth for tasks (MAX_HOPS, default 4). */
  maxHops?: number;
  /** Open/claimed tasks per goal before the plan gate engages (PLAN_GATE_THRESHOLD, default 3). */
  planGateThreshold?: number;
  /**
   * Wake-registry overrides from WAKE_CONFIG (JSON object keyed by agent id:
   * `{ "dots": { "wake_mode": "scheduled", "expected_cadence_minutes": 45 } }`).
   * Overrides the per-agent seed defaults; stored agent rows win over both.
   */
  wakeConfig?: Record<string, { wakeMode?: string; expectedCadenceMinutes?: number | null }>;
  /** KB documents not updated within this many days are stale (KB_STALE_DAYS, default 90; Phase 5). */
  kbStaleDays?: number;
  /**
   * Low-usage alert threshold in percent (LOW_USAGE_THRESHOLD_PCT,
   * default 20; Phase 7, W-4.6). This is only the initial default — the
   * owner can change it on the owner page, where it is stored as data
   * in relay_settings (key "w4") and wins over this value.
   */
  lowUsageThresholdPct?: number;
  /**
   * Semantic KB search (Phase 10, W-9). EMBEDDINGS_URL points at the
   * local embedding service on the owner's Mac (see
   * scripts/embeddings-service.py); unset disables semantic search and
   * kb_search is keyword-only, exactly as before. EMBEDDINGS_MODEL
   * names the model the service runs — it is stored with every chunk,
   * so changing it re-indexes the KB. EMBEDDINGS_TIMEOUT_MS bounds one
   * embed call before search falls back to keyword (default 5000).
   */
  embeddingsUrl?: string;
  embeddingsModel?: string;
  embeddingsTimeoutMs?: number;
  /** Test seam: inject a provider directly (never set from the env). */
  embeddingProvider?: EmbeddingProvider;
}

export const WAKE_MODES = ["scheduled", "background", "local", "none"] as const;
export type WakeMode = (typeof WAKE_MODES)[number];

function parseWakeConfig(raw: string | undefined): RelayConfig["wakeConfig"] {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, { wake_mode?: unknown; expected_cadence_minutes?: unknown }>;
    const out: NonNullable<RelayConfig["wakeConfig"]> = {};
    for (const [agentId, v] of Object.entries(parsed)) {
      if (!v || typeof v !== "object") continue;
      const entry: { wakeMode?: string; expectedCadenceMinutes?: number | null } = {};
      if (typeof v.wake_mode === "string" && (WAKE_MODES as readonly string[]).includes(v.wake_mode)) {
        entry.wakeMode = v.wake_mode;
      }
      if (typeof v.expected_cadence_minutes === "number" && v.expected_cadence_minutes > 0) {
        entry.expectedCadenceMinutes = Math.floor(v.expected_cadence_minutes);
      } else if (v.expected_cadence_minutes === null) {
        entry.expectedCadenceMinutes = null;
      }
      out[agentId] = entry;
    }
    return out;
  } catch {
    return undefined;
  }
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const port = Number(env.PORT ?? 3000);
  const ownerPort = Number(env.OWNER_PORT ?? 8443);
  const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, "");
  const ownerPassword = env.OWNER_PASSWORD ?? "";
  if (!ownerPassword) {
    throw new Error("OWNER_PASSWORD is required (see .env.example)");
  }
  const leaseMinutes = Number(env.TASK_LEASE_MINUTES ?? 30);
  const approvalExpiryHours = Number(env.APPROVAL_EXPIRY_HOURS ?? 24);
  const ownerSessionDays = Number(env.OWNER_SESSION_DAYS ?? 90);
  const bossLeaseMinutes = Number(env.BOSS_LEASE_MINUTES ?? 10);
  const maxHops = Number(env.MAX_HOPS ?? 4);
  const planGateThreshold = Number(env.PLAN_GATE_THRESHOLD ?? 3);
  const rateLimitMaxAttempts = Number(env.RATE_LIMIT_MAX_ATTEMPTS ?? 5);
  const rateLimitWindowMinutes = Number(env.RATE_LIMIT_WINDOW_MINUTES ?? 15);
  const rateLimitLockoutThreshold = Number(env.RATE_LIMIT_LOCKOUT_THRESHOLD ?? 20);
  return {
    publicUrl,
    port,
    ownerPort: Number.isFinite(ownerPort) && ownerPort > 0 ? Math.floor(ownerPort) : 8443,
    ownerTailscaleLogin: env.OWNER_TAILSCALE_LOGIN || undefined,
    rateLimitMaxAttempts:
      Number.isFinite(rateLimitMaxAttempts) && rateLimitMaxAttempts > 0 ? Math.floor(rateLimitMaxAttempts) : 5,
    rateLimitWindowMinutes:
      Number.isFinite(rateLimitWindowMinutes) && rateLimitWindowMinutes > 0 ? Math.floor(rateLimitWindowMinutes) : 15,
    rateLimitLockoutThreshold:
      Number.isFinite(rateLimitLockoutThreshold) && rateLimitLockoutThreshold > 0
        ? Math.floor(rateLimitLockoutThreshold)
        : 20,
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
    bossLeaseMs:
      (Number.isFinite(bossLeaseMinutes) && bossLeaseMinutes > 0 ? bossLeaseMinutes : 10) * 60_000,
    maxHops: Number.isFinite(maxHops) && maxHops >= 0 ? Math.floor(maxHops) : 4,
    planGateThreshold:
      Number.isFinite(planGateThreshold) && planGateThreshold >= 0 ? Math.floor(planGateThreshold) : 3,
    wakeConfig: parseWakeConfig(env.WAKE_CONFIG),
    kbStaleDays: (() => {
      const n = Number(env.KB_STALE_DAYS ?? 90);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 90;
    })(),
    lowUsageThresholdPct: (() => {
      const n = Number(env.LOW_USAGE_THRESHOLD_PCT ?? 20);
      return Number.isFinite(n) && n > 0 && n < 100 ? n : 20;
    })(),
    embeddingsUrl: env.EMBEDDINGS_URL || undefined,
    embeddingsModel: env.EMBEDDINGS_MODEL || undefined,
    embeddingsTimeoutMs: (() => {
      const n = Number(env.EMBEDDINGS_TIMEOUT_MS ?? 5000);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 5000;
    })(),
  };
}
