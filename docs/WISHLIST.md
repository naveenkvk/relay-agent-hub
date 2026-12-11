# Relay — Feature Wishlist

Dec 8, 2026 · Naveen

Ideas that would build on Relay's core once v1 works. They are not commitments and carry no priority. Where the [PRD](PRD.md) already covers an idea in whole or in part, the "In the PRD" column names the requirement, so this list adds to the PRD instead of repeating it. An idea moves into the PRD, with a requirement ID and a priority, when it is picked up.

**Status (Dec 9, 2026):** Wishlist Tranche 1 — items **#1 (track-record
half), #4, #5, #8 and #10** — was picked up and **implemented in
[Phase 5](PHASE5.md)** (protocol 0.6.0). Items #2 and #3 remain deferred
(#3 on the external VisionClaw dependency), #6 was already covered by
TK-7 hop chains, #7 is the next-tranche candidate (needs merge
semantics), and #9 is mostly covered with stuck-while-checking-in
detection noted as the residual. **W-3 (security hardening) was
implemented Dec 9, 2026 — see [W-3](W3-SECURITY.md); protocol unchanged
at 0.6.0. W-3.2 (secret rotation) is owner action, still to do.**

| # | Idea | What it would do | In the PRD |
| --- | --- | --- | --- |
| 1 | **Agent routing by skill and cost** | The boss picks who gets a task by each agent's track record, speed and price, instead of a fixed list. | Partly: AG-3 and TK-4 route by declared capability. Ranking by track record, speed and cost is new. **Status: track-record + speed ranking implemented in Phase 5 (`list_agents`); price ranking deferred — Relay records no cost data.** |
| 2 | **Recurring goals** | Standing jobs such as "watch eBird alerts" or "check my inbox at 8" that Relay re-dispatches on a schedule. | No. **Status: deferred (needs a scheduler design).** |
| 3 | **Glasses as an input** | VisionClaw sends what the owner sees or says straight into Relay as a new goal or a knowledge base note. | No. **Status: deferred (external VisionClaw dependency).** |
| 4 | **Approval rules** | Auto-approve low-risk actions per agent, so the owner's phone only buzzes for what matters. | Yes: AP-5 (P1). **Status: implemented in Phase 5.** |
| 5 | **Audit and replay** | A timeline of who did what with which context, so a task can be rerun with a different agent. | Partly: ST-4 is the audit log and ST-5 moves a task to another agent. Replaying a finished task with its original context is new. **Status: implemented in Phase 5 (`replay_task`, audit timeline).** |
| 6 | **Agent handoff chains** | One agent's output becomes the next one's input: for example Dots researches, Duet drafts and Hermes files it locally. | Yes: TK-7 (P1). **Status: already covered by TK-7 hop chains (Phase 4); nothing new built.** |
| 7 | **Second opinions** | Send the same question to two agents and have the boss compare or merge the answers before they reach the owner. | Partly: TK-8 has a second agent review a result. Asking two agents in parallel and merging their answers is new. **Status: review form implemented in Phase 7 (W-4.4 Results inbox + one-click second-agent check); parallel-ask-and-merge still deferred (needs merge semantics).** |
| 8 | **Budget and usage caps** | A spend and token limit per agent per day, with Relay pausing that agent's work when it hits its cap. | Partly: ST-3 records usage remaining and TK-5 fails over when the boss is out of usage. Owner-set caps that pause work are new. **Status: implemented in Phase 5.** |
| 9 | **Health checks and failover** | If an agent is down or stuck, Relay reroutes the task and tells the owner once. | Mostly: the check-in protocol marks agents `stale` and `offline` and reassigns unclaimed tasks, TK-3 returns tasks with expired leases, TK-5 covers boss failover and NT-1 alerts on stale agents. Detecting an agent that is stuck while still checking in is new. **Status: mostly covered; stuck-while-checking-in detection is the noted residual, not built.** |
| 10 | **Knowledge base hygiene** | Stale or conflicting notes get flagged, so agents don't act on old facts. | Partly: KB-3 has the curator resolve conflicts when merging proposals. Flagging notes that have gone stale, or that conflict with notes already merged, is new. **Status: implemented in Phase 5 (`kb_hygiene`).** |

## W-1: Trust tiers and compartments for shared knowledge

