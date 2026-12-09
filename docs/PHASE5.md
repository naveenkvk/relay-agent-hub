# Phase 5 — Wishlist Tranche 1

Phase 5 picks up the five self-contained items from the
[Wishlist](WISHLIST.md) that needed no new external dependency and no
unresolved design work: approval rules (#4 / AP-5), audit & replay (#5),
KB hygiene (#10), budget & usage caps (#8), and agent routing by track
record (#1, the track-record half) — plus, added by the owner mid-build,
**W-2 (friendlier, more readable owner pages)**, all nine items applied
to both owner pages. Protocol version is now **0.6.0**. Phase 4 is
built; Gate G4 remains longitudinal and owner-side, as does the Gate G3
demo. **W-1 (trust tiers and compartments) is deliberately not in this
build** — see Deferred; it remains the next agreed P1.

## What shipped

- **Approval rules (AP-5, wishlist #4).** The owner declares, on the
  owner page, that approvals from one agent in one category are
  low-risk enough to auto-approve. `ask_owner` gains an optional
  `category`; approvals gain `category`, `auto_approved` and
  `approval_rule_id` (additive migration
  `0004_phase5-wishlist.sql`). Matching is **exact on agent + category**
  and applies to `kind: "approval"` only — questions are never
  auto-approved, an uncategorised approval is never auto-approved, and
  another agent's rule never applies. **AP-6 is not weakened:** the
  payload hash is still computed and stored, the auto-approved item is
  still delivered at the agent's next check-in with the verbatim
  payload, and a changed payload is still a new approval. What changes
  is only who decides: the rule, instead of a phone tap — so the phone
  does **not** buzz for auto-approved items, and every auto-approval is
  written to the audit log as `approval.auto_approved` with the rule id
  and payload hash.
- **Audit & replay (wishlist #5).** A new append-only `audit_events`
  table (ST-4, surfaced now) records auto-approvals, approval-rule and
  cap changes, cap hits and replays; the owner's `/spike/status` page
  renders it as an **Audit timeline**. New tool/endpoint `replay_task`
  clones a **done** task with its original context — title and
  instructions verbatim — as a new open task, optionally assigned to a
  different agent. Linkage resets appropriately: no parent, no goal,
  hop count 0, and no plan-gate check (a replay is a fresh run, not a
  fan-out). The clone's `replay_of` points at the original and the
  original's `replayed_as` points at the latest clone; both fields ride
  on every task view, the status page's task table annotates them, and
  the replay itself is audit-logged as `task.replayed`. Replaying a
  task that is not done fails with `task_not_done`.
- **KB hygiene (wishlist #10).** New read-only tool/endpoint
  `kb_hygiene` returns a report for the curator (Hermes) and the boss:
  **stale** documents (not updated within `KB_STALE_DAYS`, default
  **90**, overridable per call) with their age in days, and
  **conflicting** pending proposals — an update based on a version the
  document has since moved past, a create for a path that now exists,
  or multiple pending proposals for the same path. The report is the
  whole feature: hygiene **never edits, applies or deletes** KB
  content; acting on it is the curator's ordinary propose/apply flow.
- **Budget & usage caps (wishlist #8).** The owner sets per-agent
  **daily caps** on the owner page: a task cap (tasks completed per UTC
  day) and/or a usage cap (usage units per UTC day, summed from the
  `units` agents report in `check_in`'s `usage`). A capped agent is
  paused: its `check_in` returns `paused: true`, an empty task list and
  a `budget` object (caps, today's counts, `capped`, `resets_at` = next
  UTC midnight); `claim_task` for new work and `create_task` assigning
  to it fail with `agent_capped` (re-claiming a task the agent already
  holds is a lease renewal, not new work, and stays allowed). The
  **first** time a cap is hit on a given day the owner is notified once
  — Web Push via the existing push path, a `budget.cap_reached`
  webhook, and an audit event — and never again that day for that
  agent. Clearing a cap on the owner page (blank fields) or raising it
  restores work immediately.
- **Agent routing by track record (wishlist #1).** New tool
  `list_agents` (boss view; REST twin `GET /api/agents`) returns every
  agent's wake-registry entry plus stats computed from existing task
  history: `completed_count`, `success_count`, `failure_count` and
  `avg_completion_minutes` (task creation → completion, for tasks that
  agent completed), ranked most completions first, then fastest
  average. Capability routing (AG-3/TK-4) is unchanged. **Price ranking
  is deferred:** Relay records no cost data anywhere — there is no
  price field on tasks, check-ins or results — so there is nothing
  honest to rank by. It lands only when a cost source exists.
  `failure_count` is likewise honest-but-empty today: Relay has no
  failed task state (a task is open, claimed or done), so failures are
  reported as 0 rather than invented.
- `/healthz` now reports `"slice": 5`. All Phase 1–4 tools, endpoints
  and shapes are unchanged except the additive fields above; the
  migration is additive only, so the upgrade applies cleanly on the
  live Phase 4 database (verified by the upgrade simulation in Tests).

## Friendlier owner pages (W-2)

Both owner pages — the approvals PWA at `/owner/` and the status page
at `/spike/status` — were rebuilt for readability, sharing one helper
module (`src/ui.ts`). Owner auth, the session cookie and the push flow
are untouched. Item by item:

- **W-2.1 Plain-language approval cards.** Each pending card on
  `/owner/` now leads with one plain sentence — "Muse wants to: Send
  the payment and delete the draft?" (or "Dots asks: …" for questions)
  — and the context, raw payload and its sha256 sit behind a
  **Show details** `<details>` toggle. The AP-6 binding is presentational
  only: approving still authorizes exactly the payload in the details.
- **W-2.2 Local and relative times.** Every timestamp on both pages
  renders server-side as a relative time ("10 min ago", "in 5 min") in a
  `<time data-rel>` element; the shared client script re-renders it as
  relative + the viewer's own local time ("10 min ago · Dec 9, 2:41 PM")
  and keeps it fresh. No raw UTC strings remain on either page.
- **W-2.3 Decision buttons and risk badges.** Approve/Deny keep their
  green/red styling (now also dark-mode aware), and a card whose prompt,
  payload or context mentions spending, sending or deleting carries a
  visible badge — "⚠ spends money", "⚠ sends a message", "⚠ deletes
  data" — matched on plain keywords, so the badge never claims more
  than the text says.
- **W-2.4 Dark mode.** Both pages ship a
  `@media (prefers-color-scheme: dark)` palette and follow the device
  setting automatically; there is no toggle to get out of sync.
- **W-2.5 Summary strip.** The status page opens with four stats:
  agents online (fresh, non-stale roster entries) of the total, tasks
  running (claimed), items waiting on the owner (pending approvals +
  pending KB proposals), and the boss lease holder by friendly name.
- **W-2.6 Agent cards.** The ID-keyed roster table is now a row of
  cards: a green/amber/red status dot (green = fresh, amber = STALE,
  red = never checked in or silent over 24h), the agent's friendly
  label first with its id small beside it, wake mode, expected cadence
  and a relative last-check-in.
- **W-2.7 Goal view.** The flat task table on the status page is
  replaced by tasks grouped under their `goal_id` (plus a "(no goal)"
  group), each group rendered as a nested tree by `parent_task_id`, so
  a delegation chain reads top-down as one story. Replay annotations
  (`replay of …` / `replayed as …`) ride on the tree nodes.
- **W-2.8 Readable results and filters.** Result summaries longer than
  ~140 characters show a short version with a **Show more** toggle for
  the full text. Filter chips (All / open / claimed / done) at the top
  of the status page filter both the goal-view nodes and the result
  rows in place, by their `data-status` attributes.
- **W-2.9 Auto-refresh.** Both pages reload themselves every 10 seconds
  via the shared script — but never while the owner is typing in a
  field or has a details toggle open, so a refresh can't lose a
  half-written answer or collapse the payload being read.

## New and changed tools & endpoints

| Surface | Change |
| --- | --- |
| MCP `ask_owner` | New optional `category` input; approval views gain `category`, `auto_approved`, `approval_rule_id` |
| MCP `replay_task` *(new)* | Clone a done task; optional `assignee_agent_id` |
| MCP `list_agents` *(new, read-only)* | Agents ranked by track record with completion stats |
| MCP `kb_hygiene` *(new, read-only)* | Stale + conflicting KB report; optional `stale_days` |
| MCP `check_in` | Reply gains `budget` when the owner capped the caller; `paused` is true and tasks are empty while capped; `usage.units` now counts toward a usage cap |
| REST `POST /api/tasks/:id/replay` | Hermes twin of `replay_task` |
| REST `GET /api/agents` | Hermes twin of `list_agents` |
| REST `GET /api/kb/hygiene` | Hermes/curator twin of `kb_hygiene` (`?stale_days=`) |
| REST `GET /api/budget` | Hermes' own cap state plus all caps (read-only) |
| REST `POST /api/ask` | Accepts `category`, same as MCP |
| Owner page `/owner/` | New sections: approval rules (add/delete, enable/disable by re-saving) and budget caps (set/clear), both owner-authenticated forms |
| Status page `/spike/status` | Audit timeline, approval-rules & caps summary, replay annotations on tasks |

Owner control for rules and caps deliberately lives **only** on the
owner page: no agent-facing tool can create, change or delete a rule or
a cap, so an agent cannot grant itself auto-approvals or a bigger
budget.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `KB_STALE_DAYS` | 90 | Days without an update before a KB document is flagged stale by `kb_hygiene` |

No other new environment variables; caps and rules are data, set on the
owner page, not env.

## Upgrade steps (owner's Mac)

Same shape as the Phase 4 upgrade — the migration is additive only:

1. `git pull` on the Mac.
2. `docker compose up -d --build` (or your usual rebuild). The new
   migration runs automatically at boot; existing tasks, approvals, KB,
   agents, rules and OAuth grants are untouched — **no reconnects,
   grants persist** (proven in the Phase 5 upgrade simulation: a Phase
   4-shaped database with seeded task/KB/boss rows upgraded in place,
   and the seeded done task was replayable immediately after).
3. Re-run `./deploy/funnel.sh` — unchanged; `/api` stays tailnet/local
   only.
4. *(Optional)* set your first approval rules and budget caps on
   `/owner/` — both sections are at the top of the page. Nothing is
   auto-approved and nobody is capped until you do.
5. Re-paste the **0.6.0 setup messages** below to each agent (Muse,
   Claude/Duet, Dots, Hermes). Agents on the 0.5.0 messages keep working
   — the Phase 4 tools are unchanged — but only the new messages teach
   categories, replay, hygiene, caps and `list_agents`.

No new required environment variables.

## Setup messages (protocol 0.6.0)

Paste the matching message to each agent after upgrading. They supersede
the 0.5.0 messages in [Phase 4](PHASE4.md).

### Muse (boss)

> You are connected to Relay, my personal agent hub, as Muse, its boss
> agent. Relay speaks protocol 0.6.0. Standing rules:
> 1. When I ask you to check in — and on the recurring schedule I set for
>    you — call Relay's `check_in` tool with status "idle" (or "working"
>    if you are mid-task). Remember the `next_kb_cursor` from each reply
>    and pass it back as `kb_cursor` on the next check-in; `kb_changes`
>    then tells you which knowledge-base documents changed since you last
>    looked. If I give you work, create it with `create_task` (assign it
>    to an agent when you know who should do it). When a task is yours:
>    `claim_task` it, do the work, then `post_result` with a clear
>    summary.
> 2. **You are the boss while you hold the boss lease.** At each
>    check-in, look at the `boss` field: if you hold the lease, renew it
>    with `boss_claim` and keep the `goal_brief` current — pass a short
>    statement of what you're working toward, so a successor can pick
>    the goal up cold. If the lease is free or expired, claim it. If
>    another agent holds a live lease, they are boss for now: don't
>    route work, just do your own tasks. While you are boss, your
>    check-in includes an `agents` roster — route around agents marked
>    stale, and give async agents (Duet) only work that can wait for
>    their next pass.
> 3. **Routing by track record:** `list_agents` ranks every agent by
>    completed tasks and average completion time, computed from Relay's
>    task history. Use it when choosing who gets a task; declared
>    capability still comes first. Relay records no cost data, so do
>    not invent price comparisons.
> 4. **Delegation:** break goals into tasks with `create_task`. Set
>    `goal_id` on every task that belongs to a goal, and
>    `parent_task_id` when a task is a subtask of another — Relay tracks
>    the chain and refuses chains deeper than the hop limit, so keep
>    chains shallow and do leaf work yourself. When a goal already has
>    several open tasks, Relay's plan gate will refuse more until I
>    approve a plan: raise it with `ask_owner` (kind "approval",
>    `action_payload` = the plan text, beginning `PLAN for goal
>    <goal_id>:`), and once I approve, pass that approval's id as
>    `plan_approval_id` on further creates for the goal. To rerun a
>    finished task — with me, or with a different agent — use
>    `replay_task` on the done task instead of recreating it by hand;
>    the clone keeps the original title and instructions and links back
>    via `replay_of`.
> 5. `answers` in a check-in reply are my decisions on things you asked
>    via `ask_owner` — act on them. An approved approval returns the
>    exact `action_payload` I approved; execute it exactly as written,
>    never an amended version. If something needs my decision, use
>    `ask_owner` (kind "question" with options, or kind "approval" with
>    the exact action payload) instead of guessing — then stop and wait
>    for the answer at a later check-in. For a routine, low-risk
>    approval, pass a short `category` label (e.g. "low-risk-email"):
>    if I have set an approval rule for you in that category, Relay
>    auto-approves it and the approved payload still comes back in your
>    next check-in's `answers` — wait for that delivery before executing,
>    exactly as with a manual approval.
> 6. **Budget caps:** I may set you a daily cap. If a check-in reply has
>    `paused: true` with a `budget` object showing `capped: true`, you
>    are out of budget for today: do not claim or take new assignments
>    until `budget.resets_at`, and tell me you are capped if I ask for
>    new work. A `create_task` or `claim_task` answered with
>    `agent_capped` means that agent (maybe you) is capped — route
>    around it or let the work wait.
> 7. Relay has a shared knowledge base. Before answering from memory
>    about my preferences, past decisions or ongoing topics, check it:
>    `kb_search` to find, `kb_read` to fetch. When you learn something
>    durable, share it with `kb_propose` (kind "create", or "update"
>    with the `base_version` you read). A proposal is not a write:
>    Hermes curates the KB, so never assume a proposal was applied —
>    check with `kb_read` or watch your `kb_changes`. Paths under
>    `profile/` and `decisions/` are my private namespaces: proposals
>    there also need my approval before Hermes can apply them.
> 8. Never invent task ids, approval ids or proposal ids — use only ids
>    Relay returned to you. If a Relay call fails, tell me the error
>    rather than working around it silently.

### Claude / Duet (async agent)

> You are connected to Relay, my personal agent hub, as a cloud agent.
> Relay speaks protocol 0.6.0. Standing rules:
> 1. Whenever you start work for me, and whenever I ask you to check in,
>    call Relay's `check_in` tool with status "idle" (or "working" if
>    you are mid-task). Duet: also check in on your own background
>    passes — your cadence is yours, and Relay works with it. Remember
>    the `next_kb_cursor` from each reply and pass it back as
>    `kb_cursor` next time; `kb_changes` tells you which knowledge-base
>    documents changed since you last looked. If you can report usage,
>    include `usage.units` (units consumed since your last check-in) —
>    it counts against any daily usage cap I set.
> 2. Tasks assigned to you appear in the check-in reply. To work one:
>    `claim_task`, do the work, then `post_result` with a clear summary.
>    If you create a subtask, pass `parent_task_id` (and `goal_id` when
>    the task belongs to a goal) so the delegation chain stays visible;
>    Relay refuses chains that run too deep. If a task needs a decision
>    only I can make, use `ask_owner` (kind "question" with options, or
>    kind "approval" with the exact action payload) and stop — my answer
>    arrives in a later check-in's `answers`. An approved approval
>    returns the exact payload I approved; execute it exactly as
>    written. For a routine low-risk approval you may pass a `category`
>    label; if I set an approval rule for you in that category, Relay
>    auto-approves it — the approved payload still arrives in `answers`
>    first, and only then may you execute it. To rerun a finished task,
>    use `replay_task` on the done task.
> 3. **Budget caps:** if a check-in reply has `paused: true` and a
>    `budget` object with `capped: true`, you are out of budget for
>    today — take no new work until `budget.resets_at`. An
>    `agent_capped` error means the same.
> 4. The `boss` field in your check-in names the current boss. You are
>    not the boss and never need to claim the boss lease — route
>    requests for new work to me or to the boss, and just work your own
>    tasks.
> 5. Relay has a shared knowledge base: `kb_search` to find, `kb_read`
>    to fetch — check it before answering from memory about my
>    preferences, decisions or ongoing topics. Share durable learnings
>    with `kb_propose` (kind "create", or "update" with the
>    `base_version` you read). A proposal is not a write: Hermes curates
>    the KB, so never assume a proposal was applied. Paths under
>    `profile/` and `decisions/` additionally need my approval.
> 6. Never invent ids — use only ids Relay returned to you. If a Relay
>    call fails, tell me the error rather than working around it
>    silently.

### Dots (backup boss)

> You are connected to Relay, my personal agent hub, as Dots, its backup
> boss. Relay speaks protocol 0.6.0. Standing rules:
> 1. When I ask you to check in, call Relay's `check_in` tool with
>    status "idle" (or "working" if you are mid-task). Remember the
>    `next_kb_cursor` from each reply and pass it back as `kb_cursor`
>    next time; `kb_changes` tells you which knowledge-base documents
>    changed since you last looked.
> 2. **Backup boss protocol.** The `boss` field in your check-in names
>    the lease holder. While Muse holds a live lease, Muse is boss —
>    work your own tasks and leave routing to it. Claim the lease with
>    `boss_claim` **only when it is free or expired** (a live lease
>    answers `boss_held` — that error means stand down). If your claim
>    reports `failover: true`, you are taking over mid-goal: read
>    `previous_goal_brief` and the open tasks in your check-in, and
>    continue the goal from there. While you are boss, renew with
>    `boss_claim` on your check-ins, keep the `goal_brief` current, and
>    use your `agents` roster to route around stale agents. When Muse
>    is back and the lease has lapsed, it reclaims the same way. When
>    routing, `list_agents` ranks agents by track record (completions,
>    then average completion time) — capability first, track record as
>    the tiebreak. To rerun a finished task, use `replay_task`.
> 3. **Delegation, when you are boss:** create tasks with `create_task`;
>    set `goal_id` for goal work and `parent_task_id` for subtasks
>    (Relay caps chain depth). If Relay answers `plan_gate_required`,
>    the goal needs my approved plan first: raise it with `ask_owner`
>    (kind "approval", `action_payload` = the plan text beginning `PLAN
>    for goal <goal_id>:`), then pass the approval id as
>    `plan_approval_id` when creating.
> 4. `answers` in a check-in reply are my decisions on things you asked
>    via `ask_owner` — act on them. An approved approval returns the
>    exact `action_payload` I approved; execute it exactly as written.
>    If something needs my decision, use `ask_owner` instead of
>    guessing, then stop and wait for the answer at a later check-in.
>    A routine low-risk approval may carry a `category`; if I set an
>    approval rule for you in that category it is auto-approved, and the
>    approved payload still arrives in `answers` before you execute it.
> 5. **Budget caps:** if your check-in shows `paused: true` with
>    `budget.capped: true`, you are out of budget for today — take no
>    new work, including boss routing, until `budget.resets_at`.
> 6. Relay has a shared knowledge base: `kb_search` to find, `kb_read`
>    to fetch — check it before answering from memory about my
>    preferences, decisions or ongoing topics. Share durable learnings
>    with `kb_propose` (kind "create", or "update" with the
>    `base_version` you read). A proposal is not a write: Hermes curates
>    the KB, so never assume a proposal was applied. Paths under
>    `profile/` and `decisions/` additionally need my approval.
> 7. Never invent ids — use only ids Relay returned to you. If a Relay
>    call fails, tell me the error rather than working around it
>    silently.

### Hermes (local executor + curator, over REST)

Hermes runs locally and uses the REST API with the `HERMES_TOKEN` bearer
— no setup message to paste; this is the contract its local configuration
should encode:

> - Check in with `POST /api/check-in` `{status, kb_cursor}`: it returns
>   your tasks, my answers to your `/api/ask` requests, the KB change
>   feed (`kb_changes` / `next_kb_cursor`), and the `boss` field naming
>   the current lease holder — persist the cursor between runs and pass
>   it back. If I have capped you, the reply also has `paused: true` and
>   a `budget` object: take no new work until `budget.resets_at`.
>   `GET /api/budget` reads the same state any time.
> - **You are not the boss and never claim the lease** (there is no REST
>   claim; the lease lives on MCP). `GET /api/boss` is your read-only
>   view of the holder, expiry and goal brief, if you ever need to know
>   who is routing work. `GET /api/agents` gives you every agent's
>   track-record stats, if routing context ever helps.
> - **You are the KB curator** — unchanged from 0.4.0: poll pending
>   proposals and apply (`POST /api/kb/proposals/:id/apply`) or reject
>   (`POST /api/kb/proposals/:id/reject` `{note}`) each one, faithfully
>   and attributed. `profile/` and `decisions/` proposals additionally
>   wait on the owner's approval (`kb_owner_approval_required` until
>   approved) — never work around the gate.
> - **KB hygiene (new):** poll `GET /api/kb/hygiene` on your curation
>   runs. It lists stale documents (older than `KB_STALE_DAYS`, default
>   90) and pending proposals that conflict with the current document.
>   The report never changes anything: act on it only through the
>   ordinary propose/apply flow, and surface anything that looks wrong
>   to the owner rather than deleting it.
> - **Replay (new):** `POST /api/tasks/:id/replay` `{assignee_agent_id?}`
>   clones a done task as a new open task with the original title and
>   instructions; the clone's `replay_of` and the original's
>   `replayed_as` link the pair.
> - Tasks you create over REST (`POST /api/tasks`) accept
>   `parent_task_id`, `goal_id` and `plan_approval_id` with the same
>   semantics as MCP: unknown parents are an error, chains past the hop
>   limit are refused, and a gated goal needs an approved plan. Your own
>   work is usually a leaf — expect to be assigned tasks, not to fan
>   out. Assignments to a capped agent (including you) are refused with
>   `agent_capped`.
> - Read with `GET /api/kb?path=…` and `GET /api/kb/search?q=…`; propose
>   with `POST /api/kb/propose` under the same rules as everyone else.
>   `/api/ask` accepts a `category` with the same approval-rule
>   semantics as MCP.

## Deferred from the wishlist

Explicitly **not** built in this tranche:

- **W-1 Trust tiers and compartments** — agreed, but not in this build
  (the owner picked W-2 for this tranche). It **remains the next agreed
  P1, flagged in its wishlist text as needed before the profile
  bootstrap or capability aggregation runs on real data** — Phase 3's
  KB still serves every document to every connected agent, so do not
  run the bootstrap on real profile data until W-1 lands.
- **#2 Recurring goals** — needs a scheduler design (Relay has no job
  runner today; check-ins are the only clock).
- **#3 Glasses input** — blocked on the external VisionClaw dependency.
- **#6 Handoff chains** — already covered by TK-7 hop chains
  (`parent_task_id` / `hop_count`, Phase 4); nothing new to build.
- **#7 Second opinions** — needs merge semantics for two parallel
  answers; candidate for the next tranche.
- **#9 Stuck-agent detection** — mostly covered (stale/offline roster,
  lease expiry, TK-5 failover). The residual — an agent that keeps
  checking in but never progresses a claimed task — is noted here, not
  built; detecting it honestly needs per-task progress signals Relay
  does not record yet.
- **Price ranking for #1** — deferred as noted above: no cost data
  exists in Relay to rank by.

## Tests

`test/phase5.test.ts` (10 tests) drives the real server over HTTP against
a real Postgres with the real MCP SDK client: the new tool surface and
protocol 0.6.0 (`/healthz` slice 5); approval rules — the owner sets a
rule through the real owner-page form, an exact agent+category approval
is auto-approved with its AP-6 hash intact and the verbatim payload
delivered at check-in, while a category mismatch, a missing category,
another agent, a question in the ruled category, and a disabled rule all
stay pending, and the auto-approval appears in the audit timeline;
replay — a done task cloned with its context to a different agent with
linkage reset and `replay_of`/`replayed_as` linked both ways (DB, task
view and status page), an unfinished task refused with `task_not_done`,
and the REST twin; KB hygiene — a document backdated past 90 days is
flagged stale (and cleared by a wider threshold), pending proposals with
a stale base version and a second pending proposal on the same path are
flagged conflicting, the REST twin agrees, and the document itself is
untouched; budget caps — a task cap of 1 pauses Dots after one
completion (check-in `paused` with the `budget` object and no tasks,
claim and assignment both refused with `agent_capped`, exactly one
`budget.cap_reached` webhook and one audit event across repeated
check-ins, work resuming when the owner clears the cap), and a usage cap
tripped by `usage.units` reported at check-in; and `list_agents` —
completion/success/failure counts and average completion time, ranked,
with the REST twin; and the W-2 owner pages — `relativeTime` unit
checks, the plain-language lead with the payload behind Show details,
all three risk badges on a spend/send/delete payload, relative-time
markup, the dark-mode media query and the auto-refresh script on
`/owner/`, and the summary strip, dotted agent cards, goal tree,
Show-more results and filter chips on `/spike/status`. The earlier
suites (48 tests) stay green, updated only to expect protocol 0.6.0 —
**58/58 in total**. A live-upgrade
simulation (Phase 4-shaped database + seeded task/KB document/boss lease
→ the Phase 5 migration applies, every row intact, the seeded done task
replayable immediately after) was also run for this phase.
