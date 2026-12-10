# Relay — Product Requirements

Dec 8, 2026 · Naveen

This document covers how Relay is built. For why it exists and what "done" looks like, see the [Intent](INTENT.md).

## Contents

- [System overview and architecture](#system-overview-and-architecture)
- [Agent connection model](#agent-connection-model)
- [Functional requirements](#functional-requirements)
- [Interface spec](#interface-spec)
- [Data model](#data-model)
- [Security, privacy and safety](#security-privacy-and-safety)
- [Non-functional requirements and deployment](#non-functional-requirements-and-deployment)
- [Milestones, risks and open questions](#milestones-risks-and-open-questions)

## System overview and architecture

Relay is one Fastify service in front of one Postgres database, run with Docker Compose. Cloud agents reach it through Tailscale Funnel; local agents and the owner's dashboard use the private tailnet.

Every agent reaches one Relay service, which keeps all state in one Postgres. Cloud agents come in through Funnel; local agents and the owner stay on the tailnet.

```mermaid
flowchart TB
    Muse["Muse<br/>Meta cloud, boss"]
    Dots["Dots<br/>OpenAI cloud"]
    Duet["Duet<br/>Anthropic cloud"]
    Hermes["Hermes<br/>Local executor"]
    Custom["Custom agents<br/>MCP or REST"]

    Funnel["Tailscale Funnel (public HTTPS)<br/>Only /mcp, /api/v1, /oauth and /.well-known are exposed"]
    Tailnet["Tailnet or localhost<br/>Private route, never public"]

    Muse --> Funnel
    Dots --> Funnel
    Duet --> Funnel
    Hermes --> Tailnet
    Custom --> Tailnet

    subgraph Relay["Relay service: Fastify in Docker, one process"]
        direction TB
        subgraph Interfaces[" "]
            direction LR
            MCP["MCP server<br/>Streamable HTTP"]
            OAuth["OAuth 2.1<br/>PKCE, client registration"]
            REST["REST + webhooks<br/>Bearer token, HMAC"]
            Dash["Dashboard API<br/>Tailnet only"]
        end
        subgraph Core[" "]
            direction LR
            Tasks["Tasks<br/>Leases, delegation"]
            KB["Knowledge base<br/>Proposals, curator"]
            Approvals["Approvals<br/>One owner queue"]
            Wake["Wake dispatcher<br/>pg-boss jobs, retries"]
        end
        Interfaces --> Core
    end

    Funnel --> MCP
    Funnel --> OAuth
    Tailnet --> REST
    Tailnet --> Dash

    PG[("PostgreSQL 16 + pgvector<br/>Tasks, knowledge, approvals, audit log, job queue")]
    Backup["Nightly backup<br/>Encrypted, off-box"]
    Phone["Owner phone<br/>PWA, Web Push"]

    Core --> PG
    PG --> Backup
    Dash --> Phone
```

All four interfaces call the same core modules, so an MCP tool and its REST twin behave the same way. The wake dispatcher runs the other direction: when a task is assigned, it calls the agent's webhook, subscription or platform trigger, and the agent then pulls the details through `check_in`.

## Agent connection model

Every agent connects through one of two transports: a remote MCP server (preferred) or a REST + webhook API. Each connection pairs a **check-in** (agent pulls) with an optional **wake** (Relay pushes).

### Transports

- **MCP (Streamable HTTP).** Endpoint `https://<host>/mcp`. OAuth 2.1 with PKCE, dynamic client registration (RFC 7591) and protected-resource metadata (RFC 9728) — this matches the MCP authorization spec. DCR is a SHOULD in the spec, so Relay also supports CIMD and pre-registered clients for platforms that cannot register themselves. Verified Dec 8, 2026: Claude, Duet and Muse all support dynamic registration, so a static client is a fallback, not a requirement. See [Analysis](ANALYSIS.md).
- **REST + webhook.** Endpoint `https://<host>/api/v1`. Bearer token per agent. Mirrors every MCP tool one to one. For scripts, Hermes skills, OpenClaw and any agent without MCP.
- **Private route.** Agents on the owner's tailnet (Muse over Tailscale, Hermes on localhost) can use the tailnet hostname instead of the public Funnel URL.

### Wake adapters

A wake adapter tells an agent that new work is waiting. Relay supports four kinds; an agent with none relies on its next check-in.

| Adapter | How Relay wakes the agent | Used by |
| --- | --- | --- |
| `webhook` | `POST` to an agent-provided URL, HMAC-SHA256 signed | Hermes, OpenClaw, custom agents |
| `subscription` | Agent subscribes to a wake event with a TTL and renews it; Relay notifies subscribers | None — no target platform documents this mechanism (checked Dec 8, 2026); placeholder only |
| `platform_trigger` | Relay calls the platform's own trigger API with a stored token (e.g. a Claude Code routine trigger) | Claude Code routines, future platforms |
| `none` | No push; work waits for the next check-in | Muse, Duet |

### Per-agent adapter matrix

| Agent | Transport | Auth | Check-in interval | Wake | Notes |
| --- | --- | --- | --- | --- | --- |
| Muse | MCP | OAuth 2.1 via DCR (static public client as fallback) | 5 min (configurable) | none | Check-ins run as scheduled jobs; the owner enables background use of the connector. Cloud connections arrive through Funnel — Muse's cloud cannot join the tailnet; the tailnet route fits only an agent running on the owner's own machines or VM. Boss by default |
| Dots | MCP (custom MCP server plugin) | OAuth + DCR | 30 min minimum (the dot's own scheduled tasks) | none | Added on chatgpt.com in a browser. Owner is on ChatGPT Plus ($20): Dots itself is included at no extra cost (since Dec 2, 2026). OpenAI's help center said Plus would be read/fetch-only, but the owner's Phase 0 test on Dec 8, 2026 proved otherwise on his account — Dots posted a result to Relay successfully. Dots therefore gets the full tool set, and the backup-boss role is not blocked by the plan gate. Relay still annotates its read tools `readOnlyHint` (accurate metadata) and its write tools as writes, for every agent |
| Duet | MCP (Claude custom connector, shared with the Claude account) | OAuth + DCR or CIMD | Duet-controlled (background checks on its own schedule; not configurable) | none | Async work only; refuses blanket "do anything" permissions. Nothing can wake Duet; it picks up work on its own background check |
| Hermes | MCP (local) or REST | Bearer token | Configurable (cron) | webhook | Local executor and curator |
| Custom | MCP or REST | OAuth or bearer | Agent-defined | webhook or none | Capability flags declared at registration |

Check-in intervals come from each platform's scheduler limits and will change; Relay stores them per agent instead of hard-coding them.

### Check-in protocol

1. Agent calls `check_in` with its status, optional usage numbers and its `kb_cursor`.
2. Relay returns: assigned tasks, answered questions, paused flag, knowledge changes since the cursor, the next expected check-in time, and Relay's protocol version — a mismatch means the agent's pasted setup instructions are stale and it should ask the owner to refresh them.
3. Agent works through its tasks, calling `claim_task`, `post_result` or `ask_owner` as it goes.
4. Relay marks an agent `stale` after two missed intervals and `offline` after four, and reassigns its unclaimed tasks if the owner allows.

### Setup flow per agent

1. Owner clicks **Add agent**, picks a type (Muse, Dots, Duet, Hermes, Custom).
2. Relay creates the agent record and generates the connector URL, credentials and a setup message tailored to that platform.
3. Owner adds the connector in the agent's app and pastes the setup message (role, rules, check-in schedule).
4. Relay confirms the first check-in and shows the agent as connected.

## Functional requirements

Requirements are numbered for traceability. P0 ships in v1, P1 follows soon after, P2 is later.

### Agent registry

| ID | Requirement | Priority |
| --- | --- | --- |
| AG-1 | Register an agent with type, name, role, transport, auth method, wake adapter and check-in interval | P0 |
| AG-2 | Generate per-platform connector URL, credentials and setup message | P0 — setup-message generator **implemented in Phase 7** (W-4.5): owner UI renders the current protocol's setup text per agent from one canonical template (`src/setup-messages.ts`) |
| AG-3 | Declare capabilities per agent (e.g. `local_exec`, `email`, `code`, `payments`) used for routing | P0 — **implemented in Phase 8** (W-5.6): agents declare capabilities at check-in (full snapshot), shown on roster/list_agents/owner page |
| AG-4 | Per-agent permission scopes: which tools it may call and which actions need approval | P0 |
| AG-5 | Pause, resume and revoke one agent or all agents in one action | P0 — pause/resume **implemented in Phase 7** (W-4.1): owner kill switch per agent and pause-all, composing with budget caps; claiming/completing while paused is flagged and the owner notified once per episode. Revoke remains unbuilt |
| AG-6 | Rotate credentials without re-registering the agent | P1 |
| AG-7 | Setup & permission acknowledgement: each agent reports at check-in which setup protocol version it adopted and which permissions it accepted/declined; stale setups flagged per agent (W-4.5) | P1 — **implemented in Phase 7** |

### Tasks and orchestration

| ID | Requirement | Priority |
| --- | --- | --- |
| TK-1 | Tasks have title, goal, inputs, done-when criteria, owner agent, parent task, priority, due date and status | P0 |
| TK-2 | Status lifecycle: `queued` → `claimed` → `in_progress` → `needs_input` / `in_review` → `done` / `failed` / `cancelled` | P0 |
| TK-3 | Claiming is atomic with a lease; an expired lease returns the task to `queued` | P0 |
| TK-4 | A boss agent can create subtasks and assign them to other agents by name or by capability | P0 — by name since Phase 4; by capability **implemented in Phase 8** (W-5.6): `required_capability` routes to the best eligible agent declaring it |
| TK-5 | Backup boss takes over when the boss is paused, offline or out of usage. Boss duties are held under a lease like task claims, and the active boss maintains a short goal brief in the KB so a successor can reconstruct intent; a returning boss re-reads the brief before acting | P0 |
| TK-6 | Optional approval gate on delegation: owner approves a plan before subtasks are released | P0 — plan gate built in Phase 4; per-agent/per-goal hand-off approval mode (delegations held `pending_approval` until the owner approves, default straight through) **implemented in Phase 7** (W-4.7) |
| TK-7 | Hand-off chains: a result can automatically create the next task for another agent | P1 |
| TK-8 | Review step: a second agent checks a result before it is marked done | P1 — **implemented in Phase 7** (W-4.4) as the Results inbox with one-click second-agent review (`review_of` linkage, verdict shown against the original; also closes wishlist #7 in review form) |
| TK-9 | Idempotency keys on task creation so retries never duplicate work | P0 |
| TK-10 | Hop limit on delegation depth (default 3) to stop agents delegating in loops | P0 |

### Knowledge base

| ID | Requirement | Priority |
| --- | --- | --- |
| KB-1 | Documents organized in namespaces: `profile/`, `projects/`, `decisions/`, `people/`, `runbooks/`, `inbox/` | P0 |
| KB-2 | Agents write only to `inbox/` via `propose_note`; each proposal records agent, time, source and trust level | P0 |
| KB-3 | A curator (Hermes or the owner) merges, edits or rejects proposals | P0 |
| KB-4 | Every document is versioned; up to 20 prior versions kept and diffable | P0 |
| KB-5 | Full-text search across permitted namespaces (P0); pgvector semantic search layered on later (P1) | P0 / P1 |
| KB-6 | Change feed with per-agent cursors (`changes_since`) | P0 |
| KB-7 | Owner-only namespaces (`profile/`, `decisions/`) need owner approval to change | P0 |
| KB-8 | Secret scrubbing on write: strings that look like keys, passwords or card numbers are rejected | P0 — **implemented in Phase 7** (W-4.3) across `kb_propose`, `post_result`, `ask_owner` and `create_task`: rejected with field + kind named, never echoed, audit-logged, owner notified |
| KB-9 | Export the whole knowledge base as a markdown folder | P1 — one-click owner export of everything Relay holds (tasks, KB with trust fields, approvals, audit log, agents) as JSON **implemented in Phase 7** (W-4.8), credentials excluded by construction; markdown-folder form unbuilt |
| KB-10 | Hygiene report flagging documents stale past a configurable threshold and pending proposals that conflict with current documents; report-only, never auto-edits (wishlist #10) | P1 — **implemented in Phase 5** |

### Approvals and questions

| ID | Requirement | Priority |
| --- | --- | --- |
| AP-1 | Agents raise a question or approval request with context, options and a default | P0 |
| AP-2 | One queue across all agents, sorted by urgency and age | P0 |
| AP-3 | Answers are delivered at the agent's next check-in and trigger a wake if supported | P0 |
| AP-4 | Requests expire after a configurable time; expired requests resolve to deny | P0 |
| AP-5 | Policy rules auto-approve low-risk categories per agent | P1 — **implemented in Phase 5**: owner-set rules matching agent + category exactly, approvals only, AP-6 hash binding unchanged, every auto-approval audit-logged |
| AP-7 | Replay a finished task with its original context as a new open task, optionally reassigned, with replay links in the audit timeline (wishlist #5) | P1 — **implemented in Phase 5** |
| AP-8 | Owner-set per-agent daily budget caps (tasks and/or usage units) that pause new work at the cap, surface at check-in, and notify the owner once per day (wishlist #8) | P1 — **implemented in Phase 5** |
| AP-6 | An approval binds to a hash of the exact action payload (the message to send, the command to run); the agent may execute only the approved payload, and any change needs a new approval | P0 |

### Status, usage and observability

| ID | Requirement | Priority |
| --- | --- | --- |
| ST-1 | Per-agent status: `working`, `idle`, `blocked`, `stale`, `offline`, `out_of_usage`, `paused` | P0 |
| ST-2 | Show last and next expected check-in per agent | P0 |
| ST-3 | Record usage remaining and reset time when an agent reports it | P1 — display on owner/status pages + roster and a once-per-crossing low-usage alert (default 20%, owner-configurable) **implemented in Phase 7** (W-4.6) |
| ST-4 | Append-only audit log of every tool call, task change and approval | P0 — **surfaced in Phase 5** as the owner's audit timeline (`audit_events`: auto-approvals, replays, cap hits, rule/cap changes) |
| ST-6 | Per-agent track-record stats (completions, success/failure, average completion time) for boss routing (wishlist #1; price ranking deferred — no cost data is recorded) | P1 — **implemented in Phase 5** (`list_agents`) |
| ST-5 | Move a task to another agent from the dashboard | P0 |

### Notifications and inbox

| ID | Requirement | Priority |
| --- | --- | --- |
| NT-1 | Web Push (VAPID) alerts for approvals, failures and stale agents | P0 |
| NT-2 | Installable PWA dashboard for desktop and phone | P0 |
| NT-3 | Daily digest email of completed work and open items | P1 |
| NT-4 | Private inbound email address; forwarded mail becomes a task or knowledge proposal (sender allowlist) | P2 |
| NT-5 | Wake-ups: an agent registers a signed wake webhook at check-in and Relay fires it when work arrives (task assigned, answer ready, pause/resume); agents without one get a copy-ready "Tell it now" paste message on the status page (W-4.2) | P1 — **implemented in Phase 7** |

## Interface spec

All agents share one tool catalog. MCP exposes it as tools; REST exposes the same operations at `/api/v1`. Tool availability is filtered per agent by its scopes, so a tool an agent may not use is not listed for it.

### MCP tool catalog

| Tool | Purpose | Scope | Default for |
| --- | --- | --- | --- |
| `check_in` | Report status and usage; receive tasks, answers, KB changes, paused flag, next check-in | `agent:checkin` | All |
| `list_my_tasks` | Tasks assigned to this agent, filterable by status | `task:read` | All |
| `claim_task` | Atomically claim a task and take a lease | `task:claim` | All |
| `update_task` | Post progress, extend lease, change status | `task:write` | All |
| `post_result` | Complete a task with output text, artifact links and KB proposals | `task:write` | All |
| `create_task` | Create a task for self or another agent (by name or capability) | `task:delegate` | Boss, backup boss |
| `list_agents` | Agents with role, capabilities and status, for routing | `agent:read` | Boss, backup boss |
| `ask_owner` | Raise a question or approval request | `approval:ask` | All |
| `search_kb` | Hybrid search across permitted namespaces | `kb:read` | All |
| `read_doc` | Read a knowledge document and its version | `kb:read` | All |
| `propose_note` | Propose a new note or edit into `inbox/` | `kb:propose` | All |
| `changes_since` | KB change feed from a cursor | `kb:read` | All |
| `merge_proposal` | Accept, edit or reject a proposal | `kb:curate` | Curator only |
| `subscribe_wake` | Register or renew a wake subscription with TTL | `agent:wake` | Agents with subscription wake |

### Example: check_in

Request:

```json
{
  "status": "idle",
  "usage": { "remaining_pct": 62, "resets_at": "2026-12-09T05:00:00Z" },
  "kb_cursor": "kbc_01JF8Z..."
}
```

Response:

```json
{
  "paused": false,
  "tasks": [{ "id": "tsk_8812", "title": "Draft Q1 investor deck", "status": "queued", "priority": "high", "due_at": "2026-12-10T22:00:00Z" }],
  "answers": [{ "approval_id": "apr_311", "decision": "approved", "note": "Send it" }],
  "kb_changes": [{ "doc": "projects/vendors", "version": 4, "summary": "Contract renews Mar 1" }],
  "next_kb_cursor": "kbc_01JF9A...",
  "next_check_in_by": "2026-12-08T19:30:00Z"
}
```

### REST API

- `POST /api/v1/agents/{id}/check-in`
- `GET /api/v1/tasks?assignee=me&status=queued`
- `POST /api/v1/tasks` (requires `Idempotency-Key` header)
- `POST /api/v1/tasks/{id}/claim` · `PATCH /api/v1/tasks/{id}` · `POST /api/v1/tasks/{id}/result`
- `POST /api/v1/approvals` · `GET /api/v1/approvals/{id}`
- `GET /api/v1/kb/search?q=` · `GET /api/v1/kb/docs/{path}` · `POST /api/v1/kb/proposals` · `GET /api/v1/kb/changes?cursor=`

Auth is `Authorization: Bearer <agent token>`. Errors follow RFC 9457 problem details.

### Outbound wake webhook

Relay sends a small notification, never the task body. The agent fetches details through `check_in`, so a leaked webhook URL reveals nothing.

```http
POST <agent wake URL>
X-Relay-Event: wake
X-Relay-Timestamp: 1765224000
X-Relay-Signature: sha256=<HMAC of timestamp + "." + body>

{ "event": "wake", "reason": "task_assigned", "agent_id": "agt_hermes", "event_id": "evt_77" }
```

Reasons: `task_assigned`, `approval_answered`, `task_cancelled`, `paused`, `resumed`. Receivers reject signatures older than 5 minutes. Relay retries with exponential backoff for up to 1 hour, then marks the agent `stale`.

### Inbound event webhooks

For agents that cannot call tools mid-task, Relay accepts `POST /api/v1/hooks/{agent_id}` with a signed event (`task.progress`, `task.result`, `approval.request`) mapped onto the same operations.

## Data model

One Postgres 16 database with the `pgvector` extension holds everything. IDs are prefixed ULIDs (`agt_`, `tsk_`, `apr_`, `kbd_`) so they sort by time and are readable in logs.

| Table | Key columns | Notes |
| --- | --- | --- |
| `agents` | id, type, name, role, capabilities[], transport, wake_adapter, wake_config (encrypted), checkin_interval_s, status, paused, last_checkin_at, next_checkin_by, usage_remaining_pct, usage_resets_at | One row per connected agent |
| `agent_credentials` | id, agent_id, kind (oauth_client / bearer / platform_token), secret_hash, scopes[], created_at, revoked_at | Secrets stored hashed or encrypted, never plain |
| `oauth_clients` / `oauth_tokens` | client_id, redirect_uris, agent_id; token_hash, scopes, expires_at | OAuth 2.1 server state |
| `tasks` | id, parent_id, title, goal, inputs (jsonb), done_when, assignee_id, created_by_agent_id, status, priority, due_at, lease_owner, lease_expires_at, hop_depth, idempotency_key (unique) | Self-referencing tree for subtasks |
| `task_events` | id, task_id, actor, kind, payload (jsonb), created_at | Progress, status changes, results |
| `artifacts` | id, task_id, kind, uri or content, size | Results too big for a task event |
| `approvals` | id, agent_id, task_id, kind, prompt, options (jsonb), default_option, decision, decided_at, expires_at | The owner's attention queue |
| `kb_docs` | id, path (unique), namespace, title, body (plaintext, full-text indexed), embedding vector(1536) (nullable until P1), version, updated_by, updated_at | Current version of each document |
| `kb_versions` | doc_id, version, body, diff, author, source, created_at | Up to 20 per doc |
| `kb_proposals` | id, agent_id, target_path, body, source_uri, trust (owner / agent / external), status, curator_note | `inbox/` queue |
| `kb_changes` | seq (bigserial), doc_id, version, summary, created_at | Feeds `changes_since`; cursor = seq |
| `wake_subscriptions` | id, agent_id, callback, expires_at | For subscription-style wakes |
| `audit_log` | seq, actor, action, target, request_hash, ip, created_at | Append-only; no updates or deletes |
| `push_subscriptions` | id, endpoint, keys, device_label | Web Push targets for the owner |

The embedding dimension depends on the chosen model; 1536 is a placeholder.

## Security, privacy and safety

The biggest risk is not a stolen password. It is one agent reading something malicious and passing it to every other agent through tasks or the knowledge base. Every control below assumes agent input is untrusted.

### Threats and controls

| Threat | Control | Priority |
| --- | --- | --- |
| Prompt injection spreads through the knowledge base | Agents only propose; curator merges; every note carries source and trust level; `external` trust notes are never auto-merged | P0 |
| Prompt injection spreads through delegation | Hop limit; boss-only delegation scope; optional owner approval on plans; task inputs labeled with their origin | P0 |
| Public endpoint attacked | Only `/mcp`, `/api/v1`, `/oauth` and `/.well-known` exposed through Funnel, with the path split enforced in the tailscale serve/Funnel config, not only in app routing; dashboard and database stay on tailnet; per-agent and per-IP rate limits. Funnel constraints (verified): public ports 443/8443/10000 only, `*.ts.net` hostname, TLS only, non-configurable bandwidth caps — fine for tool traffic, not for bulk artifact transfer | P0 |
| Stolen agent token | Short-lived OAuth access tokens (1 h) with refresh rotation; per-agent revoke; scopes limit blast radius | P0 |
| Agent exceeds its role | Scope-filtered tool list; consequential actions require `ask_owner`; global and per-agent pause | P0 |
| Webhook spoofing or replay | HMAC-SHA256 signatures with timestamp; 5-minute replay window; event IDs deduplicated | P0 |
| Secrets leak into shared knowledge | Secret scanner on every write; rejected writes logged | P0 |
| Host compromise via the hub | Runs in Docker as non-root; no host mounts except its data volume; no shell tools in Relay itself | P0 |
| Data loss | Nightly encrypted `pg_dump` to off-machine storage; restore tested monthly | P0 |

### Privacy

- All data stays in the owner's Postgres. No telemetry leaves the box.
- Document bodies stay plaintext inside Postgres so full-text search can index them; they are protected by disk encryption on the host and by the encrypted backups. Column-level encryption is reserved for credential material (`agent_credentials`, `wake_config`), which is never searched. (Changed Dec 8, 2026: column-encrypted bodies cannot be full-text or vector searched — see [Analysis](ANALYSIS.md).)
- Retention: finished tasks auto-delete after a configurable period (default 180 days); audit log kept 1 year.
- Relay never calls a model provider itself in v1. Embeddings arrive with the P1 semantic search and run through a provider the owner chooses or a local model; this is the only outbound data path and it is off by default. Until then, KB search is full-text only.

### Local execution boundary

Relay itself never runs commands on the owner's machines. Work that needs a machine goes to Hermes, which enforces its own allowlist of commands and folders. Relay records who asked, what ran, and the output.

## Non-functional requirements and deployment

Relay is sized for one owner and up to 20 agents on a single small machine.

### Non-functional requirements

| Area | Requirement |
| --- | --- |
| Latency | `check_in` p95 under 300 ms; wake webhook dispatched within 5 s of task assignment |
| Throughput | 20 agents checking in every 5 min plus bursts of 50 tool calls per minute |
| Availability | Target 99% on an always-on box; agents must tolerate Relay being down and retry on their next check-in |
| Footprint | Under 1 GB RAM for app + database at rest |
| Durability | No acknowledged write lost; Postgres WAL on; nightly backups |
| Compatibility | MCP spec version current at build time, Streamable HTTP transport; tested against each target platform's connector |
| Observability | Structured JSON logs, OpenTelemetry traces, health endpoint `/healthz` |

### Stack

- **Service:** Fastify (TypeScript; swapped from the original NestJS plan in Slice 0, owner's call), official MCP TypeScript SDK, one process serving MCP, REST, OAuth and the dashboard API.
- **Database:** PostgreSQL 16 + pgvector; Drizzle for migrations.
- **Jobs:** pg-boss (Postgres-backed queue) for wakes, lease expiry, retries and digests; no Redis needed.
- **Dashboard:** React PWA served by the same service; Web Push via VAPID.
- **Exposure:** Tailscale Funnel for the public routes; tailnet-only for the dashboard.

### Deployment

1. Docker Compose with three services: `relay`, `postgres`, `tailscale` (sidecar running Funnel).
2. Phase 1 runs on the owner's laptop for development and testing.
3. Phase 2 moves the same Compose file to an always-on home box on the tailnet. The Funnel hostname moves with it, so agents do not need reconnecting.
4. Configuration through environment variables; secrets from a `.env` file excluded from git or from 1Password CLI.
5. Nightly `pg_dump`, encrypted with `age`, uploaded to storage the owner already has (a second machine, an external drive, or a free-tier bucket) — see the cost constraint below.

**Cost constraint (owner's rule, Dec 8, 2026).** Total incremental cost stays $0 beyond the owner's existing ChatGPT Plus and Claude Pro subscriptions. Concretely: Tailscale runs on the free Personal plan (Funnel included; up to 6 users, unlimited devices; personal use); no VPS and no purchased domain — the `*.ts.net` name is the public address; backups use storage the owner already has or a free tier; embeddings, when they arrive in P1, use a local model, not a hosted API.

## Milestones, risks and open questions

Version 1 takes about eight weeks of part-time work, delivered in four phases, preceded by a one-week feasibility spike (Phase 0). Hermes comes first because it is the one agent fully under the owner's control, so the core can be tested before any consumer platform is involved.

Relay v1 ships in four two-week phases, each closed by a gate. A phase starts only when the gate (diamond) under the previous phase passes.

```mermaid
flowchart LR
    P1["<b>Core hub</b><br/>Weeks 1 to 2<br/>───<br/>Task store, leases<br/>MCP + OAuth 2.1<br/>REST API + webhooks<br/>Hermes connected"]
    G1{"Hermes finishes a<br/>task end to end"}
    P2["<b>Consumer agents</b><br/>Weeks 3 to 4<br/>───<br/>Muse, Dots, Duet<br/>Setup messages<br/>Approval queue<br/>PWA + Web Push"]
    G2{"4 agents check in<br/>and get approvals"}
    P3["<b>Knowledge base</b><br/>Weeks 5 to 6<br/>───<br/>Docs + versions<br/>Proposals, curator<br/>Change feed cursors<br/>Hybrid search"]
    G3{"Agents read and<br/>propose knowledge"}
    P4["<b>Orchestration</b><br/>Weeks 7 to 8<br/>───<br/>Boss + backup boss<br/>Hop limits, plan gate<br/>Wake adapters<br/>Backups, home box"]
    G4{"10 goals done<br/>through delegation"}

    P1 --> G1 --> P2 --> G2 --> P3 --> G3 --> P4 --> G4
```

Each gate is a demo the owner runs, not a code review: if the gate's scenario does not work end to end, the next phase waits.

**Phase 0 — Feasibility spike (week 0).** Before Phase 1, stand up a toy MCP server exposing only `check_in`, behind Funnel, and prove each cloud agent can (a) connect and register (DCR or CIMD), (b) call `check_in` unattended on a schedule, and (c) act on a returned task. Record the cadence each platform actually allows (Duet's is its own and cannot be set), test on the owner's own ChatGPT Plus account whether any Relay write tool works through Dots (OpenAI's pages disagree; its help center says Plus is read/fetch only), and confirm Relay's OAuth endpoints answer within Claude's 10-second discovery/registration/token budget. Any agent that fails moves to a degraded role (read-only or owner-mediated) and the adapter matrix is updated before Phase 1 starts. Findings so far are in [Analysis](ANALYSIS.md).

**Status (Dec 9, 2026): Phase 0 complete; Phase 1 complete, Gate G1 passed; Phase 2 complete, Gate G2 passed; Phase 3 complete (Gate G3 demo pending, owner-side); Phase 4 built.** Phase 0: the owner connected all four agents (Muse, Dots, Duet, Hermes) to the live Slice 0 server and each completed the spike loop; the Dots write test came back positive (writes work on Plus). Duet's and Dots' real check-in cadences are still to be recorded. **Phase 1 (core hub)** — Postgres task store with leases, full MCP task tools at protocol 0.2.0, Hermes REST + bearer path, minimal webhooks — see [Phase 1](PHASE1.md). The owner upgraded the live deployment on Dec 8, 2026 (agents reconnected once, because Slice 0 grants were memory-only), and **Gate G1 passed on Dec 9, 2026**: Muse created a validation task over MCP and Hermes claimed and completed it end to end over REST. **Phase 2 (consumer agents)** — the `ask_owner` approval/question queue with AP-6 payload-hash binding, answers delivered at check-in (protocol 0.3.0), the owner PWA with Web Push, and Hermes REST parity — see [Phase 2](PHASE2.md). The owner upgraded the live deployment on Dec 9, 2026 (no reconnect needed; grants persist), push notifications were validated end to end on the owner's phone, and **Gate G2 passed on Dec 9, 2026**: Muse raised the demo approval via `ask_owner`, the owner approved it from the phone PWA, and the decision plus the verbatim payload came back in Muse's next check-in. **Phase 3 (knowledge base)** — the shared curated KB with propose-then-curate (Hermes as curator, optimistic concurrency), the KB-7 owner gate on `profile/` and `decisions/` reusing the Phase 2 approval queue, full-text search, and the check-in change feed at protocol 0.4.0 — see [Phase 3](PHASE3.md). The owner upgraded the live deployment on Dec 9, 2026 (no reconnect needed; grants persist), moved every agent to the 0.4.0 setup messages, and declared Phase 3 complete; only the Gate G3 end-to-end demo remains, owner-side. **Phase 4 (orchestration)** is built — the boss lease with goal-brief failover (TK-5), delegation chains with server-computed hop counts and the hop limit (TK-4, TK-10), the plan gate on goal fan-out (TK-6), the wake registry with a boss-only roster, and backups plus the home-box migration runbook, at protocol 0.5.0 — see [Phase 4](PHASE4.md). Gate G4 is longitudinal by design (10 goals completed through delegation in ordinary use); the Phase 4 doc carries a first-delegation shake-down and a failover drill to run once after the upgrade. **Phase 5 (wishlist tranche 1)** is built — approval rules (AP-5, AP-7 replay, AP-8 budget caps), the audit timeline (ST-4), KB hygiene (KB-10), and track-record routing stats (ST-6), at protocol 0.6.0 — see [Phase 5](PHASE5.md). Deferred from the tranche: recurring goals (#2), glasses input (#3, external dependency), second opinions (#7, needs merge semantics), stuck-while-checking-in detection (#9 residual), and price ranking for routing (no cost data recorded). **Phase 7 (W-4, owner control, wake-ups and results)** is built — owner kill switch (AG-5), signed wake-ups + Tell it now (NT-5), secret scanner (KB-8), Results inbox with second-agent review (TK-8), setup acknowledgement + generator (AG-2, AG-7), usage display + low-usage alert (ST-3), hand-off approval mode (TK-6), and one-click owner export (KB-9), at protocol 0.8.0 — see [Phase 7](PHASE7.md); deployment is via Hermes after merge, then each agent adopts its 0.8.0 setup message.

### Risks

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| Consumer platforms change connector rules or check-in limits | High | High | Store limits per agent; adapter layer per platform; re-test on each platform release |
| A platform's connector does not support the OAuth flow Relay offers | Low | High | Verified Dec 8, 2026: Claude, Duet and Muse all support OAuth with DCR; CIMD and pre-registered clients kept as fallbacks; bearer over tailnet for local agents. Residual risk is per-client quirks (e.g. Claude's 10 s endpoint budget), tested in Phase 0 |
| Dots runs on the owner's ChatGPT Plus plan, where OpenAI's help center said custom MCP write tools are blocked (read/fetch only) | Resolved Dec 8, 2026 (was: certain on the current plan) | High | The owner's Phase 0 test on his own account showed Dots posting a result successfully, so writes work and Dots keeps the full tool set; the backup-boss role is not blocked by the plan gate. Residual risk: OpenAI could change Plus behavior later — if writes ever start failing, Dots falls back to a read-only role and the boss writes results back for it. The owner has ruled out paid upgrades (see the cost constraint under Deployment) |
| Duet's hourly polling makes multi-agent chains slow | High | Medium | Give Duet only async tasks; boss routes urgent work to wakeable agents |
| Knowledge base poisoned by injected content | Medium | High | Propose-then-curate; trust levels; owner approval for owner-only namespaces |
| Laptop or home box goes offline | Medium | Medium | Agents retry next check-in; move to always-on box in phase 4; health alerts |
| Usage costs rise because of frequent check-ins | Medium | Low | Tune intervals per agent; prefer wakes over fast polling |

### Open questions

- [x] Does Dots' wake subscription follow a standard (MCP resource subscription or a webhook lease)? **Answered Dec 8, 2026: no such mechanism found in OpenAI's documentation or supported MCP client features; Dots wake is `none`, and dots poll via their own scheduled tasks.**
- [ ] Can Duet call tools on a custom connector during scheduled background runs, or only while the user is chatting? **Partly answered Dec 8, 2026: Duet uses the Claude account's connectors proactively during its background work, but the cadence is Duet's own and cannot be configured or triggered externally; Phase 0 measures the real interval.**
- [x] Which ChatGPT plan is Dots on? **Answered Dec 8, 2026: ChatGPT Plus ($20/mo). Dots is included at no extra cost. The help center's read/fetch-only restriction for Plus did not hold on the owner's account — his Phase 0 test that night showed Dots posting a result to Relay — so Dots participates fully, including the backup-boss path; see the Analysis addendum and its correction.**
- [ ] Which embedding model: hosted (sends KB text out) or local (more setup, stays private)?
- [ ] Should OpenClaw replace Hermes as the local executor and curator, or run alongside it?
- [ ] Should the boss role be fixed (Muse) or chosen per goal based on the request's channel?
- [ ] Which off-machine storage target for encrypted backups?
