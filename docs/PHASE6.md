# Phase 6 — W-1 Trust Tiers and Compartments

Phase 6 implements [W-1](WISHLIST.md#w-1-trust-tiers-and-compartments-for-shared-knowledge)
from the wishlist, following the [W-1 plan](W1-TRUST-PLAN.md): the
shared knowledge base stops serving every fact to every agent. Each
agent has a **trust tier**, each fact carries a **sensitivity tier**,
an **allowed-agents list** and a **compartment** (personal / work),
and every KB read — `kb_read`, `kb_search`, the `check_in` change
feed, on MCP and on the Hermes REST API alike — is filtered through
one visibility predicate in the hub. Protocol version is now
**0.7.0**. Phase 5 is built; Gate G4 remains longitudinal and
owner-side, as does the Gate G3 demo.

**Owner-confirmed decisions** (Dec 9, 2026, recorded in the plan):
tiers are **hermes 1, chatgpt 2, claude 2, muse 3** — lower number =
more trusted — and the **exposure flag is on**: every document serve
is audit-logged, and the owner can see which agents a fact has
already been exposed to.

## What shipped

- **Trust tiers (W-1.1).** `agents.trust_tier` (migration
  `0005_phase6-trust.sql`, additive only). The effective tier is the
  owner-set row value, else a seed default (hermes 1, chatgpt/claude
  2 — the pre-rename ids dots/duet also seed at 2 — muse 3), else 3
  for an unknown agent: unknown agents fail closed at the
  least-trusted tier. The owner sets tiers on the owner page; no
  agent-facing surface can read or change a tier.
- **Sensitivity, allowed agents, compartments, categories (W-1.2,
  W-1.5).** `kb_documents` and `kb_proposals` gain `sensitivity_tier`,
  `allowed_agents` (text array), `compartment` (`personal` | `work`)
  and `categories` (text array). An agent with tier `T` sees a
  document iff its compartment is one of the agent's compartments
  **and** (`T <= sensitivity_tier` **or** the agent is named in
  `allowed_agents`). Compartments are absolute: no cross-compartment
  reads regardless of tier or allowed_agents. Compartment assignment
  is owner data: by default Hermes (the local curator) sees both
  compartments and every other agent is personal-only; the owner can
  reassign on the owner page.
- **Read enforcement (W-1.3).** One predicate (`docVisibleTo`) behind
  every read path. `kb_read` of a restricted document answers
  `kb_not_found`, exactly as if it did not exist; listings show only
  visible documents. `kb_search` filters after ranking (over-fetching
  candidates so restricted hits don't eat visible slots). The
  `check_in` change feed delivers only visible changes, and the
  cursor still advances to the global sequence — a filtered feed
  never stalls and never leaks how many changes were hidden.
- **Routing hints (W-1.4).** A search hit the caller may not read
  comes back as a redacted stub — `restricted: true`, empty snippet,
  path, title, and `visible_to_agent_ids` naming the agents that may
  use it — when the caller's tier allows stubs (tiers 1–2; tier 3
  only when the owner enables it on the owner page). Documents
  outside the caller's compartments never appear, not even as stubs,
  and hidden-hit counts are never returned.
- **Exposure flag (W-1 open question — owner said yes).** Every
  content serve — a `kb_read`, a full search hit, a change-feed
  delivery, a task-context embed — writes a `kb.served` audit event.
  The dashboard derives each document's "exposed to" list from that
  log; there is no separate stored state to disagree with it.
  Exposure starts accumulating with this upgrade: serves before
  Phase 6 were not recorded as serves.
- **Write path (W-1.2).** `kb_propose` accepts optional
  `sensitivity_tier` (validated to 1–3), `allowed_agents`,
  `compartment` and `categories`; the sensitivity defaults to the
  proposer's own tier, so a fact flows to equally or more trusted
  agents unless the proposer says otherwise. `kb_apply` carries the
  proposal's fields onto the document verbatim, on creates and on
  updates. The KB-7 owner gate on `profile/` and `decisions/` is
  unchanged and still wins.
- **people/ lint (W-1.8).** A `people/` proposal is rejected with
  `kb_invalid_request` — the error names the rule — when its body
  exceeds 2,000 characters or contains an email address, a phone
  number or a street address. The lint is a heuristic backstopped by
  the curator's review, exactly as the plan scoped it.
- **Need-to-know task context (W-1.6).** `create_task` gains
  `kb_refs` (document paths). At **claim** time the hub embeds the
  bodies of the refs the claimer may see into the claim response as
  `kb_context` (recorded as serves), and names every other ref —
  restricted or nonexistent — in `kb_refs_withheld`, so the boss
  learns the routing failed instead of the assignee silently working
  without context. Replays carry the refs over and re-resolve them
  against the new claimer.
- **Combination guard (W-1.7).** When an agent below tier 1 has been
  served **3 or more** distinct sensitive-category documents
  (categories travel / location / routine / people) within 24 hours,
  Relay audit-logs `kb.guard_triggered` and raises one `ask_owner`
  notice (kind question, from "Relay") — at most one per agent per
  UTC day. The owner can raise the threshold or exempt an agent in
  the trust settings. Deliberately simple: tags and a count, no
  content analysis.
- **Dashboard (W-1.9).** The owner page gains a trust section: the
  tier/compartment/settings forms, a per-agent "what this agent can
  see" view (tier, compartments, visible-document counts by
  sensitivity), and a per-document table with sensitivity,
  compartment, categories, allowed agents and the exposed-to list —
  rendered with the W-2 styling.
