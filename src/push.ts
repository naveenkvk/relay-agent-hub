import { eq } from "drizzle-orm";
import { sendNotification, setVapidDetails } from "web-push";
import type { RelayConfig } from "./config.js";
import type { RelayDb } from "./db/index.js";
import * as s from "./db/schema.js";
import type { ApprovalView } from "./hub.js";

/**
 * Web Push notifications for the owner (NT-1).
 *
 * The owner supplies a VAPID key pair via env (VAPID_PUBLIC_KEY /
 * VAPID_PRIVATE_KEY / VAPID_SUBJECT — generate with
 * `npx web-push generate-vapid-keys`). Push is a free protocol: the browser
 * vendors' push endpoints cost nothing. When the keys are unset, push is
 * disabled and the owner page works by manual refresh.
 *
 * The actual send goes through a PushSendFn so tests can inject a fake and
 * never touch a real push service.
 */

export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  deviceLabel?: string;
}

export type PushSendFn = (
  sub: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: string,
) => Promise<void>;

function statusCodeOf(err: unknown): number | undefined {
  const code = (err as { statusCode?: unknown })?.statusCode;
  return typeof code === "number" ? code : undefined;
}

export class PushService {
  private sendFn?: PushSendFn;

  constructor(
    private db: RelayDb,
    private cfg: RelayConfig,
    private log: (msg: string) => void = (msg) => console.error(msg),
    sendFn?: PushSendFn,
  ) {
    if (sendFn) {
      this.sendFn = sendFn;
    } else if (cfg.vapidPublicKey && cfg.vapidPrivateKey) {
      setVapidDetails(
        cfg.vapidSubject ?? "mailto:relay@localhost",
        cfg.vapidPublicKey,
        cfg.vapidPrivateKey,
      );
      this.sendFn = async (sub, payload) => {
        await sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload);
      };
    }
  }

  get enabled(): boolean {
    return this.sendFn !== undefined;
  }

  get publicKey(): string | undefined {
    return this.cfg.vapidPublicKey;
  }

  /** Insert or refresh a subscription (keyed by endpoint). */
  async register(input: PushSubscriptionInput): Promise<void> {
    await this.db
      .insert(s.pushSubscriptions)
      .values({ endpoint: input.endpoint, keys: input.keys, deviceLabel: input.deviceLabel ?? null })
      .onConflictDoUpdate({
        target: s.pushSubscriptions.endpoint,
        set: { keys: input.keys, deviceLabel: input.deviceLabel ?? null },
      });
  }

  async count(): Promise<number> {
    const rows = await this.db.select({ id: s.pushSubscriptions.id }).from(s.pushSubscriptions);
    return rows.length;
  }

  /** Generic owner notification (Phase 5: budget caps). Same delivery path as approvals. */
  notifyOwner(title: string, body: string): void {
    if (!this.sendFn) return;
    const send = this.sendFn;
    void (async () => {
      try {
        const subs = await this.db.select().from(s.pushSubscriptions);
        const payload = JSON.stringify({ title, body, url: "/owner/" });
        for (const sub of subs) {
          try {
            await send({ endpoint: sub.endpoint, keys: sub.keys }, payload);
          } catch (err) {
            const code = statusCodeOf(err);
            if (code === 404 || code === 410) {
              await this.db.delete(s.pushSubscriptions).where(eq(s.pushSubscriptions.endpoint, sub.endpoint));
            } else {
              this.log(`push to ${sub.endpoint} failed: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
      } catch (err) {
        this.log(`push notify failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  }

  /**
   * Notify every subscribed device that an agent is waiting on the owner.
   * Fire-and-forget: failures are logged, dead subscriptions (404/410 from
   * the push service) are pruned, and nothing here can fail the ask.
   */
  notifyApprovalRequested(approval: ApprovalView): void {
    if (!this.sendFn) return;
    const send = this.sendFn;
    void (async () => {
      try {
        const subs = await this.db.select().from(s.pushSubscriptions);
        if (subs.length === 0) return;
        const payload = JSON.stringify({
          title: approval.kind === "approval" ? "Relay: approval requested" : "Relay: question from an agent",
          body: `${approval.agent_label}: ${approval.prompt}`,
          url: "/owner/",
          approval_id: approval.id,
        });
        for (const sub of subs) {
          try {
            await send({ endpoint: sub.endpoint, keys: sub.keys }, payload);
          } catch (err) {
            const code = statusCodeOf(err);
            if (code === 404 || code === 410) {
              await this.db.delete(s.pushSubscriptions).where(eq(s.pushSubscriptions.endpoint, sub.endpoint));
              this.log(`push subscription pruned (HTTP ${code}): ${sub.endpoint}`);
            } else {
              this.log(`push to ${sub.endpoint} failed: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
      } catch (err) {
        this.log(`push notify failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  }
}
