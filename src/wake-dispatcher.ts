import { createHmac, randomUUID } from "node:crypto";

/**
 * Outbound trigger dispatcher (Phase 11, W-10.1).
 *
 * The owner configures, per agent, an external trigger Relay POSTs to
 * when work arrives for that agent — a generic signed webhook, or a
 * Claude Code routine API trigger (W-10.2) — so the agent starts in
 * seconds instead of at its next polling check-in. This is distinct
 * from the W-4.2 wake subscription an agent registers itself: the
 * trigger is owner-configured, its secret is owner-supplied, and it
 * exists for platforms where the agent cannot register a webhook.
 *
 * Guardrails, all enforced here rather than at call sites:
 *  - SSRF: only the exact owner-configured URL is ever fetched, after
 *    re-validation at fire time (https, http only for localhost /
 *    tailnet hosts, no embedded credentials, cloud-metadata hosts
 *    refused outright); redirects are never followed (a 3xx is a
 *    failed wake, not a hop to somewhere else); 5s timeout.
 *  - Signing: webhook payloads carry the W-4.2 scheme —
 *    X-Relay-Signature: sha256=<HMAC-SHA256(secret, ts + "." + body)>,
 *    X-Relay-Timestamp, X-Relay-Event-Id. Routine triggers instead
 *    send the per-routine bearer token + Anthropic headers and a
 *    {text} body, which is what that endpoint accepts.
 *  - Bursts coalesce: the first event fires immediately, further
 *    events inside the 60s debounce window collapse into one trailing
 *    wake. A per-agent rate cap (1 wake / 2 min) and an owner-set
 *    daily cap bound the total; pause / kill switch suppresses wakes
 *    (except the pause/resume notice itself, which is the point).
 *  - One retry with backoff on failure; every attempt outcome is
 *    audit-logged through the injected sink; nothing here can throw
 *    into task creation — dispatch is fire-and-forget.
 *
 * The dispatcher is storage-agnostic: the hub injects config loading,
 * result recording, pause state and audit. Tests drive it with fakes
 * and a manual clock, no database.
 */

export const TRIGGER_TYPES = ["none", "webhook", "claude_code_routine"] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];

export type WakeReason =
  | "task_assigned"
  | "answer_ready"
  | "approval_decided"
  | "paused"
  | "resumed"
  | "result_ready"
  | "test";

export interface TriggerConfig {
  type: TriggerType;
  url: string | null;
  /** Owner-supplied secret. Never returned by any view/API/UI. */
  secret: string | null;
  enabled: boolean;
  /** Owner-set daily wake cap; null = no daily cap (rate cap still applies). */
  dailyCap: number | null;
  /** Wakes fired so far on `wakesDay` (UTC date), for the daily cap. */
  wakesToday: number;
  wakesDay: string | null;
  lastFiredAt: Date | null;
}

export interface WakeEvent {
  reason: WakeReason;
  detail: Record<string, unknown>;
}

export interface WakeOutcome {
  ok: boolean;
  /** Short human result for the owner page, e.g. "HTTP 200" — never contains the secret. */
  result: string;
  attempts: number;
}

export type WakeFetchFn = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; redirect: "manual"; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number }>;

export interface WakeDispatcherDeps {
  loadConfig: (agentId: string) => Promise<TriggerConfig | null>;
  recordResult: (agentId: string, outcome: WakeOutcome, firedAt: Date) => Promise<void>;
  audit: (agentId: string, action: string, detail: Record<string, unknown>) => Promise<void>;
  isPaused: (agentId: string) => Promise<boolean>;
  log?: (msg: string) => void;
  fetchFn?: WakeFetchFn;
  now?: () => number;
  /** Injectable timer so tests can advance time without waiting. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export const WAKE_DEBOUNCE_MS = 60_000;
export const WAKE_RATE_CAP_MS = 120_000;
export const WAKE_TIMEOUT_MS = 5_000;
export const WAKE_RETRY_BACKOFF_MS = 2_000;

/** Hosts that are never a legitimate trigger target, owner-configured or not. */
const BLOCKED_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "169.254.169.254",
  "169.254.170.2",
  "100.100.100.200",
  "fd00:ec2::254",
]);

function isLocalHttpHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname.endsWith(".ts.net") ||
    hostname.endsWith(".local")
  );
}

