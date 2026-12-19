import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";

import { PROTOCOL_VERSION } from "../src/hub.js";
import { setupMessageFor } from "../src/setup-messages.js";
import { tellItNowMessage } from "../src/tell-it-now.js";
import {
  WakeDispatcher,
  signWakePayload,
  validateTriggerUrl,
  type TriggerConfig,
  type WakeFetchFn,
  type WakeOutcome,
} from "../src/wake-dispatcher.js";

/**
 * Phase 11 proof (W-10 wake tranche): dispatcher debounce/coalescing,
 * SSRF guard, rate + daily caps, pause suppression, audit logging,
 * signing, routine payload shape, and that the trigger secret never
 * appears in outcomes/audit. Pure unit tests with fakes and a manual
 * clock — no database, unlike the hub-level suites.
 */

const SECRET = "test-trigger-secret-0123456789";

function cfg(over: Partial<TriggerConfig> = {}): TriggerConfig {
  return {
    type: "webhook",
    url: "https://hooks.example.com/relay-wake",
    secret: SECRET,
    enabled: true,
    dailyCap: null,
    wakesToday: 0,
    wakesDay: null,
    lastFiredAt: null,
    ...over,
  };
}

interface Harness {
  dispatcher: WakeDispatcher;
  calls: { url: string; headers: Record<string, string>; body: string; redirect: string }[];
  audits: { action: string; detail: Record<string, unknown> }[];
  recorded: WakeOutcome[];
  advance: (ms: number) => void;
  flush: () => Promise<void>;
}

function harness(
  config: TriggerConfig | null,
  opts: { paused?: boolean; fetchFn?: WakeFetchFn } = {},
): Harness {
  let now = Date.parse("2026-12-19T12:00:00Z");
  const timers: { fn: () => void; at: number }[] = [];
  const calls: Harness["calls"] = [];
  const audits: Harness["audits"] = [];
  const recorded: WakeOutcome[] = [];
  const dispatcher = new WakeDispatcher({
    loadConfig: async () => config,
    recordResult: async (_id, outcome) => {
      recorded.push(outcome);
    },
    audit: async (_id, action, detail) => {
      audits.push({ action, detail });
    },
    isPaused: async () => opts.paused ?? false,
    log: () => {},
    now: () => now,
    setTimer: (fn, ms) => {
      const t = { fn, at: now + ms };
      timers.push(t);
      return t;
    },
    clearTimer: () => {},
    fetchFn:
      opts.fetchFn ??
      (async (url, init) => {
        calls.push({ url, headers: init.headers, body: init.body, redirect: init.redirect });
        return { ok: true, status: 200 };
      }),
  });
  return {
    dispatcher,
    calls,
    audits,
    recorded,
    advance: (ms) => {
      now += ms;
      for (const t of timers.filter((t) => t.at <= now).sort((a, b) => a.at - b.at)) {
        timers.splice(timers.indexOf(t), 1);
        t.fn();
      }
    },
    flush: async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    },
  };
}

describe("protocol + setup messages (0.12.0)", () => {
  it("speaks protocol 0.12.0 and setup messages carry the wake-trigger rule", () => {
    expect(PROTOCOL_VERSION).toBe("0.12.0");
    for (const id of ["muse", "chatgpt", "claude", "hermes"]) {
      const text = setupMessageFor(id);
      expect(text).toContain("protocol 0.12.0");
      expect(text).toContain("Outbound wake triggers (new in 0.12.0)");
      expect(text).toContain("Semantic KB search (new in 0.11.0)");
    }
  });
});

describe("Tell-it-now (W-10.4)", () => {
  it("names the pending summary up front", () => {
    const msg = tellItNowMessage("Duet", { open_tasks: 2, pending_answers: 1 }, "0.12.0");
    expect(msg.startsWith("Check Relay now: 2 task(s) assigned to you waiting and 1 answer(s) from me waiting.")).toBe(true);
    expect(msg).toContain("please check in with Relay now");
    expect(tellItNowMessage("Muse", { open_tasks: 0, pending_answers: 0 }, "0.12.0")).toContain(
      "Check Relay now: nothing assigned right now.",
    );
  });
});

