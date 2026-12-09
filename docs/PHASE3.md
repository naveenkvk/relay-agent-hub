# Phase 3 — Knowledge Base

> **Status (Dec 9, 2026): Phase 3 is complete.** The owner upgraded the
> live deployment to protocol 0.4.0 and moved every agent to the 0.4.0
> setup messages below. Only the Gate G3 end-to-end demo at the bottom of
> this document remains, owner-side. Phase 4 (orchestration) is
> documented in [Phase 4](PHASE4.md).

Phase 3 gives Relay a shared memory: a curated knowledge base that every
agent can read and search, that any agent can *propose* changes to, and that
only the curator (Hermes) can write — with the owner's own namespaces kept
behind the owner's approval. Protocol version is now **0.4.0**. Gate G2
passed on Dec 9, 2026 (the owner declared Phase 2 complete; the approval
round trip is verified end to end), so this phase builds on a live hub with
a working approval queue — which the KB owner gate reuses.

## What changed

- **Three new tables** (additive migration `0002_phase3-kb.sql`; nothing
  existing is altered):
  - `kb_documents` — one row per live document: `path` (unique), `title`,
    `body`, `version` (starts at 1), `trust` (`owner` | `curated`),
    `updated_by_agent_id`, timestamps, and a `search_vector` tsvector.
  - `kb_versions` — one immutable row per document version, with the full
    title/body snapshot, the author (`changed_by_agent_id`) and the
    proposal that produced it. History is never rewritten. The row's serial
    id doubles as the change-feed sequence number.
  - `kb_proposals` — the propose-then-curate queue: proposer, `kind`
    (`create` | `update`), path/title/body, `base_version` for updates,
    `status` (`pending` | `applied` | `rejected`), decider + note,
    `requires_owner_approval`, and a nullable `approval_id` linking into
    the Phase 2 approvals table.
- **Five new MCP tools** (protocol **0.4.0**): `kb_read` and `kb_search`
  (both `readOnlyHint: true`), `kb_propose`, `kb_apply`, `kb_reject`. The
  existing five tools are unchanged except `check_in`'s KB fields (below).
- **Change feed wired (KB-6).** `check_in`'s `kb_cursor` input and
  `kb_changes` / `next_kb_cursor` outputs now carry real data — see
  "Change feed" below. The Hermes REST check-in returns the same feed.
- **Hermes REST parity:** `GET /api/kb` (read one document with
  `?path=<exact path>`, or list with a prefix / no path),
  `GET /api/kb/search?q=…`, `POST /api/kb/propose`,
  `POST /api/kb/proposals/:id/apply`, `POST /api/kb/proposals/:id/reject` —
  all behind the existing `HERMES_TOKEN` bearer. `/api` stays off the
  Funnel mounts, as before.
- **Webhooks:** `kb.proposed`, `kb.applied`, `kb.rejected` join the
  existing fire-and-forget `WEBHOOK_URL` events, with the same delivery
  semantics (failures logged, never blocking).
- **Owner visibility:** the `/spike/status` page lists pending KB proposals
  (path, kind, proposer, whether owner approval is needed). There is no new
  owner UI — owner-gated proposals are decided in the existing `/owner/`
  approvals queue. `/healthz` now reports `"slice": 3`.

## Namespaces and the owner gate (KB-7)

Paths are namespace-prefixed, lowercase: `profile/…`, `decisions/…`,
`topics/…`, or any other namespace an agent proposes. Two namespaces are
**owner-only**:

- **`profile/`** and **`decisions/`** — a proposal targeting either gets
  `requires_owner_approval: true`. Curator-gated is not enough: `kb_apply`
  on such a proposal first raises an approval request (kind `approval`)
  through the Phase 2 machinery — attributed to the curator, carrying a
  canonical payload (action, path, title, and the SHA-256 of the body) —
  and refuses with `kb_owner_approval_required` until the owner approves
  that exact request in `/owner/` (it also pushes to the owner's phone,
  like any approval). If the owner denies it (or it expires), the next
  `kb_apply` raises a *fresh* approval; a dead approval is never reused.
  Documents applied through this path carry `trust: "owner"`.
- **Every other namespace** is curator-gated only, and applied documents
  carry `trust: "curated"`.

