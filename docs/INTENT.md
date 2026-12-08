# Relay — Intent

Dec 8, 2026 · Naveen

This document covers why Relay exists and what "done" looks like. For how it is built, see the [Product Requirements](PRD.md).

## Intent

Relay is a self-hosted hub that lets one orchestrator agent hand work to other agents and keeps all of them on one task list and one shared knowledge base. It connects Meta Muse, ChatGPT Dots, Claude Duet, Hermes and any custom agent through MCP or webhooks, and it puts every approval in one queue on the owner's phone.

### Problem

Each personal agent works in its own silo. Muse, Dots and Duet each keep a private memory, a private task list and a private approval flow. None of them exposes an agent-to-agent API. Today the owner is the integration layer: copying context between apps, re-explaining decisions, and checking four inboxes for questions.

### Vision

The owner states a goal once. The orchestrator (Muse by default) splits it into tasks and assigns each to the agent best suited to it. Every agent picks up its work from Relay, reads the same shared knowledge, posts results back, and asks for approval through one queue. The owner sees the whole system on one screen and can pause any part of it.

### Why build it

- **Ownership.** Tasks, decisions and knowledge live in the owner's own Postgres, not a third party's servers.
- **Full participation for self-hosted agents.** Hermes and OpenClaw become first-class agents, not workarounds.
- **Control of the trust boundary.** The owner decides what each agent may do, what data it sees and what gets exposed to the internet.

### Design principles

1. **Pull first, push when possible.** Agents poll on their own schedulers; Relay wakes them through webhooks or triggers where the platform supports it. Relay never runs an agent itself.
2. **One protocol for every agent.** The same MCP tool set serves every agent. Webhooks and REST exist for agents that cannot speak MCP.
3. **The human approves anything consequential.** Spending money, sending messages, deleting data and acting on the owner's machines need explicit approval by default.
4. **Propose, then curate.** Agents propose knowledge; a curator merges it. No agent writes directly to trusted knowledge.
5. **Least privilege per agent.** Each agent has its own credentials, scopes and kill switch.
6. **Boring, portable infrastructure.** One NestJS service, one Postgres database, one Docker Compose file that runs on a laptop or an always-on home box.

## Goals, non-goals and success metrics

Version 1 succeeds when the owner can state one goal to Muse and watch it finish across at least three agents without copying anything between apps.

### Goals

- Connect Muse, Dots, Duet and Hermes through one hub, plus any custom agent that speaks MCP or HTTP.
- Let a designated boss agent split goals into tasks and delegate them, with a backup boss.
- Give every agent one shared, versioned knowledge base with provenance on every entry.
- Route every agent question and approval into one queue with phone push alerts.
- Show live status per agent: working, idle, blocked, offline, out of usage, next check-in.
- Run on a laptop or home server with Docker Compose, exposed safely through Tailscale Funnel.

### Non-goals (v1)

- Running or hosting the agents themselves. Relay coordinates; agents execute.
- Syncing the agents' native memories. Relay's knowledge base is the shared source of truth instead.
- Connecting directly to email, calendar or files. Agents bring what they read.
- Multi-user or team tenancy. Version 1 serves one owner.
- Browser automation of consumer agent apps.

### Success metrics

| Metric | Target (first 30 days) |
| --- | --- |
| Agents connected and checking in | 4 of 4 (Muse, Dots, Duet, Hermes) |
| Goals completed end to end through delegation | 10 or more |
| Task pickup latency, wakeable agents | Under 60 seconds |
| Task pickup latency, polling agents | At most one check-in interval |
| Approval round trip (request to owner decision) | Under 5 minutes median while owner is available |
| Knowledge proposals merged without owner edits | 80% or more |
| Unauthorized or unapproved consequential actions | 0 |

Agent availability is gated on the Phase 0 feasibility spike in the PRD: which agents can actually check in, at what cadence, and with what plan limits is verified claim by claim in the [Analysis](ANALYSIS.md) — notably Dots' write access depends on its ChatGPT plan, and Duet's check-in cadence is Duet's own, not a setting.

## Users and primary scenarios

Relay has one human user, the owner, and many agent users, each with a role the owner assigns.

### Roles

| Actor | Default role in Relay | Reaches owner's machines |
| --- | --- | --- |
| Owner | Sets goals, approves actions, curates knowledge, pauses agents | n/a |
| Muse | Boss: splits goals and delegates; personal tasks (shopping, travel, payments) | Yes, over Tailscale |
| Dots | Backup boss (blocked on the owner's Plus plan: its Relay connector is read-only — see Analysis addendum); work tasks (code, docs, Slack/Teams) | Yes, via ChatGPT desktop app |
| Duet | Inbox and calendar triage, briefs, follow-ups (async only) | No |
| Hermes | Local executor: scripts, cron, files; knowledge curator | Runs on them |
| Custom agent | Any role the owner grants (e.g. OpenClaw) | Depends on agent |

### Scenarios

1. **Delegate a goal.** The owner tells Muse: "Prepare the Q1 investor update." Muse creates a parent task and three subtasks: Duet gathers recent email threads, Dots drafts the deck, Hermes pulls metrics from a local database. Each agent picks up its subtask, posts its result, and Muse assembles the final output.
2. **Approve from the phone.** Dots needs to send a Slack message to an external channel. It calls `ask_owner`. The owner gets a push alert, taps Approve, and Dots continues at its next wake.
3. **Shared knowledge.** Duet learns that a vendor contract renews on March 1. It proposes a note. Hermes merges it into `projects/vendors`. At their next check-ins, Muse and Dots see the change in their `changes_since` feed.
4. **Local execution.** Muse asks for a test suite run on the owner's laptop. Relay routes it to Hermes, which runs an allowlisted command and posts the logs as an artifact.
5. **Failover.** Muse runs out of usage. Relay marks it `out_of_usage` and hands boss duties to Dots until Muse's reset time.
6. **Emergency stop.** The owner sees an agent looping. One tap pauses that agent, or all agents. Paused agents get an empty task list and a `paused` status on every check-in.