- **Backfill.** The migration seeds the confirmed agent tiers and
  sets existing documents to their proposer's tier, except the
  owner-gated `profile/` and `decisions/` documents, which start at
  tier 1 (they were owner-approved). Existing proposals get the same
  treatment; existing tasks get `kb_refs = NULL`. Verified by the
  upgrade simulation in Tests.
- `/healthz` now reports `"slice": 6`.

**Not changed:** the KB-7 owner gate, curator-only apply/reject, the
plan gate, budget caps, approval rules, the boss lease. `kb_hygiene`
remains a curator/boss report and is deliberately **not** filtered —
it returns paths/titles of stale documents to its caller, as it did
in Phase 5; the plan did not scope filtering it, and the curator
needs the whole picture to curate. Tier range in v1 is 1–3.

## New and changed tools & endpoints

| Surface | Change |
| --- | --- |
| MCP `kb_read` | Now caller-aware: filtered by tier + compartment; restricted documents answer `kb_not_found`; document/summary views gain `sensitivity_tier`, `allowed_agents`, `compartment`, `categories` |
| MCP `kb_search` | Caller-aware: full hits only for visible documents; redacted stubs (`restricted`, `visible_to_agent_ids`) per the stub policy; hits gain `sensitivity_tier`, `compartment`, `categories` |
| MCP `check_in` | `kb_changes` filtered to visible documents; `next_kb_cursor` still advances over hidden changes |
| MCP `kb_propose` | New optional inputs `sensitivity_tier`, `allowed_agents`, `compartment`, `categories`; `people/` lint; proposal views gain the four trust fields |
| MCP `create_task` | New optional input `kb_refs` (KB paths); task views gain `kb_refs` |
| MCP `claim_task` | Reply gains `kb_context` (embedded visible refs) and `kb_refs_withheld` (named, never embedded) |
| MCP `replay_task` | The clone carries the original's `kb_refs` |
| REST `GET /api/kb`, `GET /api/kb/search` | Same filtering for Hermes (tier 1, both compartments by default) |
| REST `POST /api/kb/propose` | Accepts `sensitivity_tier`, `allowed_agents`, `compartment`, `categories` |
| REST `POST /api/tasks` | Accepts `kb_refs`; `POST /api/tasks/:id/claim` returns `kb_context` / `kb_refs_withheld` |
| Owner page `/owner/` | New trust section: tier form, compartments form, guard/stub settings form, W-1.9 visibility + exposure view |

Trust control lives **only** on the owner page: no agent-facing tool
can set a tier, a compartment assignment, the guard threshold or the
stub policy, so an agent cannot widen its own access.

## Environment

No new environment variables. Tiers, compartment assignments and the
guard/stub knobs are data, set on the owner page and stored in the
`relay_settings` table (key `trust`) and on the agent rows.

## Upgrade steps (owner's Mac)

Same shape as the Phase 5 upgrade — the migration is additive only:

1. `git pull` on the Mac.
2. `docker compose up -d --build` (or your usual rebuild). Migration
   `0005_phase6-trust` runs automatically at boot; existing tasks,
   approvals, KB, agents, rules, caps and OAuth grants are untouched
   — **no reconnects, grants persist** (proven in the Phase 6 upgrade
   simulation: a Phase-5-shaped database with seeded agents, KB
   documents, proposals and a task upgraded in place, with the
   backfilled tiers asserted row by row).
