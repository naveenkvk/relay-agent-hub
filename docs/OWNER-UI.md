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

## Design system (Dec 12, 2026 redesign)

Owner feedback: the pages "look basic and vibe coded"; direction chosen:
clean minimal, Linear-style. Visual redesign only — every route, form
field, control, the relevance-first ordering above, auto-refresh
(paused while typing or a section is open), and the security guards are
unchanged. No protocol bump, no new dependencies, no external requests
(the pages live on the tailnet, so no webfont or CDN calls).

All owner-facing pages — `/owner/`, `/owner/agents` (+ new / connect /
edit), `/owner/results`, `/spike/status`, and the OAuth consent screen —
now render through one shell (`pageShell` in `src/ui.ts`): sticky
blurred top bar with the Relay wordmark, nav (Approvals · Agents ·
Results · Status, active state marked), and a protocol-version pill.
The stylesheet is the design system; page files carry no CSS of their
own. Keep it that way: new owner UI uses these tokens and components,
not one-off styles.

### Tokens

CSS custom properties on `:root`, redefined under
`prefers-color-scheme: dark`. Dark is the primary treatment (near-black
`#08090a` ground, `#101112` surfaces, hairline white-alpha borders);
light is equally deliberate (soft `#f7f8f8` ground, white surfaces).
One accent — indigo `#5e6ad2` — used for primary actions, links, focus
rings and the wordmark tile, and nothing else. Semantic colours only
where they mean something: green online/active, amber
attention/pending/risk, red danger/retired/offline, each with a tinted
background variant. Radius 10px cards / 7px controls; shadows are
barely-there in light mode, near-absent in dark (borders do the work).

### Type

System stack (`-apple-system` first — the owner checks from iOS; Inter
if present), 15px base, tight heading tracking (-0.02em), muted
secondary/tertiary text tiers instead of bold-everything, tabular
numbers for stats, counts and times, monospace only for ids, payloads,
tokens and setup messages. Uppercase micro-labels are reserved for
table headers.

### Components

- **Agent cards** — avatar initials on a muted per-agent tint
  (deterministic from the agent id), name + mono id, status dot with a
  soft halo, badge row (setup version, usage, capabilities, tier),
  actions pinned to the card foot. Grid, stacking to one column on
  phones.
- **Badges** — pill, hairline border, tabular numbers; `risk` amber,
  `ok` green, `bad` red. Status dots carry a halo ring in their tint.
- **Buttons** — primary (accent), default (surface + hairline),
  ghost, danger (red text/border, fills on hover); `approve`/`deny`
  keep their class names and meanings. Hover, active-press and
  focus-visible states on everything interactive.
- **Tables** — wrapped in a card surface, uppercase micro headers on a
  tinted strip, row hover, numeric columns right-aligned, horizontal
  scroll on phones.
- **Copy blocks** — setup messages, tokens and connector URLs sit in a
  mono textarea with the Copy button overlaid top-right.
- **Empty states** — dashed-border panel, one plain sentence plus a
  hint ("All clear — approvals and questions from your agents will
  appear here"). No emoji anywhere in the chrome.
- **Forms** — 7px-radius inputs, accent focus ring, checkbox/radio
  rows with real hit targets, 40px minimum button height on phones.
- **Collapsible sections** — card surfaces with a chevron that rotates;
  the auto-refresh pause while one is open is unchanged.

### Rules for future UI work

1. Add tokens/components to `src/ui.ts`; never inline a `<style>` block
   or hard-coded colour in a page file.
2. Colour means state. If it isn't online/attention/danger/primary, it
   is a gray.
3. Both colour schemes get designed, not inverted: check contrast of
   muted text and badge tints in dark before shipping.
4. Phone width first for anything the owner acts on (approvals,
   pause/resume); wide tables scroll, cards stack.
