# Phase 4 — Orchestration

Phase 4 turns four connected agents into an organization: one boss at a
time (held under a lease, with failover), delegation that cannot loop
forever (hop limits), an owner-approved plan before a goal fans out too
far (the plan gate), a registry of how each agent actually wakes up, and
backups with a path off the laptop. Protocol version is now **0.5.0**.
Phase 3 is complete — the owner upgraded the live deployment to 0.4.0,
moved every agent to the 0.4.0 setup messages, and declared the phase
done; only the Gate G3 end-to-end demo remains, owner-side, and it can be
run any time on the live hub.

## What changed

- **Boss lease (TK-5).** A singleton `boss_lease` row (additive migration
  `0003_phase4-orchestration.sql`): holder, expiry, and a `goal_brief`.
  Two new MCP tools — `boss_status` (`readOnlyHint: true`) and
  `boss_claim` — plus a `boss` field on every `check_in` reply and a
  read-only `GET /api/boss` for Hermes. Mechanics below.
- **Delegation chains (TK-4, TK-10).** Tasks gain `parent_task_id`,
  `goal_id` and a server-computed `hop_count`, accepted by `create_task`
  (MCP and REST) and returned in every task view. Hop limit below.
- **Plan gate (TK-6).** Creating a task under a `goal_id` that already
  has `PLAN_GATE_THRESHOLD` open or claimed tasks requires an
  owner-approved plan approval. Rules below.
- **Wake registry (AG-1).** Agents gain `wake_mode` and
  `expected_cadence_minutes`, seeded per agent id at first check-in. The
  current boss's `check_in` reply carries an `agents` roster with a
  `stale` flag per agent; the `/spike/status` page shows the same roster
  (plus the boss lease) to the owner.
- **Backups.** `scripts/backup.sh` / `scripts/restore.sh`, an optional
  compose `backup` profile that dumps nightly, and the home-box
  migration runbook below.
- **Webhooks:** `boss.claimed` (with a `failover` flag and the previous
  holder) and `plan_gate.required` join the existing fire-and-forget
  `WEBHOOK_URL` events.
- `/healthz` now reports `"slice": 4`. The OAuth endpoints, task leases,
  approvals, KB tools and their shapes are unchanged; the migration is
  additive only, so the upgrade applies cleanly on the live Phase 3
  database (verified by the upgrade simulation in Tests).

## The boss lease and failover (TK-5)

Boss duties are held under a lease, exactly like task claims:

- `boss_claim` succeeds when the lease is **free, expired, or already
  the caller's** (a renewal — it pushes the expiry out and may update
  the brief). While another agent's lease is live it fails with
  `boss_held`, naming the holder and the expiry. That error is the
  backup boss's signal to stand down; there is no preemption.
- Lease length is `BOSS_LEASE_MINUTES` (default **10**). The boss renews
  by claiming again — Muse's setup message has it renew on its
  scheduled check-ins, so a live boss never lapses by accident, and a
  dead one is replaceable within one lease length.
- **The goal brief is the failover payload.** `boss_claim` accepts a
  `goal_brief` — a short statement of what the boss is working toward.
  When a claim takes over from a *different* previous holder, the
  response has `failover: true` and returns `previous_holder_agent_id`
  and `previous_goal_brief`, and the stored brief carries over unless
  the new boss replaces it. A successor reconstructs intent from the
  brief plus the open tasks in its next `check_in`, instead of starting
  cold.