3. Re-run `./deploy/funnel.sh` — unchanged.
4. *(Optional)* check the trust section on `/owner/`: the seeded
   tiers (hermes 1, chatgpt/claude 2, muse 3) and the per-agent
   visibility view are already there. Nothing changes behaviour
   until the first restricted document exists — the backfill has
   already tiered the current KB, so **the five profile documents
   the bootstrap applied sit at tier 1** and are now Hermes-only
   until you say otherwise; that re-check was the plan's bootstrap
   tie-in, and it is worth a look before the bootstrap resumes.
5. Re-paste the **0.7.0 setup messages** below to each agent (Muse,
   Claude/Duet, Dots, Hermes). Agents on the 0.6.0 messages keep
   working — the tools are backward-compatible — but only the new
   messages teach the trust fields, stubs, and `kb_refs`.

**W-3.2 reminder:** the secret rotation from
[W-3](W3-SECURITY.md) is still owner action and still to do; this
upgrade does not touch it.

## Setup messages (protocol 0.7.0)

Paste the matching message to each agent after upgrading. They
supersede the 0.6.0 messages in [Phase 5](PHASE5.md).

### Muse (boss)

> You are connected to Relay, my personal agent hub, as Muse, its boss
> agent. Relay speaks protocol 0.7.0. Standing rules:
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
>    via `replay_of`. **Need-to-know context:** attach KB documents to
>    a task with `kb_refs` instead of copying facts into instructions.
>    At claim time Relay embeds the refs the claimer may see and names
>    the rest in their `kb_refs_withheld` — a withheld ref means that
>    agent cannot use that fact; route the task to an agent who can
>    (search stubs name them), or do that part yourself.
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
> 8. **Trust tiers (new in 0.7.0).** Every agent has a trust tier and
>    every KB document a sensitivity tier and a compartment; you are
>    tier 3, the least trusted, and personal-compartment only. You see
>    a document only when its sensitivity is at or below your tier (or
>    you are named in its `allowed_agents`) and it sits in one of your
>    compartments. A `kb_read` that answers `kb_not_found` may mean
>    "restricted", not "missing" — do not conclude a fact does not
>    exist. `kb_search` will not show you stubs by default; when a
>    fact you need is likely restricted, ask me or route the work to
>    Hermes (tier 1). When you propose, you may set `sensitivity_tier`
>    (defaults to your own tier, 3), `allowed_agents`, `compartment`
>    and `categories` — set them deliberately for anything sensitive.
>    `people/` proposals are linted: name, relationship and context
>    only — no emails, phone numbers or street addresses.
> 9. Never invent task ids, approval ids or proposal ids — use only ids
>    Relay returned to you. If a Relay call fails, tell me the error
>    rather than working around it silently.

### Claude / Duet (async agent)

> You are connected to Relay, my personal agent hub, as a cloud agent.
> Relay speaks protocol 0.7.0. Standing rules:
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
>    If the task carries `kb_refs`, your claim returns `kb_context` —
>    the attached documents you may see, bodies embedded — and
>    `kb_refs_withheld`, the attached paths you may not see: work
>    without those, and say in your result that context was withheld
>    rather than guessing at it. If you create a subtask, pass
>    `parent_task_id` (and `goal_id` when the task belongs to a goal)
>    so the delegation chain stays visible; Relay refuses chains that
>    run too deep. If a task needs a decision only I can make, use
>    `ask_owner` (kind "question" with options, or kind "approval" with
>    the exact action payload) and stop — my answer arrives in a later
>    check-in's `answers`. An approved approval returns the exact
>    payload I approved; execute it exactly as written. For a routine
>    low-risk approval you may pass a `category` label; if I set an
>    approval rule for you in that category, Relay auto-approves it —
>    the approved payload still arrives in `answers` first, and only
>    then may you execute it. To rerun a finished task, use
>    `replay_task` on the done task.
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
> 6. **Trust tiers (new in 0.7.0).** You are trust tier 2,
>    personal-compartment only. You see a KB document only when its
>    sensitivity tier is 2 or 3 (or you are named in its
>    `allowed_agents`). A `kb_read` answering `kb_not_found` may mean
>    "restricted", not "missing". In `kb_search`, a hit you may not
>    read comes back as a redacted stub — `restricted: true`, no
>    snippet, and `visible_to_agent_ids` naming who may use the fact:
>    route that part of the work to one of them instead of guessing.
>    When you propose, you may set `sensitivity_tier` (defaults to
>    your tier, 2), `allowed_agents`, `compartment` and `categories`.
>    `people/` proposals are linted: name, relationship and context
>    only. Note: Relay's combination guard notifies me when an agent
>    below tier 1 is served several sensitive documents (travel,
>    location, routine, people) in a day — read what you need, not
>    everything you can.
> 7. Never invent ids — use only ids Relay returned to you. If a Relay
>    call fails, tell me the error rather than working around it
>    silently.