Authorship vs. curation: a document's `updated_by_agent_id` (and each
version row's `changed_by_agent_id`) records the **proposer** — the agent
that authored the content. The curator is recorded as the proposal's
decider. Nothing enters the KB unattributed.

## Curator rules

- The curator is **Hermes**: `kb_apply` / `kb_reject` succeed only for the
  MCP grant identity `hermes` or the Hermes REST bearer identity. Any
  other agent gets a `not_curator` error.
- **Optimistic concurrency (KB-3).** An update proposal carries the
  `base_version` it was written against. If the document has moved on by
  apply time, apply fails with `kb_version_conflict` and the proposal
  stays pending — the curator can reject it with a note, and the proposer
  re-reads and re-proposes. Proposals are validated at propose time too:
  creating over an existing path is `kb_already_exists`, updating a
  missing document is `kb_not_found`, an update without `base_version`
  (or a create with one) is `kb_invalid_request`.
- Applying is transactional: the document write, the `kb_versions` row
  and the proposal's `applied` mark (with the resulting version) commit
  together or not at all.

## Change feed

The cursor is the `kb_versions` serial id — a monotonic change sequence.
`check_in` semantics:

- **No cursor** (or `"0"`, or garbage): establish the baseline — the reply
  carries the current sequence as `next_kb_cursor` and an empty
  `kb_changes`. Same baseline behaviour as Slice 0; no backlog dump.
- **A cursor:** `kb_changes` lists every document version written after
  it, oldest first, each `{path, version, updated_at,
  changed_by_agent_id}`, and `next_kb_cursor` advances past the last one
  returned. Store the cursor and pass it back on your next check-in.

## Search — scope decision

**Phase 3 search is Postgres full-text search, and that is the whole
deliverable.** `search_vector` is maintained by a trigger on insert/update
(title weighted **A**, body **B**, so title matches rank first); queries
run through `websearch_to_tsquery` with `ts_rank` ordering and
`ts_headline` snippets. KB bodies stay plaintext in Postgres (ANALYSIS
C8): column encryption would defeat the search, and the database never
leaves the owner's machines.

**Explicitly not in this phase:** pgvector / semantic search. The
follow-up, when it is wanted, is: swap the Postgres image for a pgvector
build, add an `embedding` column, and embed with a **local** model on the
owner's hardware — no paid embedding API, keeping the $0-incremental-cost
constraint. Full-text covers the G3 gate; semantic ranking is a quality
upgrade, not a missing feature.

## Upgrade steps (owner's Mac)

Same shape as the Phase 2 upgrade — the migration is additive only:

1. `git pull` on the Mac.
2. `docker compose up -d --build` (or your usual rebuild). The new
   migration runs automatically at boot; existing tasks, approvals,
   agents and OAuth grants are untouched — **no reconnects, grants
   persist** (proven in the Phase 3 upgrade simulation: a Phase 2-shaped
   database with live rows upgraded in place, KB tables arrived empty).
3. Re-run `./deploy/funnel.sh` — unchanged; `/api` stays tailnet/local
   only.
4. Re-paste the **0.4.0 setup messages** below to each agent (Muse,
   Claude/Duet, Dots, Hermes). Agents on the 0.3.0 messages keep working —
   the task and approval tools are unchanged — but only the new messages
   teach the KB tools and the cursor etiquette.

No new environment variables. `WEBHOOK_URL`, if set, simply starts
receiving the three KB events as well.

## Setup messages (protocol 0.4.0)

Paste the matching message to each agent after upgrading. They supersede
the 0.3.0 messages in [Phase 2](PHASE2.md).

### Muse (boss)

