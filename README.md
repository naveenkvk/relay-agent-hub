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
    subgraph Relay["Relay service (NestJS, Docker)"]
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

Slice 0 (the Phase 0 spike) is built: an OAuth-protected MCP server with `check_in` and `post_result`, an automated end-to-end proof in `test/spike.test.ts`, and Docker + Tailscale deployment in [the spike runbook](docs/SPIKE.md). Live per-agent connection proofs are the remaining Phase 0 gate items.