### Dots (backup boss)

> You are connected to Relay, my personal agent hub, as Dots, its backup
> boss. Relay speaks protocol 0.7.0. Standing rules:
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
>    (Relay caps chain depth). Attach KB documents with `kb_refs`
>    instead of copying facts into instructions: at claim time Relay
>    embeds the refs the claimer may see and names the rest in
>    `kb_refs_withheld` — a withheld ref means that agent cannot use
>    that fact, so route accordingly. If Relay answers
>    `plan_gate_required`, the goal needs my approved plan first: raise
>    it with `ask_owner` (kind "approval", `action_payload` = the plan
>    text beginning `PLAN for goal <goal_id>:`), then pass the approval
>    id as `plan_approval_id` when creating.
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
> 7. **Trust tiers (new in 0.7.0).** You are trust tier 2,
>    personal-compartment only. You see a KB document only when its
>    sensitivity tier is 2 or 3 (or you are named in its
>    `allowed_agents`). A `kb_read` answering `kb_not_found` may mean
>    "restricted", not "missing". In `kb_search`, a hit you may not
>    read comes back as a redacted stub — `restricted: true`, no
>    snippet, and `visible_to_agent_ids` naming who may use the fact:
>    when you are routing, that list is how you pick the agent for a
>    task that needs the fact. When you propose, you may set
>    `sensitivity_tier` (defaults to your tier, 2), `allowed_agents`,
>    `compartment` and `categories`. `people/` proposals are linted:
>    name, relationship and context only. Relay's combination guard
>    notifies me when an agent below tier 1 is served several
>    sensitive documents (travel, location, routine, people) in a
>    day — read what you need, not everything you can.
> 8. Never invent ids — use only ids Relay returned to you. If a Relay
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
> - **Trust tiers (new in 0.7.0).** You are trust tier 1 and, by
>   default, the only agent assigned both compartments (personal and
>   work) — you can read everything unless the owner reassigns you.
>   Proposals now carry `sensitivity_tier`, `allowed_agents`,
>   `compartment` and `categories`; applying a proposal writes those
>   fields onto the document exactly as proposed, on creates and on
>   updates. Curate them like the body: a proposal that quietly widens
>   a document (lower sensitivity number = *more* restricted — tier 1
>   is the most restricted; a *higher* number shares it more widely)
>   deserves the same scrutiny as a content change, and anything that
>   looks wrong goes to the owner, not into the KB. Your own proposals
>   (`POST /api/kb/propose`) accept the same four fields; your default
>   sensitivity is your tier, 1. `people/` proposals are linted
>   server-side (name, relationship, context only) — a
>   `kb_invalid_request` naming W-1.8 means the proposal broke that
>   rule, whoever sent it.
> - **KB hygiene:** poll `GET /api/kb/hygiene` on your curation runs.
>   It lists stale documents (older than `KB_STALE_DAYS`, default 90)
>   and pending proposals that conflict with the current document.
>   The report never changes anything: act on it only through the
>   ordinary propose/apply flow, and surface anything that looks wrong
>   to the owner rather than deleting it. (Hygiene is unfiltered — it
>   reports on the whole KB, which is why it is yours.)
> - **Replay:** `POST /api/tasks/:id/replay` `{assignee_agent_id?}`
>   clones a done task as a new open task with the original title and
>   instructions; the clone's `replay_of` and the original's
>   `replayed_as` link the pair. The clone also carries the original's
>   `kb_refs`.
> - Tasks you create over REST (`POST /api/tasks`) accept
>   `parent_task_id`, `goal_id`, `plan_approval_id` and `kb_refs` with
>   the same semantics as MCP: unknown parents are an error, chains
>   past the hop limit are refused, and a gated goal needs an approved
>   plan. When you claim a task (`POST /api/tasks/:id/claim`), the
>   reply's `kb_context` embeds the attached documents you may see and
>   `kb_refs_withheld` names the ones you may not — surface a withheld
>   ref to the owner rather than working around it. Your own work is
>   usually a leaf — expect to be assigned tasks, not to fan out.
>   Assignments to a capped agent (including you) are refused with
>   `agent_capped`.
> - Read with `GET /api/kb?path=…` and `GET /api/kb/search?q=…`;
>   propose with `POST /api/kb/propose` under the same rules as
>   everyone else. `/api/ask` accepts a `category` with the same
>   approval-rule semantics as MCP.