describe("SSRF guard (validateTriggerUrl)", () => {
  it("accepts https and local/tailnet http only", () => {
    expect(validateTriggerUrl("https://api.anthropic.com/v1/claude_code/routines/trig_x/fire").host).toBe(
      "api.anthropic.com",
    );
    expect(validateTriggerUrl("http://localhost:9999/wake").host).toBe("localhost:9999");
    expect(validateTriggerUrl("http://mac.tail1234.ts.net/wake").protocol).toBe("http:");
    expect(() => validateTriggerUrl("http://hooks.example.com/wake")).toThrow(/https/);
    expect(() => validateTriggerUrl("ftp://hooks.example.com/wake")).toThrow(/https/);
    expect(() => validateTriggerUrl("not a url")).toThrow(/valid URL/);
  });

  it("refuses embedded credentials and cloud-metadata hosts", () => {
    expect(() => validateTriggerUrl("https://user:pass@hooks.example.com/wake")).toThrow(/credentials/);
    expect(() => validateTriggerUrl("https://169.254.169.254/latest/meta-data")).toThrow(/metadata/);
    expect(() => validateTriggerUrl("https://metadata.google.internal/computeMetadata/v1")).toThrow(/metadata/);
  });

  it("never follows redirects: a 3xx is a failed wake to the configured host only", async () => {
    const h = harness(cfg(), {
      fetchFn: async (url, init) => {
        h.calls.push({ url, headers: init.headers, body: init.body, redirect: init.redirect });
        return { ok: false, status: 302 };
      },
    });
    const pending = h.dispatcher.testFire("claude");
    await h.flush();
    h.advance(2_000); // retry backoff
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
    expect(outcome.result).toContain("redirect refused");
    expect(h.calls).toHaveLength(2); // one retry, same URL both times
    expect(h.calls.every((c) => c.url === "https://hooks.example.com/relay-wake")).toBe(true);
    expect(h.calls.every((c) => c.redirect === "manual")).toBe(true);
  });
});

describe("dispatcher delivery", () => {
  it("signs webhook payloads with the W-4.2 scheme and audits without the secret", async () => {
    const h = harness(cfg());
    const outcome = await h.dispatcher.testFire("claude");
    expect(outcome).toEqual({ ok: true, result: "HTTP 200", attempts: 1 });
    const call = h.calls[0]!;
    const ts = call.headers["x-relay-timestamp"]!;
    const expected = createHmac("sha256", SECRET).update(`${ts}.${call.body}`).digest("hex");
    expect(call.headers["x-relay-signature"]).toBe(`sha256=${expected}`);
    expect(signWakePayload(SECRET, ts, call.body)).toBe(expected);
    expect(call.headers["x-relay-event-id"]).toBeTruthy();
    expect(JSON.parse(call.body)).toMatchObject({ event: "relay.wake", reason: "test", agent_id: "claude" });
    expect(h.audits.map((a) => a.action)).toEqual(["wake.fired"]);
    expect(JSON.stringify(h.audits)).not.toContain(SECRET);
    expect(JSON.stringify(h.recorded)).not.toContain(SECRET);
    expect(call.body).not.toContain(SECRET);
  });

  it("routine triggers send {text} + bearer + Anthropic headers", async () => {
    const h = harness(
      cfg({ type: "claude_code_routine", url: "https://api.anthropic.com/v1/claude_code/routines/trig_x/fire" }),
    );
    h.dispatcher.dispatch("claude", "task_assigned", { task_id: "tsk_abc" });
    await h.flush();
    expect(h.calls).toHaveLength(1);
    const call = h.calls[0]!;
    expect(call.headers["authorization"]).toBe(`Bearer ${SECRET}`);
    expect(call.headers["anthropic-version"]).toBe("2023-06-01");
    expect(call.headers["anthropic-beta"]).toBe("experimental-cc-routine-2026-04-01");
    const body = JSON.parse(call.body) as { text: string };
    expect(body.text).toContain("task_assigned");
    expect(body.text).toContain("Check in with Relay now");
    expect(body.text).not.toContain(SECRET);
  });

  it("retries once with backoff, then reports failure", async () => {
    let attempts = 0;
    const h = harness(cfg(), {
      fetchFn: async () => {
        attempts++;
        throw new Error("ECONNREFUSED");
      },
    });
    const pending = h.dispatcher.testFire("claude");
    await h.flush();
    expect(attempts).toBe(1);
    h.advance(2_000);
    const outcome = await pending;
    expect(attempts).toBe(2);
    expect(outcome).toEqual({ ok: false, result: "ECONNREFUSED", attempts: 2 });
    expect(h.audits.map((a) => a.action)).toEqual(["wake.failed"]);
  });

  it("no config / disabled / none is a quiet no-op", async () => {
    for (const config of [null, cfg({ enabled: false }), cfg({ type: "none" })]) {
      const h = harness(config);
      h.dispatcher.dispatch("claude", "task_assigned");
      await h.flush();
      expect(h.calls).toHaveLength(0);
      expect(h.audits).toHaveLength(0);
    }
  });
});