/**
 * Validate an owner-configured trigger URL. Returns the parsed URL or
 * throws with an owner-readable message. Same scheme rules as the
 * W-4.2 wake subscription, plus the metadata-host blocklist.
 */
export function validateTriggerUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error("trigger URL must be a valid URL");
  }
  if (parsed.username || parsed.password) {
    throw new Error("trigger URL must not embed credentials — the secret goes in the secret field");
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (BLOCKED_HOSTS.has(host)) {
    throw new Error("trigger URL points at a cloud-metadata host, which Relay will never call");
  }
  const localHttp = parsed.protocol === "http:" && isLocalHttpHost(host);
  if (parsed.protocol !== "https:" && !localHttp) {
    throw new Error("trigger URL must be https (http is allowed only for localhost / tailnet hosts)");
  }
  return parsed;
}

/** W-4.2 signing: HMAC-SHA256 over timestamp + "." + body, hex. */
export function signWakePayload(secret: string, timestamp: string, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

interface PendingWake {
  events: WakeEvent[];
  timer: unknown;
}

export class WakeDispatcher {
  private pending = new Map<string, PendingWake>();
  private lastFiredMs = new Map<string, number>();
  private readonly fetchFn: WakeFetchFn;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly log: (msg: string) => void;

  constructor(private deps: WakeDispatcherDeps) {
    this.fetchFn =
      deps.fetchFn ??
      (async (url, init) => {
        const res = await fetch(url, init);
        return { ok: res.ok, status: res.status };
      });
    this.now = deps.now ?? (() => Date.now());
    this.setTimer =
      deps.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      });
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.log = deps.log ?? ((msg) => console.error(msg));
  }

  /**
   * Queue a wake for an agent. Fire-and-forget: returns immediately,
   * never throws, so task creation can never fail on a wake.
   */
  dispatch(agentId: string, reason: WakeReason, detail: Record<string, unknown> = {}): void {
    try {
      const existing = this.pending.get(agentId);
      if (existing) {
        // Inside a debounce window: coalesce into the trailing wake.
        existing.events.push({ reason, detail });
        return;
      }
      const last = this.lastFiredMs.get(agentId) ?? 0;
      const sinceLast = this.now() - last;
      if (last > 0 && sinceLast < WAKE_DEBOUNCE_MS) {
        // Burst right after a wake: one trailing wake carrying every
        // coalesced event, scheduled at the later of the debounce
        // window closing and the rate cap clearing — never dropped.
        const entry: PendingWake = { events: [{ reason, detail }], timer: null };
        entry.timer = this.setTimer(() => {
          this.pending.delete(agentId);
          void this.fire(agentId, entry.events);
        }, WAKE_RATE_CAP_MS - sinceLast);
        this.pending.set(agentId, entry);
        return;
      }
      void this.fire(agentId, [{ reason, detail }]);
    } catch (err) {
      this.log(`wake dispatch for ${agentId} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Owner test-fire: immediate, bypasses debounce/rate/daily caps and
   * pause (the owner is standing there watching), still audit-logged
   * and still SSRF-validated. Returns the outcome for the owner page.
   */
  async testFire(agentId: string): Promise<WakeOutcome> {
    return this.fire(agentId, [{ reason: "test", detail: {} }], { bypassCaps: true });
  }

  private async fire(
    agentId: string,
    events: WakeEvent[],
    opts: { bypassCaps?: boolean } = {},
  ): Promise<WakeOutcome> {
    const reasons = [...new Set(events.map((e) => e.reason))];
    try {
      const cfg = await this.deps.loadConfig(agentId);
      if (!cfg || cfg.type === "none" || !cfg.enabled || !cfg.url) {
        return { ok: false, result: "no trigger configured", attempts: 0 };
      }
      // Pause / kill switch suppresses wakes — except the pause/resume
      // notice itself, which the agent needs to hear about.
      const pauseNotice = reasons.every((r) => r === "paused" || r === "resumed");
      if (!opts.bypassCaps && !pauseNotice && (await this.deps.isPaused(agentId))) {
        await this.deps.audit(agentId, "wake.suppressed_paused", { reasons });
        return { ok: false, result: "suppressed: agent paused", attempts: 0 };
      }
      if (!opts.bypassCaps) {
        const last = Math.max(this.lastFiredMs.get(agentId) ?? 0, cfg.lastFiredAt?.getTime() ?? 0);
        if (last > 0 && this.now() - last < WAKE_RATE_CAP_MS) {
          await this.deps.audit(agentId, "wake.rate_capped", { reasons });
          return { ok: false, result: "rate-capped (max 1 wake / 2 min)", attempts: 0 };
        }
        const today = new Date(this.now()).toISOString().slice(0, 10);
        const wakesToday = cfg.wakesDay === today ? cfg.wakesToday : 0;
        if (cfg.dailyCap != null && wakesToday >= cfg.dailyCap) {
          await this.deps.audit(agentId, "wake.daily_capped", { reasons, daily_cap: cfg.dailyCap });
          return { ok: false, result: `daily cap reached (${cfg.dailyCap}/day)`, attempts: 0 };
        }
      }
      // Re-validate at fire time: config could predate a rule change,
      // and this is the SSRF boundary.
      const url = validateTriggerUrl(cfg.url);
      const firedAt = new Date(this.now());
      this.lastFiredMs.set(agentId, this.now());
      const outcome = await this.deliver(agentId, cfg, url, events);
      await this.deps.recordResult(agentId, outcome, firedAt);
      await this.deps.audit(agentId, outcome.ok ? "wake.fired" : "wake.failed", {
        reasons,
        trigger_type: cfg.type,
        trigger_host: url.host,
        result: outcome.result,
        attempts: outcome.attempts,
      });
      return outcome;
    } catch (err) {
      const result = err instanceof Error ? err.message : String(err);
      this.log(`wake for ${agentId} (${reasons.join(",")}) failed: ${result}`);
      try {
        await this.deps.audit(agentId, "wake.failed", { reasons, result });
      } catch {
        /* audit must never take the caller down */
      }
      return { ok: false, result, attempts: 0 };
    }
  }

  /** POST the wake, retrying once with backoff on failure. */
  private async deliver(
    agentId: string,
    cfg: TriggerConfig,
    url: URL,
    events: WakeEvent[],
  ): Promise<WakeOutcome> {
    const reasons = [...new Set(events.map((e) => e.reason))];
    const at = new Date(this.now()).toISOString();
    let body: string;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (cfg.type === "claude_code_routine") {
      // The routine fire endpoint takes {text} plus the per-routine
      // bearer token and Anthropic version/beta headers (W-10.2).
      body = JSON.stringify({
        text:
          `Relay wake for agent "${agentId}": ${reasons.join(", ")} at ${at}. ` +
          `Check in with Relay now and act on what it returns. ` +
          `Event detail: ${JSON.stringify(events.map((e) => ({ reason: e.reason, ...e.detail })))}`,
      });
      if (cfg.secret) headers["authorization"] = `Bearer ${cfg.secret}`;
      headers["anthropic-version"] = "2023-06-01";
      headers["anthropic-beta"] = "experimental-cc-routine-2026-04-01";
    } else {
      body = JSON.stringify({
        event: "relay.wake",
        reason: reasons[0],
        reasons,
        agent_id: agentId,
        at,
        events: events.map((e) => ({ reason: e.reason, ...e.detail })),
      });
      const timestamp = String(Math.floor(this.now() / 1000));
      headers["x-relay-timestamp"] = timestamp;
      headers["x-relay-event-id"] = randomUUID();
      if (cfg.secret) {
        headers["x-relay-signature"] = `sha256=${signWakePayload(cfg.secret, timestamp, body)}`;
      }
    }

    let lastResult = "no attempt";
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await this.fetchFn(url.toString(), {
          method: "POST",
          headers,
          body,
          redirect: "manual",
          signal: AbortSignal.timeout(WAKE_TIMEOUT_MS),
        });
        if (res.ok) return { ok: true, result: `HTTP ${res.status}`, attempts: attempt };
        // A redirect is a failure, never a hop: the configured host is
        // the whole allowlist.
        lastResult =
          res.status >= 300 && res.status < 400
            ? `HTTP ${res.status} redirect refused`
            : `HTTP ${res.status}`;
      } catch (err) {
        lastResult = err instanceof Error ? err.message : String(err);
      }
      if (attempt === 1) {
        await new Promise<void>((resolve) => {
          this.setTimer(resolve, WAKE_RETRY_BACKOFF_MS);
        });
      }
    }
    return { ok: false, result: lastResult, attempts: 2 };
  }
}