## Deferred and limitations

- **Exposure history starts at this upgrade.** Serves before Phase 6
  were not recorded as `kb.served` events, so the exposed-to lists
  under-report the past: a document every agent read in Phase 5 shows
  "nobody yet" until someone is served it again. The flag is exact
  from the upgrade onward.
- **`kb_hygiene` is unfiltered** (see above): paths and titles of
  stale documents are visible to any agent that calls it. Accepted
  for v1 — the curator is its real user — and noted here rather than
  silently left.
- **Tier range is 1–3** in v1, matching the confirmed assignments.
  Finer gradations wait for a real need.
- **The combination guard is a notice, not a block.** It never
  withholds a document; it tells the owner once a day. Blocking on
  combinations would need the owner in the read path, which the
  plan explicitly avoided.
- Wishlist items still deferred, unchanged from Phase 5: #2
  recurring goals (needs a scheduler design), #3 glasses input
  (external VisionClaw dependency), #7 second opinions (needs merge
  semantics), #9 stuck-while-checking-in detection (needs per-task
  progress signals), and price ranking for #1 (no cost data exists).

## Tests

`test/phase6.test.ts` (13 tests) drives the real server over HTTP
against a real Postgres with the real MCP SDK client: the tool
surface and protocol 0.7.0 (`/healthz` slice 6, the new `kb_propose`
and `create_task` input fields); the **full visibility matrix** —
seeded documents at sensitivities 1/2/3, one tier-1 document with an
`allowed_agents` exception, one work-compartment document, read and
listed by hermes, chatgpt, claude and muse with exactly the expected
allow/deny per cell; **kb_search** — full hits for hermes, stubs with
the right `visible_to_agent_ids` for a tier-2 caller, nothing at all
cross-compartment, no stubs for tier 3 until the owner enables them
through the real settings form, then stubs; **REST/MCP parity** for
Hermes on read and search; the **change feed** — an invisible and a
visible change after a baseline cursor deliver only the visible one,
and the next cursor has advanced past both; **proposal fields** —
defaults (proposer's tier), explicit overrides, apply preservation,
the proposer losing read access to its own tier-1 document, and
invalid tier/compartment values refused with `kb_invalid_request`
over REST; the **people/ lint** — email, phone, street address and
over-length bodies each rejected naming W-1.8 and the specific rule,
a clean people fact accepted; **kb_refs** — a claim embedding exactly
the visible ref and naming the restricted and nonexistent ones, and
the REST twin for Hermes; the **combination guard** — two sensitive
serves stay silent, the third raises exactly one owner notice, a
fourth serve the same day does not re-notify, and Hermes (tier 1)
reading all four raises nothing; the **owner controls and
dashboard** — the tier form moving Duet to tier 1 and back
(behaviourally: a tier-1 read opens and closes), the compartments
form opening the work compartment to Muse and closing it again,
and the W-1.9 view showing Muse in topics/s3's exposed-to list and
absent from topics/s1's; and the **live-upgrade simulation** — a
Phase-5-shaped database (migrations 0000–0004 applied by hand,
seeded agents including an unknown one, KB documents from each
tier's proposer plus an owner-gated profile document, two pending
proposals, one task) upgraded in place by `runMigrations`: agent
tiers seeded (unknown agent NULL), document tiers backfilled by
proposer with the profile document at tier 1, proposal tiers
backfilled, `kb_refs` NULL, `relay_settings` present — and the
upgraded database then enforcing visibility through the Hub (muse
refused the profile document, hermes reading it). The earlier
suites (65 tests) stay green, updated only for the protocol bump —
**78/78 in total**.
