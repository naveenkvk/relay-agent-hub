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

Relay is one NestJS service in front of one Postgres database, run with Docker Compose. Cloud agents reach it through Tailscale Funnel; local agents and the owner's dashboard use the private tailnet.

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

    subgraph Relay["Relay service: NestJS in Docker, one process"]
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

- **MCP (Streamable HTTP).** Endpoint `https://<host>/mcp`. OAuth 2.1 with PKCE, dynamic client registration (RFC 7591) and protected-resource metadata (RFC 9728). Pre-registered static clients for platforms that cannot register themselves (Muse needs this; a public client with no secret).
- **REST + webhook.** Endpoint `https://<host>/api/v1`. Bearer token per agent. Mirrors every MCP tool one to one. For scripts, Hermes skills, OpenClaw and any agent without MCP.
- **Private route.** Agents on the owner's tailnet (Muse over Tailscale, Hermes on localhost) can use the tailnet hostname instead of the public Funnel URL.

### Wake adapters

A wake adapter tells an agent that new work is waiting. Relay supports four kinds; an agent with none relies on its next check-in.

| Adapter | How Relay wakes the agent | Used by |
| --- | --- | --- |
| `webhook` | `POST` to an agent-provided URL, HMAC-SHA256 signed | Hermes, OpenClaw, custom agents |
| `subscription` | Agent subscribes to a wake event with a TTL and renews it; Relay notifies subscribers | Dots (expected; confirm against OpenAI docs) |
| `platform_trigger` | Relay calls the platform's own trigger API with a stored token (e.g. a Claude Code routine trigger) | Claude Code routines, future platforms |
| `none` | No push; work waits for the next check-in | Muse, Duet |

### Per-agent adapter matrix

| Agent | Transport | Auth | Check-in interval | Wake | Notes |
| --- | --- | --- | --- | --- | --- |
| Muse | MCP | OAuth, static public client `relay-muse` | 5 min (configurable) | none | Can also reach Relay over tailnet; boss by default |
| Dots | MCP (custom MCP server plugin) | OAuth + DCR | 30 min minimum | subscription | Added on chatgpt.com in a browser |
| Duet | MCP (Claude custom connector) | OAuth + DCR | Hourly | none | Async work only; refuses blanket "do anything" permissions |
| Hermes | MCP (local) or REST | Bearer token | Configurable (cron) | webhook | Local executor and curator |
| Custom | MCP or REST | OAuth or bearer | Agent-defined | webhook or none | Capability flags declared at registration |

Check-in intervals come from each platform's scheduler limits and will change; Relay stores them per agent instead of hard-coding them.

### Check-in protocol

1. Agent calls `check_in` with its status, optional usage numbers and its `kb_cursor`.
2. Relay returns: assigned tasks, answered questions, paused flag, knowledge changes since the cursor, and the next expected check-in time.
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
| AG-2 | Generate per-platform connector URL, credentials and setup message | P0 |
| AG-3 | Declare capabilities per agent (e.g. `local_exec`, `email`, `code`, `payments`) used for routing | P0 |
| AG-4 | Per-agent permission scopes: which tools it may call and which actions need approval | P0 |
| AG-5 | Pause, resume and revoke one agent or all agents in one action | P0 |
| AG-6 | Rotate credentials without re-registering the agent | P1 |

### Tasks and orchestration

| ID | Requirement | Priority |
| --- | --- | --- |
| TK-1 | Tasks have title, goal, inputs, done-when criteria, owner agent, parent task, priority, due date and status | P0 |
| TK-2 | Status lifecycle: `queued` → `claimed` → `in_progress` → `needs_input` / `in_review` → `done` / `failed` / `cancelled` | P0 |
| TK-3 | Claiming is atomic with a lease; an expired lease returns the task to `queued` | P0 |
| TK-4 | A boss agent can create subtasks and assign them to other agents by name or by capability | P0 |
| TK-5 | Backup boss takes over when the boss is paused, offline or out of usage | P0 |
| TK-6 | Optional approval gate on delegation: owner approves a plan before subtasks are released | P0 |
| TK-7 | Hand-off chains: a result can automatically create the next task for another agent | P1 |
| TK-8 | Review step: a second agent checks a result before it is marked done | P1 |
| TK-9 | Idempotency keys on task creation so retries never duplicate work | P0 |
| TK-10 | Hop limit on delegation depth (default 3) to stop agents delegating in loops | P0 |

### Knowledge base

| ID | Requirement | Priority |
| --- | --- | --- |
| KB-1 | Documents organized in namespaces: `profile/`, `projects/`, `decisions/`, `people/`, `runbooks/`, `inbox/` | P0 |
| KB-2 | Agents write only to `inbox/` via `propose_note`; each proposal records agent, time, source and trust level | P0 |
| KB-3 | A curator (Hermes or the owner) merges, edits or rejects proposals | P0 |
| KB-4 | Every document is versioned; up to 20 prior versions kept and diffable | P0 |
| KB-5 | Hybrid search: full-text plus pgvector semantic search | P0 |
| KB-6 | Change feed with per-agent cursors (`changes_since`) | P0 |
| KB-7 | Owner-only namespaces (`profile/`, `decisions/`) need owner approval to change | P0 |
| KB-8 | Secret scrubbing on write: strings that look like keys, passwords or card numbers are rejected | P0 |
| KB-9 | Export the whole knowledge base as a markdown folder | P1 |

### Approvals and questions

