# Relay — Personal Agent Hub

Relay is a self-hosted hub that lets one orchestrator agent hand work to other agents and keeps all of them on one task list and one shared knowledge base. It connects Meta Muse, ChatGPT Dots, Claude Duet, Hermes and any custom agent through MCP or webhooks, and puts every approval in one queue on the owner's phone.

## Documents

| Document | What it covers | Read it when |
| --- | --- | --- |
| [Intent](docs/INTENT.md) | Problem, vision, design principles, goals and non-goals, success metrics, users and scenarios | You want to know *why* Relay exists and what "done" looks like |
| [Product Requirements (PRD)](docs/PRD.md) | Architecture, agent connection model, functional requirements, MCP/REST/webhook spec, data model, security, deployment, milestones | You are building or reviewing Relay |
| [Analysis](docs/ANALYSIS.md) | Claim-by-claim verification of the plan's load-bearing assumptions, with sources and corrections | You want to know which assumptions are proven, corrected or still open |
| [Spike Runbook](docs/SPIKE.md) | Slice 0: what the spike proves, owner setup steps, per-agent connect instructions and setup messages, Phase 0 gate checklist | You are running the Phase 0 spike |
| [Feature Wishlist](docs/WISHLIST.md) | Ideas beyond v1 that are not in scope yet, each marked with how much of it the PRD already covers | You are deciding what to build after v1 |
| [Phase 1](docs/PHASE1.md) | Core hub: Postgres task store with leases, full MCP task tools, Hermes REST API, webhooks; upgrade steps, 0.2.0 setup message, Gate G1 demo | You are upgrading the live deployment or running Gate G1 |
| [Phase 2](docs/PHASE2.md) | Approval queue (`ask_owner`, AP-6 payload binding), owner PWA with Web Push, Hermes REST parity; upgrade steps, 0.3.0 setup messages, Gate G2 demo | You are upgrading to Phase 2 or running Gate G2 |
| [Phase 3](docs/PHASE3.md) | Knowledge base (`kb_read`/`kb_search`/`kb_propose`/`kb_apply`/`kb_reject`), propose-then-curate, owner gate on `profile/` and `decisions/`, change feed; upgrade steps, 0.4.0 setup messages, Gate G3 demo | You are upgrading to Phase 3 or running Gate G3 |
| [Phase 4](docs/PHASE4.md) | Orchestration: boss lease + failover (`boss_status`/`boss_claim`), delegation hop limits, plan gate, wake registry, backups + home-box runbook; upgrade steps, 0.5.0 setup messages, Gate G4 note | You are upgrading to Phase 4 or running the G4 shake-down |
| [Phase 5](docs/PHASE5.md) | Wishlist tranche 1: approval rules (AP-5), audit & replay (`replay_task`), KB hygiene (`kb_hygiene`), budget caps, track-record routing (`list_agents`); upgrade steps, 0.6.0 setup messages, deferred items | You are upgrading to Phase 5 |
| [W-3 Security](docs/W3-SECURITY.md) | Security hardening: owner pages on their own port (8443), secret rotation (owner action), password-guessing limits + lockout, Funnel on/off switch; deploy + verify steps, protocol still 0.6.0 | You are upgrading to W-3 or rotating secrets |
| [Phase 6](docs/PHASE6.md) | W-1 trust tiers & compartments: per-agent trust tiers, per-fact sensitivity/allowed-agents/compartment, one visibility predicate behind every KB read (MCP + REST), routing-hint stubs, `kb_refs` task context, combination guard, exposure flag + W-1.9 dashboard; upgrade steps, 0.7.0 setup messages | You are upgrading to Phase 6 |
| [Phase 7](docs/PHASE7.md) | W-4 owner control, wake-ups and results: owner kill switch, wake-ups + Tell it now, secret scanner, Results inbox with second-agent review, setup acknowledgement tracking + generator, usage display + low-usage alert, hand-off approval mode, one-click owner export; Hermes deploy steps, 0.8.0 setup messages | You are upgrading to Phase 7 |
| [Phase 8](docs/PHASE8.md) | W-5 delegation feedback + capability registry: task status reads (`get_task`, `list_delegated_tasks`), results back to the sender (`delegated_results`, `result_ready` wake), duplicate guard on `create_task`, capability declaration + routing by `required_capability`; Hermes deploy steps, 0.9.0 setup messages | You are upgrading to Phase 8 |
| [Phase 9](docs/PHASE9.md) | W-6 agent onboarding: database agent registry seeded with the original four, preset tiles (Muse, Dots, Duet, Grok, Wajo/Fo, Hermes, OpenClaw, Custom), guided connect steps with token-shown-once, consent screen lists registry agents, pending → active at first check-in, enforced tool permissions, edit/rotate/retire; Hermes deploy steps, 0.10.0 setup messages | You are upgrading to Phase 9 |
| [Phase 10](docs/PHASE10.md) | W-9 semantic KB search: local all-MiniLM embedding service, chunked hybrid ranking with trust-filter-before-ranking, exact keyword fallback when the service is down; Hermes deploy steps incl. embedding-service setup, 0.11.0 setup messages | You are upgrading to Phase 10 |
| [Owner UI](docs/OWNER-UI.md) | Relevance-first owner pages (needs-your-attention first, settings/trust/audit collapsed) and the Dec 12 clean-minimal design system: tokens, shell, components; UI-only, protocol unchanged | You are changing the owner pages |

