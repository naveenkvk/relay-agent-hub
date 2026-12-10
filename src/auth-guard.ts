import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";

/**
 * Owner-surface authentication guards (W-3.3: stop password guessing).
 *
 * Two layers, both in-memory:
 * - Per-IP attempt limiting is done by @fastify/rate-limit (registered in
 *   server.ts); its key comes from {@link clientIp} below, which prefers
 *   the first X-Forwarded-For entry — Tailscale Serve/Funnel terminate TLS
 *   and proxy to localhost, so the socket peer is always 127.0.0.1 and the
 *   real client address only survives in that header.
 * - A global lockout lives here: after {@link AuthGuardOptions.lockoutThreshold}
 *   failed owner-password attempts within {@link AuthGuardOptions.lockoutWindowMs}
 *   (default 20 in an hour) every further failed attempt answers 429 until
 *   the owner clears it (POST /owner/unlock). A correct password still gets
 *   through while locked, so the owner can always reach the unlock button.
 */

// --- Constant-time string comparison ---
//
// timingSafeEqual needs equal-length inputs, so both sides are SHA-256
// hashed first: the comparison is then over fixed-length digests and the
// length of the real secret never leaks through the early-out.

export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** Client address for rate limiting: first X-Forwarded-For entry, else the socket peer. */
export function clientIp(req: FastifyRequest): string {
  const xff = req.headers["x-forwarded-for"];
  const first = Array.isArray(xff) ? xff[0] : xff?.split(",")[0]?.trim();
  return first || req.ip;
}

export interface AuthGuardOptions {
  /** Failed attempts in the window that trip the global lockout (default 20). */
  lockoutThreshold?: number;
  /** Rolling window for counting failures, ms (default 1 hour). */
  lockoutWindowMs?: number;
}

const DEFAULT_LOCKOUT_THRESHOLD = 20;
const DEFAULT_LOCKOUT_WINDOW_MS = 3_600_000;
const MAX_TRACKED_FAILURES = 10_000;

/**
 * Tracks failed owner-password attempts across all IPs and trips a sticky
 * global lockout. Sticky on purpose: only the owner clears it, via
 * POST /owner/unlock — there is no automatic expiry an attacker can wait out.
 */
export class AuthGuard {
  private failures: number[] = [];
  private locked = false;
  private readonly threshold: number;
  private readonly windowMs: number;

  constructor(opts: AuthGuardOptions = {}) {
    this.threshold = opts.lockoutThreshold ?? DEFAULT_LOCKOUT_THRESHOLD;
    this.windowMs = opts.lockoutWindowMs ?? DEFAULT_LOCKOUT_WINDOW_MS;
  }

  /** Record a failed password attempt. Returns true when this failure trips the lockout. */
  recordFailure(now = Date.now()): boolean {
    this.failures.push(now);
    if (this.failures.length > MAX_TRACKED_FAILURES) {
      this.failures.splice(0, this.failures.length - MAX_TRACKED_FAILURES);
    }
    this.prune(now);
    if (!this.locked && this.failures.length >= this.threshold) {
      this.locked = true;
      return true;
    }
    return false;
  }

  /** Whether the global lockout is currently active. */
  isLocked(now = Date.now()): boolean {
    this.prune(now);
    return this.locked;
  }

  /** Failed attempts inside the rolling window (for the owner-page banner). */
  failuresInWindow(now = Date.now()): number {
    this.prune(now);
    return this.failures.length;
  }

  /** Owner-only clear (POST /owner/unlock). Resets the lockout and the counter. */
  clear(): void {
    this.locked = false;
    this.failures = [];
  }

  private prune(now: number): void {
    const cut = now - this.windowMs;
    while (this.failures.length > 0 && this.failures[0] < cut) this.failures.shift();
  }
}