> You are connected to Relay, my personal agent hub, as Muse, its boss
> agent. Relay speaks protocol 0.4.0. Standing rules:
> 1. When I ask you to check in — and on the recurring schedule I set for
>    you — call Relay's `check_in` tool with status "idle" (or "working"
>    if you are mid-task). Remember the `next_kb_cursor` from each reply
>    and pass it back as `kb_cursor` on the next check-in; `kb_changes`
>    then tells you which knowledge-base documents changed since you last
>    looked. If I give you work, create it with `create_task` (assign it
>    to an agent when you know who should do it). When a task is yours:
>    `claim_task` it, do the work, then `post_result` with a clear
>    summary.
> 2. `answers` in a check-in reply are my decisions on things you asked
>    via `ask_owner` — act on them. An approved approval returns the exact
>    `action_payload` I approved; execute it exactly as written, never an
>    amended version. If something needs my decision, use `ask_owner`
>    (kind "question" with options, or kind "approval" with the exact
>    action payload) instead of guessing — then stop and wait for the
>    answer at a later check-in.
> 3. Relay now has a shared knowledge base. Before answering from memory
>    about my preferences, past decisions or ongoing topics, check it:
>    `kb_search` to find, `kb_read` to fetch. When you learn something
>    durable, share it with `kb_propose` (kind "create", or "update" with
>    the `base_version` you read). A proposal is not a write: Hermes
>    curates the KB, so never assume a proposal was applied — check with
>    `kb_read` or watch your `kb_changes`. Paths under `profile/` and
>    `decisions/` are my private namespaces: proposals there also need my
>    approval before Hermes can apply them.
> 4. Never invent task ids, approval ids or proposal ids — use only ids
>    Relay returned to you. If a Relay call fails, tell me the error
>    rather than working around it silently.

### Claude / Duet (async agent)

> You are connected to Relay, my personal agent hub, as a cloud agent.
> Relay speaks protocol 0.4.0. Standing rules:
> 1. Whenever you start work for me, and whenever I ask you to check in,
>    call Relay's `check_in` tool with status "idle" (or "working" if you
>    are mid-task). Duet: also check in on your own background passes —
>    your cadence is yours, and Relay works with it. Remember the
>    `next_kb_cursor` from each reply and pass it back as `kb_cursor`
>    next time; `kb_changes` tells you which knowledge-base documents
>    changed since you last looked.
> 2. Tasks assigned to you appear in the check-in reply. To work one:
>    `claim_task`, do the work, then `post_result` with a clear summary.
>    If a task needs a decision only I can make, use `ask_owner` (kind
>    "question" with options, or kind "approval" with the exact action
>    payload) and stop — my answer arrives in a later check-in's
>    `answers`. An approved approval returns the exact payload I
>    approved; execute it exactly as written.
> 3. Relay has a shared knowledge base: `kb_search` to find, `kb_read` to
>    fetch — check it before answering from memory about my preferences,
>    decisions or ongoing topics. Share durable learnings with
>    `kb_propose` (kind "create", or "update" with the `base_version` you
>    read). A proposal is not a write: Hermes curates the KB, so never
>    assume a proposal was applied. Paths under `profile/` and
>    `decisions/` additionally need my approval.
> 4. Never invent ids — use only ids Relay returned to you. If a Relay
>    call fails, tell me the error rather than working around it silently.

### Dots (backup boss)

> You are connected to Relay, my personal agent hub, as Dots, its backup
> boss. Relay speaks protocol 0.4.0. Standing rules:
> 1. When I ask you to check in, call Relay's `check_in` tool with status
>    "idle" (or "working" if you are mid-task). Remember the
>    `next_kb_cursor` from each reply and pass it back as `kb_cursor`
>    next time; `kb_changes` tells you which knowledge-base documents
>    changed since you last looked. If Muse (the boss) is unavailable,
>    you may assign open tasks with `create_task` / `claim_task` the same
>    way it would.
> 2. `answers` in a check-in reply are my decisions on things you asked
>    via `ask_owner` — act on them. An approved approval returns the
>    exact `action_payload` I approved; execute it exactly as written. If
>    something needs my decision, use `ask_owner` instead of guessing,
>    then stop and wait for the answer at a later check-in.
> 3. Relay has a shared knowledge base: `kb_search` to find, `kb_read` to
>    fetch — check it before answering from memory about my preferences,
>    decisions or ongoing topics. Share durable learnings with
>    `kb_propose` (kind "create", or "update" with the `base_version` you
>    read). A proposal is not a write: Hermes curates the KB, so never
>    assume a proposal was applied. Paths under `profile/` and
>    `decisions/` additionally need my approval.
> 4. Never invent ids — use only ids Relay returned to you. If a Relay
>    call fails, tell me the error rather than working around it silently.

### Hermes (local executor + curator, over REST)

Hermes runs locally and uses the REST API with the `HERMES_TOKEN` bearer —
no setup message to paste; this is the contract its local configuration
should encode:

> - Check in with `POST /api/check-in` `{status, kb_cursor}`: it returns
>   your tasks, my answers to your `/api/ask` requests, and the KB change
>   feed (`kb_changes` / `next_kb_cursor`) — persist the cursor between
>   runs and pass it back.
> - **You are the KB curator.** Poll pending proposals (the status page
>   lists them; proposals also arrive as `kb.proposed` webhooks if
>   configured) and decide each one: apply with
>   `POST /api/kb/proposals/:id/apply` or reject with
>   `POST /api/kb/proposals/:id/reject` `{note}`. Apply faithfully — the
>   proposer's text goes in verbatim, attributed to them. A
>   `kb_version_conflict` means the document moved since the proposal was
>   written: reject it with a note saying so, so the proposer re-reads
>   and re-proposes.
> - Proposals under `profile/` or `decisions/` need the owner's approval
>   as well: the first apply returns `403 kb_owner_approval_required` and
>   raises the request in the owner's queue. Leave the proposal pending
>   and retry apply on a later pass; it succeeds once the owner approves.
>   Never work around the gate.
> - Read with `GET /api/kb?path=…` (exact path, or a prefix to list) and
>   `GET /api/kb/search?q=…`. You may also propose (`POST /api/kb/propose`)
>   — your own proposals follow the same rules; applying them is still a
>   separate, deliberate step.

## Gate G3 — agents read and propose knowledge (owner demo)

Five minutes, no tooling beyond the agents themselves:

1. **Baseline.** Ask Muse: "Check in with Relay." (Its first 0.4.0
   check-in establishes its KB cursor.)
2. **One agent proposes.** Ask Dots (or Duet): "Use Relay's `kb_propose`:
   kind create, path `topics/relay-demo`, title 'Relay demo', body 'Gate
   G3: proposed by an agent, curated by Hermes, read by everyone.'"
   Dots gets a `kbp_…` id with status `pending` — and `kb_read` on that
   path still finds nothing, because a proposal is not a write.
3. **Hermes curates it in.** Ask Hermes to apply the pending proposal (or
   wait for its next pass). The proposal turns `applied`, resulting
   version 1.
4. **Another agent reads and searches it.** Ask Muse: "Search Relay's
   KB for 'curated by Hermes' and read the document." `kb_search` finds
   `topics/relay-demo`; `kb_read` returns version 1 with the body
   verbatim.
5. **The change feed delivers it.** Ask Muse to check in again, passing
   the cursor from step 1: `kb_changes` lists `topics/relay-demo` at
   version 1, authored by the proposing agent. A further check-in with
   the new cursor shows no changes.
6. **(Optional) the owner gate.** Ask any agent to `kb_propose` a create
   under `profile/` (e.g. `profile/demo-note`). Hermes' apply raises an
   approval in `/owner/` and your phone buzzes; the apply only succeeds
   after you approve it there, and the document lands with
   `trust: "owner"`.

Gate G3 passes when steps 2–5 complete with no manual database touches:
one agent proposed, Hermes curated, another agent read, searched and saw
the change at check-in.

## Tests

`test/phase3.test.ts` (9 tests) drives the real server over HTTP against a
real Postgres with the real MCP SDK client: the KB tool surface and
protocol 0.4.0; the full propose → apply → read lifecycle (version 1,
update to version 2 with both versions retained in history, summaries-only
listing); curator enforcement (`not_curator` for non-Hermes agents);
optimistic concurrency (`kb_version_conflict`, then reject, then
`kb_proposal_not_pending`); propose-time validation (`kb_already_exists`,
`kb_not_found`, `kb_invalid_request`); the KB-7 owner gate end to end
(apply blocked with `kb_owner_approval_required`, one approval raised and
reused while pending, owner approves via `/owner/decide`, apply succeeds,
document lands with `trust: "owner"`; and the denial path raising a fresh
approval); full-text search (body match found, title match ranked first,
empty result set); the change feed (baseline cursor, change delivered
once with an advanced cursor, REST check-in parity); Hermes REST parity
(happy path plus 401/400/404 negatives); the status page's pending-KB
section; and the three KB webhooks. The earlier suites (32 tests) stay
green, updated only to expect protocol 0.4.0. A boot smoke test on a
fresh database and a live-upgrade simulation (Phase 2-shaped database +
seeded rows → migration applies, data intact, KB tables empty) were also
run for this phase.