Copied from the Wishlist section of the Relay Intent & PRD doc, Dec 9, 2026. Unlike the ideas above, this one is agreed as worth building, but it is not yet scheduled into a phase.

**Status (Dec 10, 2026): implemented in [Phase 6](PHASE6.md), protocol 0.7.0**, following the [W-1 plan](W1-TRUST-PLAN.md). Owner-confirmed Dec 9, 2026: tiers are hermes 1, chatgpt/claude 2, muse 3 (lower = more trusted), and the open question below was answered **yes** — serves are audit-logged as `kb.served` events and the owner page shows each document's "exposed to" list. Two readings of the text above worth recording: W-1.2's default was implemented as "the proposer's tier" (a fact is visible to the proposer and every *equally or more trusted* agent), and W-1.4's routing hints are search stubs — path, title and `visible_to_agent_ids`, never content — shown to tier 1–2 callers, and to tier-3 callers only when the owner enables them. The combination guard (W-1.7) shipped as a once-a-day owner *notice* (threshold 3 sensitive serves in 24h), not an approval gate, per the plan.

**Priority:** P1, before the profile bootstrap or capability aggregation runs on real data.

**Problem.** The owner shares different things with different agents based on how much each is trusted. A single shared knowledge base removes that choice: any fact becomes readable by the least-trusted agent, and once served to a cloud agent it cannot be pulled back. Work data (client, investor or NDA-covered material) could also flow into personal consumer agents.

**Proposal.** Store knowledge centrally, but serve each fact only to agents allowed to see it.

| ID | Requirement |
| --- | --- |
| W-1.1 | Each agent has a trust tier (e.g. 1 = self-hosted Hermes, 2 = Dots and Duet, 3 = Muse), set by the owner |
| W-1.2 | Each fact carries a sensitivity tier and an `allowed_agents` list; default = the agent it came from plus agents at the same or higher trust tier |
| W-1.3 | `kb_search`, `kb_read` and `changes_since` return only facts the calling agent is allowed to see |
| W-1.4 | Routing hints: the boss can see that a restricted fact exists and which agent may use it, without seeing its content |
| W-1.5 | Work and personal knowledge in separate namespaces (or separate Relay instances) with no cross-reads |
| W-1.6 | Need-to-know task context: the boss attaches specific facts to a task instead of the assignee searching the whole knowledge base |
| W-1.7 | Combination guard: owner approval when one lower-trust agent reads several facts that are sensitive together (travel dates, home location, routines) |
| W-1.8 | `people/` facts limited to name, relationship and context, regardless of what agents propose |
| W-1.9 | Dashboard view per agent: "what this agent can see about you" |

**Data model changes.** `agents.trust_tier`; `kb_docs.sensitivity_tier`, `kb_docs.allowed_agents[]`, `kb_docs.compartment` (work / personal); the same fields on `kb_proposals`, filled in when a fact is proposed.

**Open question.** Should facts already served to an agent be flagged as "exposed to" that vendor, so the owner knows what can no longer be un-shared?

**In the PRD and code today:** nothing. Phase 3's knowledge base has no per-agent visibility: every connected agent can read and search every document. The closest existing pieces are the KB-7 owner gate, which only controls who may *write* `profile/` and `decisions/`, and the check-in change feed (KB-6), which W-1.3 would need to filter.

## W-2: Friendlier, more readable owner pages

**Status (Dec 9, 2026): implemented in [Phase 5](PHASE5.md)** (same build, protocol 0.6.0) — all nine items, W-2.1–W-2.9, applied to `/owner/` and `/spike/status` as specified below. W-1 above is **not** in Phase 5 scope; it remains the next agreed P1, needed before the profile bootstrap runs on real data.

Dec 9, 2026 · Naveen

Today the owner approvals page (`/owner/`) and the status page (`/spike/status`) are plain HTML tables with UTC times and raw IDs. These ideas make both easier to read at a glance, especially on a phone.