describe("debounce, caps, pause", () => {
  it("first event fires now; a burst inside 60s coalesces into one trailing wake", async () => {
    const h = harness(cfg());
    h.dispatcher.dispatch("claude", "task_assigned", { task_id: "tsk_1" });
    await h.flush();
    expect(h.calls).toHaveLength(1);

    h.advance(5_000);
    h.dispatcher.dispatch("claude", "answer_ready", { approval_id: "apr_1" });
    h.dispatcher.dispatch("claude", "task_assigned", { task_id: "tsk_2" });
    h.dispatcher.dispatch("claude", "approval_decided", { approval_id: "apr_2" });
    await h.flush();
    expect(h.calls).toHaveLength(1); // still coalescing

    // The trailing wake fires when the 1/2min rate cap clears, carrying
    // every coalesced reason — nothing is dropped.
    h.advance(55_000);
    await h.flush();
    expect(h.calls).toHaveLength(1);
    h.advance(61_000);
    await h.flush();
    expect(h.calls).toHaveLength(2);
    expect(JSON.parse(h.calls[1]!.body).reasons).toEqual([
      "answer_ready",
      "task_assigned",
      "approval_decided",
    ]);
  });

  it("rate cap: a second wake inside 2 minutes is suppressed and audited", async () => {
    const h = harness(cfg({ lastFiredAt: new Date("2026-12-19T11:59:30Z") }));
    h.dispatcher.dispatch("claude", "task_assigned");
    await h.flush();
    expect(h.calls).toHaveLength(0);
    expect(h.audits.map((a) => a.action)).toEqual(["wake.rate_capped"]);
  });

  it("daily cap: owner-set ceiling stops wakes for the UTC day", async () => {
    const h = harness(cfg({ dailyCap: 20, wakesToday: 20, wakesDay: "2026-12-19" }));
    h.dispatcher.dispatch("claude", "task_assigned");
    await h.flush();
    expect(h.calls).toHaveLength(0);
    expect(h.audits).toEqual([
      { action: "wake.daily_capped", detail: { reasons: ["task_assigned"], daily_cap: 20 } },
    ]);
    // A new day resets the count.
    const h2 = harness(cfg({ dailyCap: 20, wakesToday: 20, wakesDay: "2026-12-18" }));
    h2.dispatcher.dispatch("claude", "task_assigned");
    await h2.flush();
    expect(h2.calls).toHaveLength(1);
  });

  it("pause suppresses work wakes but not the pause/resume notice", async () => {
    const h = harness(cfg(), { paused: true });
    h.dispatcher.dispatch("claude", "task_assigned");
    await h.flush();
    expect(h.calls).toHaveLength(0);
    expect(h.audits.map((a) => a.action)).toEqual(["wake.suppressed_paused"]);

    const h2 = harness(cfg(), { paused: true });
    h2.dispatcher.dispatch("claude", "paused");
    await h2.flush();
    expect(h2.calls).toHaveLength(1);
  });

  it("test-fire bypasses caps and pause (owner is watching)", async () => {
    const h = harness(cfg({ dailyCap: 1, wakesToday: 1, wakesDay: "2026-12-19" }), { paused: true });
    const outcome = await h.dispatcher.testFire("claude");
    expect(outcome.ok).toBe(true);
    expect(h.calls).toHaveLength(1);
  });
});