- `check_in`'s `boss` field — `{holder_agent_id, expires_at,
  you_are_boss}` — gives every agent lease visibility for free.
  `boss_status` adds the stored `goal_brief` for anyone who asks.
- **Who should hold the lease is policy, not enforcement.** Relay lets
  any agent claim a free or expired lease. Muse-primary /
  Dots-backup lives in the setup messages below: Dots is told to claim
  only when the lease is free or expired (which is also all Relay would
  let it do), and Muse reclaims the same way when it returns.

## Delegation chains and hop limits (TK-4, TK-10)

- `create_task` accepts `parent_task_id` and `goal_id`. An unknown
  `parent_task_id` is an explicit `task_parent_not_found` error — a
  chain is never silently started from a typo.
- `hop_count` is **server-computed**: 0 for a root task,
  `parent.hop_count + 1` otherwise. Callers cannot set it. Creating a
  task whose hop count would exceed `MAX_HOPS` (default **4**) fails
  with `hop_limit_exceeded` — the delegating agent is told to do the
  work itself instead. (The PRD's TK-10 text says "default 3"; the
  Phase 4 build brief set the shipped default to 4, and it is one env
  var either way.)
- `check_in` task entries stay slim (`id`/`title`/`instructions`) — the
  chain fields ride on the `create_task` / `claim_task` outputs and the
  REST task list, where the delegating agent actually needs them.

## The plan gate (TK-6)

Delegation under a goal is free until it isn't:

- Tasks created with a `goal_id` fan out freely while fewer than
  `PLAN_GATE_THRESHOLD` (default **3**) tasks for that goal are **open
  or claimed** at once. Done tasks stop counting, so the gate measures
  live fan-out, not history.
- Creating one more requires `plan_approval_id`: the id of an approval
  (the Phase 2 approvals table) that
  1. was raised by the **same agent** now creating,
  2. has kind `approval`,
  3. is decided `approved`, and
  4. has an `action_payload` that **names the goal_id**.
- The payload convention is the plan itself, as text, beginning
  **`PLAN for goal <goal_id>:`** — e.g. `PLAN for goal alaska-v2:
  research hotels, draft the day plan, book nothing without asking`.
  Because the approval binds to the payload's hash (AP-6), the owner
  approves the exact plan text; the gate check is simply that the
  approved text names this goal.
- One qualifying approval covers further creations for that goal while
  it stays approved — approvals do not un-approve, and the Phase 2
  expiry applies only while an item is still pending, so an approved
  plan does not lapse mid-goal.
- Without a qualifying approval, creation fails with
  `plan_gate_required` (the error text tells the agent exactly how to
  raise the plan) and a `plan_gate.required` webhook fires. Root tasks
  — no `goal_id` — are never gated.

## Wake registry — honest semantics (AG-1)

Phase 0 verified (see [Analysis](ANALYSIS.md)) that **no external wake
mechanism exists for any of these agents**: there is no API by which
Relay can make Muse, Dots or Duet do anything. Each agent arrives on
its own machinery — Muse on its scheduled jobs, Dots on its own
scheduled tasks, Duet on background passes whose cadence Duet controls,
Hermes on a local cron. So Phase 4's "wake adapters" are a **registry,
not a dispatcher**: Relay records how each agent wakes so the boss can
tell a quiet agent from a missing one.

| Agent | `wake_mode` | Expected cadence | Meaning |
| --- | --- | --- | --- |
| `muse` | `scheduled` | 30 min | Woken by its own scheduled check-in jobs |
| `dots` | `scheduled` | — (null) | Its own scheduled tasks; interval is Dots' business |
| `duet` | `background` | — (null) | Checks in on its platform's background passes |
| `hermes` | `local` | — (null) | Local cron on the owner's machine |
| anyone else | `none` | — (null) | No expectation recorded |

- Seeds apply at an agent's first check-in. `WAKE_CONFIG` (JSON keyed by
  agent id, e.g. `{"dots":{"wake_mode":"scheduled",
  "expected_cadence_minutes":45}}`) overrides a seed; a value stored on
  the agent row wins over both.
- `stale` = the last check-in is older than **2× the expected cadence**.
  With a null cadence an agent is never stale — Relay refuses to invent
  an expectation a platform never promised.
- The roster rides in `check_in` **only for the current boss** (the one
  agent routing around silence); everyone else's reply omits the
  `agents` field entirely. The owner sees the roster and the boss lease
  on `/spike/status`.

## Backups and restore

- `scripts/backup.sh` writes `relay-<UTC timestamp>.sql.gz` (a gzipped
  `pg_dump`) into `BACKUP_DIR` (default `./backups`) and prunes to the
  newest `BACKUP_KEEP` (default **14**). It uses `DATABASE_URL` when
  set; on the host, with no `DATABASE_URL`, it dumps through
  `docker compose exec postgres`. Any failure exits non-zero and prunes
  nothing.
- `scripts/restore.sh <dump> --yes` restores into `DATABASE_URL`. It is
  deliberately unfriendly: without `--yes` it prints what it *would*
  destroy and exits non-zero. A restore drops and recreates the target's
  `public` schema — point it at the wrong database and that database is
  gone.
- **Nightly, unattended:** the compose file has an optional `backup`
  profile (not started by default) that loops the backup script every
  24h inside the compose network, writing to `./backups` on the host:
  `docker compose --profile backup up -d`.
- Dumps are local files, $0, no third-party storage. They contain the
  whole hub (tasks, approvals, KB, OAuth state) in plaintext SQL —
  treat the folder like a password file, and copy it to storage you
  already own (an external drive, a second machine) if you want an
  off-box copy. Encrypted/off-box upload automation is not built; the
  PRD's nightly-encrypted-backup line remains future work.

## Home-box migration runbook

Moving Relay from the laptop to an always-on home machine. Unlike a
phase upgrade, this **does** change the public URL — the `*.ts.net`
hostname follows the machine name — so agents reconnect once. Plan a
quiet ten minutes.

1. **Stop the old hub first.** On the Mac: `docker compose down`. Two
   live hubs would fork the task list and the boss lease; never run
   both.
2. **Take a final backup on the Mac:** `sh scripts/backup.sh` (uses the
   compose path), and copy `backups/` (latest dump), `.env`, and this
   repo to the new box.
3. **Prepare the new box:** install Docker (with Compose) and
   Tailscale, `tailscale up`, clone/pull the repo, copy in `.env` and
   the dump.
4. **Fix `PUBLIC_URL` in `.env`** to the new machine's name —
   `https://<new-machine>.<your-tailnet>.ts.net` — *before* first boot.
   OAuth discovery/issuer metadata is built from it; booting with the
   old value mints wrong metadata.
