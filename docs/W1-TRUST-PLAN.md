# Relay — W-1 Trust Tiers & Compartments: Implementation Plan

Dec 9, 2026 · Planned by Muse at Naveen's request. Built Dec 10, 2026 — see [PHASE6.md](PHASE6.md) for what shipped, including the build's interpretations (compartment-assignment default, tier range 1–3, kb_hygiene left unfiltered).

Implements [W-1](WISHLIST.md#w-1-trust-tiers-and-compartments-for-shared-knowledge)
(W-1.1–W-1.9). Ships as **Phase 6, protocol 0.7.0** — the KB tools change
behaviour and `kb_propose` gains fields, so agents need a setup-message
update, same drill as 0.4.0 → 0.6.0.

W-1's own priority note says P1 **before the profile bootstrap runs on
real data**. The bootstrap has already started (5 profile docs applied
Dec 9), so Slice B (read enforcement) is the critical path: until it
lands, every connected agent can still read every profile doc.

## Design decisions

Two are Naveen's to confirm (marked **OWNER**); the rest follow the
wishlist text.

1. **Tier semantics.** Lower number = more trusted. An agent with trust
   tier `T` may read a fact with sensitivity tier `S` iff `T <= S`, or
   the agent is named in the fact's `allowed_agents`. Sensitivity 1 is
   the most restricted. This makes the wishlist example read naturally:
   Hermes (self-hosted) is tier 1, Dots and Duet tier 2, Muse tier 3.
   **Assignments confirmed by Naveen, Dec 9, 2026:** hermes 1,
   chatgpt 2, claude 2, muse 3; lower number = more trusted.
2. **Default sensitivity.** A new fact defaults to its proposer's tier:
   it flows to equally or more trusted agents, never down. The proposer
   (or the curator at apply time) may set it lower-trust (wider) or
   higher-trust (narrower) explicitly; `allowed_agents` adds named
   exceptions either way.
3. **Compartments (W-1.5).** A `compartment` column (`personal` |
   `work`), enforced in the same read filter as tiers: no cross-compartment
   reads, ever, regardless of tier. Everything in the KB today backfills
   to `personal`. Separate Relay instances stay a future option, not
   needed for v1.
4. **Exposure flag (the wishlist's open question).** Yes — **confirmed
   by Naveen, Dec 9, 2026.** Tracked.
   Every KB serve (read / search hit / change-feed delivery) is already
   audit-logged; W-1 derives an "exposed to" list per doc from that log
   and shows it on the W-1.9 dashboard. No new stored state, and the
   owner can see what can no longer be un-shared.
5. **Combination guard (W-1.7).** v1 is deliberately simple: docs may
   carry category tags (`travel`, `location`, `routine`, `people`). When
   an agent below tier 1 reads 3+ docs in sensitive categories within
   24 h, Relay raises one `ask_owner` notice. Owner can raise the
   threshold or exempt an agent. No ML, no content analysis.
6. **`people/` lint (W-1.8).** `kb_propose` rejects `people/` bodies
   over a length cap or containing obvious out-of-scope markers
   (emails, phone numbers, addresses) with an error naming the rule.
   Free text can't be fully validated; the curator checklist remains
   the backstop.

## Slices

### Slice A — data model and defaults (no behaviour change)

- Migration: `agents.trust_tier`; `kb_docs` and `kb_proposals` gain
  `sensitivity_tier`, `allowed_agents` (text array), `compartment`,
  `categories` (text array).
- Backfill: existing docs get `compartment = 'personal'`,
  `sensitivity_tier` = proposer's tier (owner-gated `profile/` and
  `decisions/` docs get tier 1 — they were owner-approved), empty
  `allowed_agents`.
- Owner sets agent tiers on the owner page (or via `.env`-free admin
  field); tiers are owner-only data, never served to agents.
- Tests: migration on a copy of the live DB, backfill assertions.

### Slice B — read enforcement (the critical path)

- One visibility predicate in the KB layer, applied identically to the
  MCP tools and Hermes' REST path: `kb_read`, `kb_search`, and the
  `check_in` change feed (`changes_since`) return only visible docs.
- **Cursor care:** the change-feed cursor must advance over hidden
  changes too, without leaking their count or paths — a filtered feed
  that stalls or skips numbers is itself a leak.
- **Routing hints (W-1.4):** search may return a redacted stub for a
  restricted hit — path, title, and which agents may use it, no body —
  so the boss can route work to an agent that can see the fact. Stubs
  are off for tier-3 callers by default (owner setting).
- Tests: full visibility matrix (each agent × each tier/compartment),
  change-feed filtering, stub shape, REST/MCP parity.

### Slice C — write path and task context

- `kb_propose` accepts optional `sensitivity_tier`, `allowed_agents`,
  `compartment`, `categories`; defaults per decision 2. Curator apply
  preserves the fields; the owner gate on `profile/` / `decisions/`
  (KB-7) is unchanged and still wins.
- `people/` lint per decision 6.
- **Need-to-know task context (W-1.6):** `create_task` gains optional
  `kb_refs` (doc paths). At claim time Relay embeds the bodies of the
  referenced docs the assignee is allowed to see — and only those —
  into the task payload. A ref the assignee can't see is named, not
  embedded, so the boss learns the routing failed.
- Tests: proposal defaults and overrides, lint rejects, kb_refs
  embed/withhold behaviour.

### Slice D — guard and dashboard

- Combination guard per decision 5, audit-logged, one notice per
  agent per day at most.
- **W-1.9 dashboard:** an owner-page view per agent — trust tier,
  compartments visible, docs visible by tier, and the "exposed to"
  list per doc (decision 4). Reuses the W-2 page styling.
- Tests: guard threshold and dedupe, dashboard data shape.

## Rollout

1. Build on a branch, full suite green, live-upgrade simulation like
   Phases 3–5 (apply the migration to a copy of the live DB first).
2. Protocol bumps to **0.7.0**; setup messages for all four agents
   updated (`kb_propose` fields, filtered-read expectations); update
   tasks issued through Relay, as with 0.6.0.
3. Deploy order: Slice A alone may ship first (inert), then B–D
   together. The moment Slice B is live, the five applied profile docs
   and any bootstrap applies after them are behind the filter.
4. **Bootstrap tie-in:** hold further `profile/` applies beyond the
   already-approved set until Slice B is live, then re-check the five
   applied docs' tiers with the owner.

## Risks and non-goals

- Search ranking and hit counts can leak the existence of restricted
  docs; v1 accepts path/title stubs (decision: routing hints) but never
  returns counts of hidden docs.
- Tier changes are not retroactive protection: anything already served
  stays exposed (decision 4 makes that visible, it cannot undo it).
- Not in scope: per-fact encryption, separate Relay instances,
  second opinions (#7), recurring goals (#2).

---

# Security changes (W-3) — rollout plan

W-3 itself is **built**: PR
[#1](https://github.com/naveenkvk/relay-agent-hub/pull/1), branch
`w-3-security-hardening`, commit `49fad7a`, 65/65 tests, protocol
unchanged at 0.6.0, no agent setup changes. What remains is rollout:

1. **Review and merge PR #1** (owner, or Muse on the owner's go).
2. **Deploy on the Mac:** `git pull`, `docker compose up -d --build`,
   `sh deploy/funnel.sh on`, then `sh deploy/funnel.sh status` —
   `/owner` and `/spike` must appear only under Serve, never Funnel.
3. **W-3.2 secret rotation** (owner only; full steps in
   [W3-SECURITY.md](W3-SECURITY.md#owner-steps-w-32)): new 32+ char
   `OWNER_PASSWORD`; separate random `OWNER_SESSION_SECRET`,
   `POSTGRES_PASSWORD` (ALTER USER inside Postgres first), and
   `HERMES_TOKEN` (same value in Hermes' config, restart both); set
   `OWNER_TAILSCALE_LOGIN` from `tailscale status --json`.
4. **Verify:** public port 404s the owner pages; sign in on the owner
   port; confirm the session cookie still works from the home-screen
   app; optionally trip the rate limit once from a second device and
   clear it from `/owner/unlock`.
5. **Posture note:** with W-3.4, Funnel can stay off whenever no cloud
   agent needs it — the cheapest attack-surface reduction in the set.
   Turning it back on is one command when Dots or Duet need access.

No further security build is planned beyond W-3 close-out; the one
adjacent residual is wishlist #9's stuck-while-checking-in detection,
which is a health feature, not security, and stays in the next-tranche
pool with #7.