## At a glance

```mermaid
flowchart TB
    subgraph Agents
        Muse["Muse<br/>Meta cloud · boss"]
        Dots["Dots<br/>OpenAI cloud"]
        Duet["Duet<br/>Anthropic cloud"]
        Hermes["Hermes<br/>local executor"]
        Custom["Custom agents<br/>MCP or REST"]
    end
    Funnel["Tailscale Funnel (public HTTPS)<br/>/mcp · /api/v1 · /oauth · /.well-known"]
    Tailnet["Tailnet / localhost<br/>private route"]
    Muse --> Funnel
    Dots --> Funnel
    Duet --> Funnel
    Hermes --> Tailnet
    Custom --> Tailnet
    subgraph Relay["Relay service (Fastify, Docker)"]
        MCP["MCP server"]
        OAuth["OAuth 2.1"]
        REST["REST + webhooks"]
        Dash["Dashboard API"]
        Core["Tasks · Knowledge base · Approvals · Wake dispatcher"]
    end
    Funnel --> MCP
    Funnel --> OAuth
    Tailnet --> REST
    Tailnet --> Dash
    MCP --> Core
    REST --> Core
    Core --> PG[("PostgreSQL 16 + pgvector")]
    Dash --> Phone["Owner phone<br/>PWA · Web Push"]
```

## Status

Phase 0 is complete (Dec 8, 2026): all four agents — Muse, Dots, Duet, Hermes — connected to the live Slice 0 server and completed the spike loop, and the Dots write test on ChatGPT Plus came back positive. Phase 1 (core hub) is live: Postgres task store with leases, the full MCP task loop at protocol 0.2.0, the Hermes REST API and minimal webhooks — see [Phase 1](docs/PHASE1.md) — and Gate G1 passed on Dec 9, 2026 (Muse created a task over MCP; Hermes claimed and completed it over REST). Phase 2 (consumer agents) is live: the `ask_owner` approval queue with payload-hash binding, the owner PWA with Web Push, and protocol 0.3.0 — see [Phase 2](docs/PHASE2.md) — and Gate G2 passed on Dec 9, 2026 (Muse raised the demo approval; the owner approved it from the phone PWA; the decision and verbatim payload returned at Muse's next check-in). Phase 3 (knowledge base) is live: the shared curated KB with propose-then-curate, the owner gate on `profile/` and `decisions/`, full-text search, and the check-in change feed at protocol 0.4.0 — see [Phase 3](docs/PHASE3.md); the owner declared it complete on Dec 9, 2026, with only the Gate G3 demo left to run, owner-side. Phase 4 (orchestration) is built: the boss lease with goal-brief failover, delegation hop limits, the plan gate, the wake registry, and backups with a home-box migration runbook at protocol 0.5.0 — see [Phase 4](docs/PHASE4.md); Gate G4 (10 goals done through delegation) is longitudinal and accrues in ordinary use after the upgrade. Phase 5 (wishlist tranche 1) is built: approval rules, audit & replay, KB hygiene, budget caps, and track-record routing at protocol 0.6.0 — see [Phase 5](docs/PHASE5.md). W-3 (security hardening) is built: owner pages on their own port (8443), password-guessing limits with a global lockout, and a Funnel on/off switch at protocol 0.6.0 — see [W-3](docs/W3-SECURITY.md); the W-3.2 secret rotation is owner action, still to do. Phase 6 (W-1 trust tiers & compartments) is built: per-agent trust tiers, per-fact sensitivity/allowed-agents/compartment enforced by one visibility predicate behind every KB read on MCP and REST, routing-hint stubs, `kb_refs` task context, the combination guard, and the exposure flag with a per-agent visibility dashboard at protocol 0.7.0 — see [Phase 6](docs/PHASE6.md); the Mac upgrade is owner-side, same drill as Phase 5. Phase 7 (W-4, owner control, wake-ups and results) is built: owner pause kill switch, signed wake-ups + Tell it now, secret scanner on inbound content, Results inbox with one-click second-agent review, setup acknowledgement tracking + setup-message generator, usage-remaining display with low-usage alert, hand-off approval mode, and one-click owner export at protocol 0.8.0 — see [Phase 7](docs/PHASE7.md); deployment to the Mac is via Hermes after merge, then each agent gets its 0.8.0 setup message. Phase 8 (W-5 delegation feedback + capability registry) is built: task status reads, results back to the sender, duplicate guard, and capability declaration/routing (AG-3/TK-4) at protocol 0.9.0 — see [Phase 8](docs/PHASE8.md); deployment is via Hermes after merge, then each agent gets its 0.9.0 setup message. Phase 9 (W-6 agent onboarding) is built: database agent registry, preset tiles, guided connect steps, consent-by-name, first-check-in activation, enforced tool permissions and edit/retire at protocol 0.10.0 — see [Phase 9](docs/PHASE9.md); deployment is via Hermes after merge, then each agent gets its 0.10.0 setup message. Phase 10 (W-9 semantic KB search) is built: local all-MiniLM embeddings with chunked hybrid ranking, trust-filter-before-ranking and keyword fallback at protocol 0.11.0 — see [Phase 10](docs/PHASE10.md); deployment is via Hermes after merge (including the one-time embedding-service setup on the Mac), then each agent gets its 0.11.0 setup message.