5. **Start the database and restore:** `docker compose up -d postgres`.
   The compose Postgres is not published on the host, so restore from
   inside the network using the compose `postgres` service with its
   entrypoint replaced by the restore script:
   `docker compose run --rm --entrypoint sh -e DATABASE_URL=postgres://relay:<password>@postgres:5432/relay -v "$PWD/backups:/backups" -v "$PWD/scripts:/scripts:ro" postgres /scripts/restore.sh /backups/<dump> --yes`
   (the `<password>` is `POSTGRES_PASSWORD` from `.env`). Piping the
   dump into `psql` via `docker compose exec` instead has the same
   effect.
6. **Start Relay and expose it:** `docker compose up -d --build`, then
   `./deploy/funnel.sh` on the new box.
7. **Reconnect every agent** with the new MCP URL
   (`https://<new-machine>.<your-tailnet>.ts.net/mcp`) — grants are
   bound to the old issuer, so each agent does one fresh consent, then
   gets the current (0.5.0) setup message pasted. Hermes needs its REST
   base URL updated in its local config (the `HERMES_TOKEN` itself
   carries over in `.env`).
8. **Owner phone:** open the new `/owner/` once and re-add it to the
   Home Screen (the icon points at the old origin otherwise), and
   re-enable notifications there — push subscriptions belong to the old
   origin. VAPID keys carry over in `.env`, so no key regeneration.
9. **Verify:** `/healthz` answers, `/spike/status` shows your tasks,
   approvals, KB and roster, and one check-in per agent lands. Only
   then wipe or repurpose the Mac stack.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `BOSS_LEASE_MINUTES` | 10 | Boss lease length |
| `MAX_HOPS` | 4 | Max task `hop_count`; deeper creation is refused |
| `PLAN_GATE_THRESHOLD` | 3 | Open/claimed tasks per goal before the plan gate engages |
| `WAKE_CONFIG` | — | JSON per-agent wake-registry overrides |
| `BACKUP_DIR` | `./backups` | Where `scripts/backup.sh` writes dumps |
| `BACKUP_KEEP` | 14 | How many dumps to keep |

## Upgrade steps (owner's Mac)

Same shape as the Phase 3 upgrade — the migration is additive only:

1. `git pull` on the Mac.
2. `docker compose up -d --build` (or your usual rebuild). The new
   migration runs automatically at boot; existing tasks, approvals, KB,
   agents and OAuth grants are untouched — **no reconnects, grants
   persist** (proven in the Phase 4 upgrade simulation: a Phase 3-shaped
   database with live rows upgraded in place, and a task created before
   the upgrade gained a hop-1 child after it).
3. Re-run `./deploy/funnel.sh` — unchanged; `/api` stays tailnet/local
   only.
4. *(Optional)* enable nightly backups:
   `docker compose --profile backup up -d`.
5. Re-paste the **0.5.0 setup messages** below to each agent (Muse,
   Claude/Duet, Dots, Hermes). Agents on the 0.4.0 messages keep working
   — the Phase 3 tools are unchanged — but only the new messages teach
   the boss lease, delegation etiquette and the plan gate.

No new required environment variables; the Phase 4 knobs above are all
optional.

## Setup messages (protocol 0.5.0)

Paste the matching message to each agent after upgrading. They supersede
the 0.4.0 messages in [Phase 3](PHASE3.md).

### Muse (boss)