| ID | Requirement | Priority |
| --- | --- | --- |
| AP-1 | Agents raise a question or approval request with context, options and a default | P0 |
| AP-2 | One queue across all agents, sorted by urgency and age | P0 |
| AP-3 | Answers are delivered at the agent's next check-in and trigger a wake if supported | P0 |
| AP-4 | Requests expire after a configurable time; expired requests resolve to deny | P0 |
| AP-5 | Policy rules auto-approve low-risk categories per agent | P1 |

### Status, usage and observability

| ID | Requirement | Priority |
| --- | --- | --- |
| ST-1 | Per-agent status: `working`, `idle`, `blocked`, `stale`, `offline`, `out_of_usage`, `paused` | P0 |
| ST-2 | Show last and next expected check-in per agent | P0 |
| ST-3 | Record usage remaining and reset time when an agent reports it | P1 |
| ST-4 | Append-only audit log of every tool call, task change and approval | P0 |
| ST-5 | Move a task to another agent from the dashboard | P0 |

### Notifications and inbox

| ID | Requirement | Priority |
| --- | --- | --- |
| NT-1 | Web Push (VAPID) alerts for approvals, failures and stale agents | P0 |
| NT-2 | Installable PWA dashboard for desktop and phone | P0 |
| NT-3 | Daily digest email of completed work and open items | P1 |
| NT-4 | Private inbound email address; forwarded mail becomes a task or knowledge proposal (sender allowlist) | P2 |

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
| `kb_docs` | id, path (unique), namespace, title, body (encrypted), embedding vector(1536), version, updated_by, updated_at | Current version of each document |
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
| Public endpoint attacked | Only `/mcp`, `/api/v1`, `/oauth` and `/.well-known` exposed through Funnel; dashboard and database stay on tailnet; per-agent and per-IP rate limits | P0 |
| Stolen agent token | Short-lived OAuth access tokens (1 h) with refresh rotation; per-agent revoke; scopes limit blast radius | P0 |
| Agent exceeds its role | Scope-filtered tool list; consequential actions require `ask_owner`; global and per-agent pause | P0 |
| Webhook spoofing or replay | HMAC-SHA256 signatures with timestamp; 5-minute replay window; event IDs deduplicated | P0 |
| Secrets leak into shared knowledge | Secret scanner on every write; rejected writes logged | P0 |
| Host compromise via the hub | Runs in Docker as non-root; no host mounts except its data volume; no shell tools in Relay itself | P0 |
| Data loss | Nightly encrypted `pg_dump` to off-machine storage; restore tested monthly | P0 |

### Privacy

- All data stays in the owner's Postgres. No telemetry leaves the box.
- Document bodies, task inputs and results are encrypted at the column level with a key held outside the database (env or OS keychain).
- Retention: finished tasks auto-delete after a configurable period (default 180 days); audit log kept 1 year.
- Relay never calls a model provider itself in v1. Embeddings, if used, run through a provider the owner chooses or a local model; this is the only outbound data path and it is off by default.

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

- **Service:** NestJS (TypeScript), official MCP TypeScript SDK, one process serving MCP, REST, OAuth and the dashboard API.
- **Database:** PostgreSQL 16 + pgvector; Prisma or Drizzle for migrations.
- **Jobs:** pg-boss (Postgres-backed queue) for wakes, lease expiry, retries and digests; no Redis needed.
- **Dashboard:** React PWA served by the same service; Web Push via VAPID.
- **Exposure:** Tailscale Funnel for the public routes; tailnet-only for the dashboard.

### Deployment

1. Docker Compose with three services: `relay`, `postgres`, `tailscale` (sidecar running Funnel).
2. Phase 1 runs on the owner's laptop for development and testing.
3. Phase 2 moves the same Compose file to an always-on home box on the tailnet. The Funnel hostname moves with it, so agents do not need reconnecting.
4. Configuration through environment variables; secrets from a `.env` file excluded from git or from 1Password CLI.
5. Nightly `pg_dump`, encrypted with `age`, uploaded to object storage.

## Milestones, risks and open questions

Version 1 takes about eight weeks of part-time work, delivered in four phases. Hermes comes first because it is the one agent fully under the owner's control, so the core can be tested before any consumer platform is involved.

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

### Risks

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| Consumer platforms change connector rules or check-in limits | High | High | Store limits per agent; adapter layer per platform; re-test on each platform release |
| Muse's connector does not support the OAuth flow Relay offers | Medium | High | Static public client; tailnet bearer-token fallback |
| Duet's hourly polling makes multi-agent chains slow | High | Medium | Give Duet only async tasks; boss routes urgent work to wakeable agents |
| Knowledge base poisoned by injected content | Medium | High | Propose-then-curate; trust levels; owner approval for owner-only namespaces |
| Laptop or home box goes offline | Medium | Medium | Agents retry next check-in; move to always-on box in phase 4; health alerts |
| Usage costs rise because of frequent check-ins | Medium | Low | Tune intervals per agent; prefer wakes over fast polling |

### Open questions

- [ ] Does Dots' wake subscription follow a standard (MCP resource subscription or a webhook lease)? Confirm against OpenAI's current docs before building the adapter.
- [ ] Can Duet call tools on a custom connector during scheduled background runs, or only while the user is chatting?
- [ ] Which embedding model: hosted (sends KB text out) or local (more setup, stays private)?
- [ ] Should OpenClaw replace Hermes as the local executor and curator, or run alongside it?
- [ ] Should the boss role be fixed (Muse) or chosen per goal based on the request's channel?
- [ ] Which off-machine storage target for encrypted backups?
