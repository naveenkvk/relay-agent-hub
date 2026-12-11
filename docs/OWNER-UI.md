# Owner pages — relevance-first layout

Dec 11, 2026 · owner request: "whatever is needed should be the first…
an approval or things that need my attention has to be the top" — and
the audit log, which used to lead the status page, belongs at the
bottom.

UI/ordering change only: no protocol version bump, no API or tool
changes, no new dependencies. Both pages keep every existing control,
form action, dark mode, auto-refresh, relative/local times, filter
chips and the push-notification enable flow.

## /owner/ (phone PWA)

1. **Summary strip** — "waiting on you" first, highlighted amber when
   non-zero (pending approvals/questions + KB proposals gated on owner
   approval), then agents online, and agents paused when any are.
2. **Needs your attention** — login-lockout banner, pause-all banner
   (with Resume-all) while the kill switch is on, pause-violation and
   budget-cap banners, the pending approval/question cards, and KB
   changes gated on owner approval. Reachable without scrolling past
   anything else.
3. **Agents** — one card per agent: freshness dot, last check-in,
   paused / worked-while-paused / setup-version / usage / wake /
   capability badges, pause/resume, "Tell it now". Pause-all, Results
   inbox and owner export sit above the cards.
4. **Decided** — recent approval outcomes.
5. **Settings & reference** (collapsed) — Notifications (push enable),
   approval rules & budget caps, agent settings & setup messages,
   trust tiers & compartments, what each agent can see.

## /spike/status

1. **Summary strip** — waiting on you (highlighted), agents online,
   agents paused, tasks running, boss lease holder.
2. **Needs your attention** — a prominent banner when approvals are
   pending ("⏳ N approvals waiting on you — decide on the owner
   approvals page"), pause-all / violation / cap banners, the pending
   approvals table, and owner-gated KB proposals.
3. **Agent roster**, then **boss lease**.
4. **Tasks by goal** (filter chips live here, where they apply), then
   **results posted**.
5. **Pending KB proposals**, **agents that have checked in**.
6. **Reference** (collapsed) — approval rules & budget caps, the
   **audit timeline** (latest 50, fully present, collapsed by
   default), registered OAuth clients.

## Notes

- The only server-side additions are reads the pages already had the
  data for: the owner page now also fetches pending KB proposals, and
  the status page fetches the W-4 settings, so both can count and
  banner what is waiting on the owner. No writes, no schema change.
- "Waiting on you" counts pending approvals/questions plus KB
  proposals that require owner approval. Proposals a curator can
  apply without the owner no longer inflate the count.
- Wide tables scroll horizontally on phones instead of overflowing;
  agent cards stack full-width under 40rem. The status page gained the
  viewport meta the owner page already had.
- Further front-end ideas are filed as **W-7** in
  [WISHLIST.md](WISHLIST.md) (unified needs-you queue, stale-agent
  warnings, stuck-task highlighting, recurring-jobs view, per-agent
  copy-setup button).