| ID | Idea | What it would do |
| --- | --- | --- |
| W-2.1 | **Plain-language approval cards** | Lead each approval with what the agent wants to do ("Muse wants to email Dana"), with the raw payload behind a "Show details" toggle. |
| W-2.2 | **Local and relative times** | Show "10 min ago" or the owner's own time zone instead of UTC. |
| W-2.3 | **Clear decision buttons and risk badges** | A green Approve and red Deny, plus a badge on anything that spends, sends or deletes. |
| W-2.4 | **Dark mode** | Follow the device's light or dark setting. |
| W-2.5 | **Summary strip** | At the top of the status page: agents online, tasks running, items waiting on the owner, and who holds the boss lease. |
| W-2.6 | **Agent cards** | A green, amber or red dot per agent with a friendly name, instead of a table row keyed by agent ID. |
| W-2.7 | **Goal view** | Tasks grouped under their goal as a small tree, so a delegation chain reads as one story. |
| W-2.8 | **Readable results and filters** | Short result summaries with "Show more", and filter chips for status and agent. |
| W-2.9 | **Auto-refresh** | The page updates every few seconds without a manual reload. |

**In the PRD:** partly. NT-2 calls for an installable PWA dashboard and the stack names a React PWA; ST-1 and ST-2 cover per-agent status and last and next expected check-in, which W-2.6 would display. The readability changes themselves (plain-language cards, local times, risk badges, dark mode, summary strip, goal tree, filters, auto-refresh) are new.

## W-3: Security hardening

**Status (Dec 9, 2026): implemented — see [W-3](W3-SECURITY.md).**
Protocol unchanged at 0.6.0; no agent-facing changes, no migration.
W-3.2 is owner action (secret rotation) and is still to do.

Dec 9, 2026 · Naveen

The owner pages and the consent screen are the only places a password
is typed, and they sit behind the same public Funnel as the agent
endpoints. Four fixes, in order:

| ID | Idea | What it would do |
| --- | --- | --- |
| W-3.1 | **Owner pages off the public port** | `/owner` and `/spike` move to their own Serve port (8443); 443 keeps the Funnel paths only. The app refuses them when the `Tailscale-Funnel-Request` header is present and requires `Tailscale-User-Login` to be the owner. |
| W-3.2 | **Strong, separate secrets** | New 32+ character random `OWNER_PASSWORD`, plus separate random `OWNER_SESSION_SECRET`, `POSTGRES_PASSWORD` and `HERMES_TOKEN`. Owner step — see [W-3](W3-SECURITY.md#owner-steps-w-32). |
| W-3.3 | **Stop password guessing** | `@fastify/rate-limit` on `/authorize/consent`, `/owner` and `/spike` (5 tries per 15 minutes per IP), a global lockout after 20 failures an hour that only the owner can clear, constant-time compares everywhere, every failed try logged to the audit timeline. |
| W-3.4 | **Funnel on/off switch** | `deploy/funnel.sh on` / `off` / `status`, so Funnel is off when no cloud agent needs it. |

## W-4: Owner control, wake-ups and results

Dec 10, 2026 · Naveen

A Dec 10, 2026 review of commercial agent hubs for the same agents
Relay coordinates (Muse, Claude Duet, ChatGPT dots) found Relay
already covers most of their headline features —
agent status screen (W-2.5/W-2.6), one approval queue with push, the
Library with per-document visibility (Phase 3 + W-1 tiers), boss
hand-offs, usage caps, and backups. These are the gaps, in the order
worth picking up. **Status (Dec 10, 2026): all eight implemented in
[Phase 7](PHASE7.md) at protocol 0.8.0.** W-4.4 also closes wishlist
#7 (second opinions) in its review form; parallel-ask-and-merge remains
unbuilt.

| ID | Idea | What it would do |
| --- | --- | --- |
| W-4.1 | **Pause-all / pause-one kill switch** | Owner pauses any agent, or all of them, from `/owner/` or the phone; Relay flags an agent that keeps claiming or completing work while paused. Relay already has a `paused` field and budget pauses, but no owner pause control and no violation flag. |
| W-4.2 | **Wake-ups and "Tell it now"** | Agents that support a wake subscription (a ChatGPT dot, for example) are woken within seconds when work arrives, instead of waiting for their next check-in; for agents that cannot be woken, the status page offers a copy-ready message to paste into the agent's own chat so it checks in straight away. Relay's wake registry (Phase 4) only records cadences — nothing wakes an agent. |
| W-4.3 | **Secret scanner on inbound content** | Anything an agent sends that looks like a password, key or card number is kept out (rejected or redacted) and the owner is told it happened. Applies to `kb_propose`, `post_result`, `ask_owner` and `create_task`; extends the `people/` lint from W-1.8 and the W-3 hardening. |
| W-4.4 | **Results inbox with one-click second-agent check** | Finished work lands on one Results page; one click assigns another agent to check it, with the verdict linked back to the original result. This is wishlist #7 (second opinions) with a UI on it — Relay results are currently buried in the task list. |
| W-4.5 | **Setup and permission acknowledgement tracking** | Each agent reports at check-in which setup-message protocol version it has adopted and which permissions it accepted or declined; the status page shows stale setups per agent. A setup-message generator in the owner UI renders the current protocol's setup text per agent identity. Would have caught the Dots/Duet identity mismatch and every stale setup message automatically. |
| W-4.6 | **Usage-remaining display and low-usage alert** | The status page shows how much usage each agent reports left and when it resets, and the owner is alerted before an agent runs out. Agents already report `usage.remaining_pct` at check-in (ST-3) and Relay stores it; nothing displays it or warns. Distinct from the Phase 5 budget caps, which are owner-set counts. |
| W-4.7 | **Hand-off approval mode** | Per agent or per goal, the owner chooses whether boss delegations pass straight through or wait for owner approval first. Relay's plan gate only kicks in after a goal already has several open tasks. |
| W-4.8 | **One-click owner export** | The owner downloads everything Relay holds — tasks, knowledge base, approvals, audit log — from the owner page. Relay's backups (Phase 4) are server-side only; there is no owner-facing export. |

**Reviewed and not copied:** a shared calendar and shared inbox are
real features, but big new surfaces, and Relay's agents already
coordinate through the knowledge base and task list. Per-agent knowledge
backups matter less too, since Relay's knowledge base is already central.

## W-5: Delegation feedback, setup by fetch and a weekly digest

Dec 10, 2026 · Naveen

Gaps found while running Relay day to day: a Claude to Muse hand-off
(tsk_9143a6c5adcca49c18987878505a3b55) left the sending agent unable to
see what happened to it, a nudge task was created next to the original,
and the owner pasted six setup messages in two days (0.3.0 to 0.8.0). **Status (Dec 10, 2026): W-5.1, W-5.2, W-5.4 and W-5.6 implemented
in [Phase 8](PHASE8.md) at protocol 0.9.0; W-5.3 (setup by fetch) and
W-5.5 (weekly digest) remain unbuilt.**

| ID | Idea | What it would do |
| --- | --- | --- |
| W-5.1 | **Task status reads** | A read-only `get_task` and a "list my delegated tasks" call, so an agent that created a task for another can see whether it was claimed, is in progress or done. Today only the claimer and the owner can see that. |
| W-5.2 | **Results back to the sender** | When a task gets a result, the agent that created it hears about it, in its next check-in or by a wake (W-4.2). Complements the W-4.4 Results inbox, which is for the owner. |
| W-5.3 | **Setup by fetch** | A tool that serves the current setup message for the calling agent plus a diff from the version it has adopted, so the agent asks the owner once to adopt it instead of the owner pasting each upgrade. Builds on W-4.5, which tracks adopted versions and renders the text in the owner UI. |
| W-5.4 | **Duplicate guard on `create_task`** | Warn, or ask for confirmation, when an open task with a matching title, assignee or instructions already exists. Would have caught tsk_04e1008c92ecbe63a65d70dd15b06755 sitting next to the original hand-off. |
| W-5.5 | **Weekly digest** | Hermes writes one page each week covering what every agent did and what is waiting on the owner, kept in the knowledge base. |
| W-5.6 | **Capability registry** | Agents declare their external capabilities at check-in (e.g. Duet has Gmail, Muse has browser/connectors/phone, Hermes has local execution) and Relay routes by them: `required_capability` on `create_task` assigns the best eligible agent declaring it. PRD AG-3/TK-4 planned capabilities + routing by capability but it was never built; the setup messages said "declared capability comes first" with no field behind it. |


## W-6: Agent onboarding page with prebuilt agent tiles

Dec 10, 2026 · Naveen

Today the agent list is fixed in code (`SETUP_AGENTS` in
`src/setup-messages.ts`: Muse, Dots, Duet, Hermes), so adding a new agent,
such as Wajo AI's Fo, needs a code change and a deploy. The PRD's setup
flow (Add agent, pick a type) and AG-1 describe the goal but are not built.
W-6 makes adding an agent an owner task done from the UI.

| ID | Idea | What it would do |
| --- | --- | --- |
| W-6.1 | **Agent registry in the database** | Move agents from the hard-coded list to a table (name, label, type, role, trust tier, compartments, tool permissions, transport, auth method, check-in interval), seeded with today's four. Builds AG-1. |
| W-6.2 | **Onboarding page with agent tiles** | An "Add agent" page in the owner UI with one tile per popular agent: Muse, Dots, Duet, Grok, Wajo (Fo), Hermes and OpenClaw, plus a Custom tile for anything else. |
| W-6.3 | **Presets per tile** | Each tile fills in how that app connects (OAuth connector with DCR, or a bearer token over the tailnet for local agents like Hermes and OpenClaw), a default role, trust tier, compartments and tool set. The owner can change any field before saving. Unknown or untested platforms default to the least-trusted tier and read-only tools until their first check-in proves what works. |
| W-6.4 | **Guided connect steps** | After saving, the page shows a copy button for the connector URL (or the token, shown once), short per-app steps for where to paste it, and the setup message generated for that agent from the canonical template (AG-2, W-4.5). Relay cannot add itself inside another company's app, so this step stays one copy and paste. |
| W-6.5 | **Consent screen picks up new agents** | The OAuth consent screen lists agents from the registry, so a newly added agent can be approved by name without a code change. |
| W-6.6 | **Live first check-in** | The page waits for the new agent's first `check_in`, shows its adopted setup version and accepted permissions (AG-7), and turns the tile green, or says what is missing. |
| W-6.7 | **Edit and retire** | Change an agent's tier, permissions or interval later, and retire one cleanly (revoke grants, return unclaimed tasks). Covers the unbuilt revoke half of AG-5 and AG-6 credential rotation. |

**In the PRD:** partly. The "Setup flow per agent" section and AG-1 to AG-4
describe registering an agent with a type, and AG-2 (setup messages) is
built. The tile gallery with presets for named third-party agents (Grok,
Wajo, OpenClaw), the database registry replacing the code list, and the
live first-check-in confirmation are new.

## W-7: Owner front-end enhancements

Dec 11, 2026 · Naveen

Filed alongside the relevance-first owner-page redesign (approvals and
needs-attention items first, audit log last and collapsed). These go
further than reordering: they change what the pages compute and show.
**Recommended first tranche: W-7.1, W-7.2 and W-7.3** — they close the
"waiting on me / quietly broken" gaps the redesign only surfaces.

| ID | Idea | What it would do |
| --- | --- | --- |
| W-7.1 | **Unified "needs you" queue** | Approvals, `ask_owner` questions and results awaiting owner review in one list at the top of the owner page, oldest first, instead of scattered sections (approvals on /owner/, reviews in the Results inbox). One queue, one count, nothing waiting invisibly. **Recommended first tranche.** |
| W-7.2 | **Stale-agent warnings** | Agent cards show last check-in age and adopted setup protocol version with a clear flag when an agent is behind or stale, so a lagging agent is obvious at a glance. Motivating example: Dots sat on an old setup version unnoticed while the other agents adopted 0.8.0/0.9.0. **Recommended first tranche.** |
| W-7.3 | **Stuck-task highlighting** | Tasks claimed too long, or unclaimed past their due time, get flagged on the status page (and counted in the attention area) instead of sitting silently in the goal tree. **Recommended first tranche.** |
| W-7.4 | **Recurring-jobs view** | Per-agent recurring jobs with cadence, from the Dec 10, 2026 census: Hermes — daily AI news top-5 at 7:00 AM ET, Relay check-in every 30 minutes; Duet/Claude — hourly check-in at :13, ~8:37 AM morning brief, check-ins at 8:07/2:07/8:07, plus 1 paused W-3 watch; Dots — unreported as of Dec 10. Open question: the data source — agents declare their jobs at check-in (stays current, needs a protocol field) versus a static KB doc the owner curates (no protocol change, goes stale). |
| W-7.5 | **Copy-setup button per agent** | One-tap copy of each agent's current setup message from its card on the owner page. The manual fallback for W-5.3 (setup by fetch): until agents can fetch their own setup, the owner pastes it in one tap instead of opening the settings section. |

## W-8: Agent self-knowledge rhythms

Dec 11, 2026 · Naveen (approved by voice)

Recurring schedules each agent runs so the knowledge base stays
wholesome and the owner can see what each agent is capable of, what it
is doing, what it does well, and what it needs to improve. Four
rhythms; daily reports stay very short to protect the two $20
subscriptions, the weekly retro carries the detail.

| ID | Idea | What it would do |
| --- | --- | --- |
| W-8.1 | **Daily self-report (every agent)** | Brief note at a set time: what I did today, what is blocked, anything new learned about Naveen — filed as KB proposals for Hermes to curate. Duet's version includes a Gmail/calendar scan (its unique access); Hermes' rides along with its 7:00 AM AI news job. Keeps profile/ current instead of going stale. |
| W-8.2 | **Weekly retro + scorecard (every agent, Muse compiles)** | Each agent reports what went well, where it struggled, one thing to change. Muse (boss) pairs the self-reports with Relay track-record data (completions, avg time, failures from list_agents) into a weekly scorecard KB doc — real strengths versus claimed ones. Feeds the W-5.5 weekly digest Hermes writes for the owner. |
| W-8.3 | **Monthly capability + jobs re-declaration (every agent)** | Re-declare external capabilities (W-5.6) and recurring jobs (W-7.4 census) monthly and on change. Catches stale connectors and broken tools early — motivating example: Dots' ChatGPT connector silently kept a pre-0.8.0 tool list, blocking its setup acknowledgement and kb_propose. |
| W-8.4 | **Weekly KB hygiene (Hermes)** | Hermes runs kb_hygiene on a standing schedule: stale facts, conflicts between agents' proposals, duplicates — flagged and resolved through curation, owner-gated where profile/ or decisions/ are touched. |
| W-8.5 | **Weekly routing review (Muse, boss)** | Check whether the week's delegations went to the right agent given declared capabilities and track record; note misroutes and capability gaps in the scorecard (W-8.2) so routing improves week over week. |

**Status (Dec 11, 2026): approved by Naveen; setup tasks sent to Dots,
Duet/Claude and Hermes to create their own daily/weekly/monthly jobs
(each agent owns its scheduler), Muse sets up its weekly scorecard +
routing review. No protocol change needed; reports flow through
existing kb_propose / post_result. Open question: whether daily
self-reports should be KB proposals or task results to the boss —
starting with proposals, revisit if curation load grows.**

## W-9: Semantic knowledge-base search

Dec 11, 2026 · Naveen (approved by voice, trial first)

KB search today is keyword-based. Semantic search would find facts by
meaning ("what does Naveen prefer for travel" matching notes that never
use those words). An embedding model is not an LLM: a small model
(~100 MB class, e.g. all-MiniLM / bge-small / nomic-embed) turns each
KB document into a vector; vectors live in Postgres (pgvector) next to
the documents, and kb_search ranks by vector similarity blended with
keyword results. Trust tiers and compartments must filter before
ranking — a restricted document must never surface, not even as a
similarity stub beyond what W-1 already allows.

**Gate (Naveen, Dec 11): trial before building.** Hermes first installs
a local embedding runtime on the 2014 MacBook (8 GB RAM, already
running Relay's Docker stack) and benchmarks it — install path that
works on that macOS, RAM footprint, latency per document and per
query, memory pressure with Relay running. Only if the Mac supports
it comfortably do we build it into Relay. No cloud embedding API: KB
content stays on the Mac, and the $0 constraint holds.

| ID | Idea | What it would do |
| --- | --- | --- |
| W-9.1 | **Embedding trial on the Mac (Hermes)** | Install a small embedding model + runtime (llama.cpp embedding mode, ONNX/fastembed, or similar), embed a KB-sized sample corpus, report versions, RAM, latency, and headroom alongside the Relay stack. Reversible; do not disturb the deployment. |
| W-9.2 | **Vector storage + indexing** | pgvector in the existing Postgres; embed on kb_apply/curation, backfill existing documents, re-embed on edit. Model name + dimension recorded per vector so a model swap is a re-index, not a migration crisis. |
| W-9.3 | **Hybrid kb_search** | Blend vector similarity with keyword ranking; tier/compartment filtering before ranking; search stubs unchanged for restricted docs. Degrade gracefully to keyword-only when the embedding runtime is down. |