> You are connected to Relay, my personal agent hub, as Muse, its boss
> agent. Relay speaks protocol 0.5.0. Standing rules:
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
> 3. **Delegation:** break goals into tasks with `create_task`. Set
>    `goal_id` on every task that belongs to a goal, and
>    `parent_task_id` when a task is a subtask of another — Relay tracks
>    the chain and refuses chains deeper than the hop limit, so keep
>    chains shallow and do leaf work yourself. When a goal already has
>    several open tasks, Relay's plan gate will refuse more until I
>    approve a plan: raise it with `ask_owner` (kind "approval",
>    `action_payload` = the plan text, beginning `PLAN for goal
>    <goal_id>:`), and once I approve, pass that approval's id as
>    `plan_approval_id` on further creates for the goal.
> 4. `answers` in a check-in reply are my decisions on things you asked
>    via `ask_owner` — act on them. An approved approval returns the
>    exact `action_payload` I approved; execute it exactly as written,
>    never an amended version. If something needs my decision, use
>    `ask_owner` (kind "question" with options, or kind "approval" with
>    the exact action payload) instead of guessing — then stop and wait
>    for the answer at a later check-in.
> 5. Relay has a shared knowledge base. Before answering from memory
>    about my preferences, past decisions or ongoing topics, check it:
>    `kb_search` to find, `kb_read` to fetch. When you learn something
>    durable, share it with `kb_propose` (kind "create", or "update"
>    with the `base_version` you read). A proposal is not a write:
>    Hermes curates the KB, so never assume a proposal was applied —
>    check with `kb_read` or watch your `kb_changes`. Paths under
>    `profile/` and `decisions/` are my private namespaces: proposals
>    there also need my approval before Hermes can apply them.
> 6. Never invent task ids, approval ids or proposal ids — use only ids
>    Relay returned to you. If a Relay call fails, tell me the error
>    rather than working around it silently.

### Claude / Duet (async agent)

> You are connected to Relay, my personal agent hub, as a cloud agent.
> Relay speaks protocol 0.5.0. Standing rules:
> 1. Whenever you start work for me, and whenever I ask you to check in,
>    call Relay's `check_in` tool with status "idle" (or "working" if
>    you are mid-task). Duet: also check in on your own background
>    passes — your cadence is yours, and Relay works with it. Remember
>    the `next_kb_cursor` from each reply and pass it back as
>    `kb_cursor` next time; `kb_changes` tells you which knowledge-base
>    documents changed since you last looked.
> 2. Tasks assigned to you appear in the check-in reply. To work one:
>    `claim_task`, do the work, then `post_result` with a clear summary.
>    If you create a subtask, pass `parent_task_id` (and `goal_id` when
>    the task belongs to a goal) so the delegation chain stays visible;
>    Relay refuses chains that run too deep. If a task needs a decision
>    only I can make, use `ask_owner` (kind "question" with options, or
>    kind "approval" with the exact action payload) and stop — my answer
>    arrives in a later check-in's `answers`. An approved approval
>    returns the exact payload I approved; execute it exactly as
>    written.
> 3. The `boss` field in your check-in names the current boss. You are
>    not the boss and never need to claim the boss lease — route
>    requests for new work to me or to the boss, and just work your own
>    tasks.
> 4. Relay has a shared knowledge base: `kb_search` to find, `kb_read`
>    to fetch — check it before answering from memory about my
>    preferences, decisions or ongoing topics. Share durable learnings
>    with `kb_propose` (kind "create", or "update" with the
>    `base_version` you read). A proposal is not a write: Hermes curates
>    the KB, so never assume a proposal was applied. Paths under
>    `profile/` and `decisions/` additionally need my approval.
> 5. Never invent ids — use only ids Relay returned to you. If a Relay
>    call fails, tell me the error rather than working around it
>    silently.

### Dots (backup boss)

> You are connected to Relay, my personal agent hub, as Dots, its backup
> boss. Relay speaks protocol 0.5.0. Standing rules:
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
>    is back and the lease has lapsed, it reclaims the same way.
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

### Hermes (local executor + curator, over REST)

Hermes runs locally and uses the REST API with the `HERMES_TOKEN` bearer
— no setup message to paste; this is the contract its local configuration
should encode:

> - Check in with `POST /api/check-in` `{status, kb_cursor}`: it returns
>   your tasks, my answers to your `/api/ask` requests, the KB change
>   feed (`kb_changes` / `next_kb_cursor`), and the `boss` field naming
>   the current lease holder — persist the cursor between runs and pass
>   it back.
> - **You are not the boss and never claim the lease** (there is no REST
>   claim; the lease lives on MCP). `GET /api/boss` is your read-only
>   view of the holder, expiry and goal brief, if you ever need to know
>   who is routing work.
> - **You are the KB curator** — unchanged from 0.4.0: poll pending
>   proposals and apply (`POST /api/kb/proposals/:id/apply`) or reject
>   (`POST /api/kb/proposals/:id/reject` `{note}`) each one, faithfully
>   and attributed. `profile/` and `decisions/` proposals additionally
>   wait on the owner's approval (`kb_owner_approval_required` until
>   approved) — never work around the gate.
> - Tasks you create over REST (`POST /api/tasks`) accept
>   `parent_task_id`, `goal_id` and `plan_approval_id` with the same
>   semantics as MCP: unknown parents are an error, chains past the hop
>   limit are refused, and a gated goal needs an approved plan. Your own
>   work is usually a leaf — expect to be assigned tasks, not to fan
>   out.
> - Read with `GET /api/kb?path=…` and `GET /api/kb/search?q=…`; propose
>   with `POST /api/kb/propose` under the same rules as everyone else.

## Gate G4 — 10 goals done through delegation (longitudinal)

G4 is not a five-minute demo like G1–G3: it passes when **ten real goals
have been completed through delegation** — a boss routing subtasks to
other agents, results posted back up the chain — in ordinary use over
time. The machinery is all in this phase; what remains is mileage. Two
things to run once, early, to shake it down:

**First delegation (shake-down).**
1. Give Muse a small real goal in chat ("plan Saturday's errands").
   Muse claims the boss lease with a brief naming the goal, creates a
   root task with a `goal_id`, and delegates at least one subtask with
   `parent_task_id` to another agent (Hermes for anything local).
2. The assignee claims and completes its subtask; Muse completes the
   root from the posted results. Check `/spike/status`: the chain, the
   lease holder and the roster all read true.
3. Push the goal past three open tasks once, deliberately: Muse hits
   `plan_gate_required`, raises the plan via `ask_owner`, your phone
   buzzes, you approve, and fan-out resumes with `plan_approval_id`.

**Failover drill.**
1. While Muse holds the lease mid-goal, tell it to stand down (or
   simply wait out `BOSS_LEASE_MINUTES`, default 10, without it
   renewing).
2. Ask Dots to check in and claim the boss lease. Its claim reports
   `failover: true` with Muse's `previous_goal_brief`; Dots reads the
   brief and the open tasks, and continues routing the same goal.
3. Bring Muse back: after Dots' lease lapses (or the goal completes),
   Muse claims again and resumes. No task was lost, no goal restarted —
   that is the drill passing.

After that, G4 is bookkeeping: count goals whose root task completed
with at least one delegated subtask, and the gate passes at ten.

## Tests

`test/phase4.test.ts` (7 tests) drives the real server over HTTP against
a real Postgres with the real MCP SDK client: the boss tool surface and
protocol 0.5.0 (including the `check_in` boss field and no roster for a
non-boss); the full lease story — claim, `boss_held` for a second agent,
renewal extending the expiry and updating the brief, forced lapse,
failover claim returning the previous holder and their brief, and the
`boss.claimed` webhook with `failover: true`; the roster — wake-mode
seeds (Muse scheduled/30, Dots scheduled/null), staleness after the
boss's view of Muse passes 2× cadence, and the status page's roster
section; delegation chains — hop counts 0→4 computed server-side, hop 5
refused with `hop_limit_exceeded`, unknown parent refused with
`task_parent_not_found`; the plan gate — three free creations, the
fourth refused with `plan_gate_required` (plus its webhook), a
wrong-goal approval and another agent's approval both refused, the
right approved plan unlocking creation and covering further tasks; the
REST `/api/boss` (401 without the bearer, the live holder with it); and
the backup/restore scripts — a dump of the suite's own database, a
restore refused without `--yes`, a restore into a scratch database where
a known task row and the boss lease survive, and pruning to
`BACKUP_KEEP`. The earlier suites (41 tests) stay green, updated only to
expect protocol 0.5.0 — **48/48 in total**. A boot smoke test on a fresh
database (real `dist/index.js` entrypoint: migrations apply, the full
DCR → consent → token flow works, `check_in` returns 0.5.0 with the boss
field, all twelve tools listed) and a live-upgrade simulation (Phase
3-shaped database + seeded task/approval/KB document/OAuth grant →
migration applies, every row intact, the seeded task accepts a hop-1
child and the lease is claimable) were also run for this phase.
