# Relay — Claim Verification Analysis

Dec 8, 2026 · Prepared by Adimakkannan (Muse) at the owner's request

This document takes the claims the Relay plan and its Dec 8, 2026 critique rest on, checks each against primary documentation and current platform behavior, and records a verdict. Where a claim failed verification, the PRD has been amended in the same commit; the changes are listed at the end.

Method: claims were checked against the MCP authorization specification, Anthropic's official connector documentation, OpenAI's help material (via current secondary reporting, since the help articles themselves are the reference the PRD defers to), Tailscale's documented Funnel limits, and PostgreSQL references. Anything that could not be settled from sources is marked **Still open** rather than guessed.

## Verdicts at a glance

| # | Claim | Verdict |
| --- | --- | --- |
| C1 | The cloud agents have no proven way to poll Relay unattended (critique) | **Partly refuted** — proven for Muse and Claude; Duet proven with a cadence caveat; Dots plan-gated |
| C2 | Muse needs a pre-registered static OAuth client (PRD) | **Refuted** — Muse's connector flow supports OAuth 2.0 with dynamic client registration |
| C3 | Duet connects through a Claude custom connector (PRD) | **Verified** — with the caveat that Duet's check-in cadence is its own |
| C4 | Dots supports a "subscription" wake mechanism (PRD) | **Unsubstantiated** — no such mechanism found; treat Dots wake as `none` |
| C5 | Dots can fully participate through a custom MCP server (PRD, implied) | **Plan-gated** — write tools require Business/Enterprise/Edu; Pro is read/fetch only |
| C6 | Relay's OAuth 2.1 + PKCE + DCR + RFC 9728 design matches the MCP spec (PRD) | **Verified** — with two refinements (DCR is a SHOULD; Claude's endpoint latency budget) |
| C7 | Funnel safely exposes only the chosen paths (PRD) | **Verified, with constraints** — ports 443/8443/10000 only, `*.ts.net` names, unpublished bandwidth caps |
| C8 | Column-encrypted KB bodies conflict with Postgres full-text and vector search (critique) | **Verified** |
| C9 | "Embeddings off by default" contradicts KB-5's P0 hybrid search (critique) | **Verified** — internal inconsistency in the PRD |
| C10 | Muse can reach Relay over the tailnet (PRD) | **Misleading as written** — cloud agents connect from the provider's cloud, not from owner machines |
| C11 | Polling cost and multi-agent chain latency are material (critique) | **Stands** — analysis, not a checkable fact; arithmetic unchanged |
| C12 | Curator trust, boss lease, approval payload binding, protocol versioning (critique) | **Retained** — design judgments, not factual claims; PRD amended for the three concrete ones |

## Claim by claim

### C1 — Can the cloud agents actually check in unattended?

The critique grouped Muse, Dots and Duet together as "unverified." Verification separates them:

- **Muse — proven path.** Muse connects custom MCP servers through its documented custom-connector flow (OAuth 2.0 authorization code, or an API key), and Muse's background work can use a connected connector when the owner allows it. Muse also runs scheduled jobs. A scheduled job that calls Relay's `check_in` and acts on the result is therefore buildable today from documented pieces. The remaining unknowns are operational, not existential: the per-connector background permission is the owner's setting, and a 5-minute cadence means roughly 288 agent turns a day (see C11).
- **Claude (the app) — proven path.** Claude's scheduled tasks run custom-connector tools unattended in fresh cloud sessions, with Claude refreshing OAuth tokens itself; third parties run production workflows this way. This matters because Duet rides on the same account connectors (C3).
- **Duet — connector proven, cadence not owner-controlled.** Duet uses the connectors, memory and skills on the owner's Claude account; connectors are added once in Claude and Duet picks them up. Duet works proactively in the background on its own cloud computer and uses connectors while doing so. But nothing external can wake Duet, and its background-check cadence is Duet's own decision, not a setting Relay or the owner controls. The PRD's "hourly" interval is therefore an assumption to measure in Phase 0, not a configuration.
- **Dots — connector proven, participation plan-gated.** See C4 and C5.

Net: the critique's framing was too broad. The genuinely unproven pieces are narrower: Dots write access on a personal plan, Dots wake, and Duet's cadence. The Phase 0 spike survives, but its scope shrinks from "prove the agents can show up" to "measure cadences, confirm the ChatGPT plan, and shake out per-platform quirks."

### C2 — Does Muse need a static OAuth client?

No. Muse's custom-connector flow supports the OAuth 2.0 authorization code flow and dynamic client registration (the server supplies a registration endpoint; Muse registers itself). A pre-registered static public client is a fallback for servers without DCR, not a Muse requirement. The PRD's parenthetical "(Muse needs this; a public client with no secret)" has been corrected.

### C3 — Duet through a Claude custom connector

Verified. Duet has no separate connector screen; it uses the Claude account's connectors, added under Customize → Connectors as a custom (remote MCP) connector with OAuth (DCR "register automatically," or CIMD). Two consequences the PRD did not state: (1) Relay's OAuth server will see Duet arrive as a Claude client, so Relay cannot distinguish Duet from Claude by client registration alone — it must distinguish by token/scope assignment at consent time; (2) Duet's async-only role is consistent with its design, and its check-in interval cannot be promised.

### C4 — The Dots "subscription" wake adapter

No standard or OpenAI mechanism matching the PRD's description ("agent subscribes to a wake event with a TTL and renews it; Relay notifies subscribers") was found in OpenAI's documentation or in the MCP specification's supported client features. MCP notifications travel over a live session; a sleeping agent holds no session to notify. Verdict: unsubstantiated. The adapter has been removed from the per-agent matrix (Dots wake is now `none`); dots are always-on agents with their own scheduled tasks, so polling is the mechanism.

### C5 — Dots participation is plan-gated

OpenAI's help material (as reported Nov 2026) gates custom MCP servers by plan: full support including write actions on Business and Enterprise/Edu workspaces; **Pro can connect custom servers with read/fetch permissions only**; Plus and Free are not listed for custom servers at all. Relay's loop needs writes (`claim_task`, `post_result`, `ask_owner`). If Dots runs on a personal Pro plan, it can read its tasks but cannot claim or complete them through the connector, and the Dots row of the matrix fails as designed. This is now a Phase 0 check and a tracked risk. Which plan Dots is on is an open question for the owner (added to the PRD).

**Update, Dec 8, 2026 (later that night):** the Phase 0 check settled it — on the owner's ChatGPT Plus account, Dots wrote to Relay successfully. The gate described here is OpenAI's documented position, not the behavior of the owner's account; see the correction after the addendum at the end of this document.

### C6 — OAuth design vs the MCP specification

Verified against the MCP authorization specification: when an HTTP-based MCP server implements authorization, it MUST implement OAuth 2.1 with appropriate security measures; PKCE is mandatory for clients; protected-resource metadata (RFC 9728) is required of servers; authorization-server metadata (RFC 8414) is required of clients and recommended for servers. Two refinements:

- **Dynamic client registration (RFC 7591) is a SHOULD, not a MUST.** Some clients will not register dynamically. Relay should support DCR *and* CIMD (Client ID Metadata Documents), which Claude prefers in some configurations, plus pre-registered clients as a fallback — the PRD already kept the fallback; it now names CIMD too.
- **Claude imposes an endpoint latency budget:** discovery, registration and token endpoints must respond within 10 seconds (30 seconds for refresh). A cold-starting service on a home box behind Funnel must stay inside that budget, which is now an explicit non-functional constraint.
- Claude does not support the `client_credentials` grant for connectors, so machine-to-machine tokens are not an option for the Claude-family agents; the user-consent flow is required. Relay's design already assumes this.

The critique's warning about hand-rolling an OAuth server stands as engineering judgment: the protocol surface is stable and well documented, but correctness is in the details (exact redirect matching, audience validation, refresh rotation). Build it on the MCP TypeScript SDK's auth support and test against the real clients in Phase 0/1 rather than in the abstract at the end of Phase 1.

### C7 — Tailscale Funnel constraints

Verified: Funnel listens only on public ports 443, 8443 and 10000; serves only `*.ts.net` hostnames (no custom domain; a CNAME does not fix the certificate); is TLS-only; carries non-configurable bandwidth limits that Tailscale does not publish (field reports suggest they are modest — fine for tool calls, wrong for bulk artifact transfer); and provides no authentication of its own. The hostname is a public DNS name with a publicly logged certificate, so the endpoint should be treated as discoverable, not secret. Path-based routing to different backends is available in the tailscale serve/Funnel configuration itself, so the PRD's "only these paths are public" can and should be enforced there, not only in NestJS routing. The PRD's security table now says so.

### C8 — Encryption vs search

Verified. PostgreSQL full-text search builds a `tsvector` from plaintext; a tsvector built from ciphertext is useless, and a tsvector built from plaintext *is* the plaintext's index (storing it defeats the encryption). The only in-database workaround — decrypting inside the query with pgcrypto — puts the key in the database, defeating column encryption's purpose. pgvector similarity search over encrypted vectors has the same problem, plus a full decrypt per query. The PRD contradicted itself: `kb_docs.body` was specified as encrypted while KB-5 required server-side hybrid search over those bodies. Resolution adopted in the PRD: KB bodies stay plaintext inside Postgres (protected by host disk encryption and encrypted backups); column-level encryption is reserved for credential material, which is never searched.

### C9 — Embeddings off by default vs KB-5

Verified by reading the PRD: the privacy section made embeddings opt-in/off-by-default while KB-5 made hybrid (full-text + vector) search a P0 requirement. Resolution adopted: v1 search is full-text only (P0); semantic search moves to P1, at which point the owner picks a hosted or local embedding model.

### C10 — "Muse can also reach Relay over tailnet"

Misleading as written. Cloud agents (Muse, Dots, Duet) connect to MCP servers from their providers' clouds, not from the owner's machines, so none of them can be a node on the owner's tailnet. The tailnet route is real only for an agent process running on hardware the owner controls — Hermes on the Mac, or an agent on a VM the owner joins to the tailnet. The matrix now scopes the tailnet note accordingly. (This also means the boss's low-latency tailnet path exists only if the boss runs on owner-controlled infrastructure.)

### C11 — Polling cost and chain latency

Not externally checkable; the arithmetic stands. A 5-minute Muse check-in is ~288 agent turns/day before any real work; a four-agent chain where one link polls hourly has an end-to-end latency measured in hours. Both numbers belong in the intent doc's expectations, and check-in intervals should be tuned per agent with cost in view — the PRD's risk row already gestures at this; no change beyond the Phase 0 instruction to measure real cadences.

### C12 — Design judgments retained

Three critique points were recommendations, not facts, and are adopted into the PRD as requirements: approvals bind to a hash of the exact action payload (new AP-6); boss duties are held under a lease with a goal brief in the KB so failover transfers intent, not just subtasks (TK-5 amended); `check_in` returns Relay's protocol version so stale pasted setup instructions are detectable (check-in protocol amended). The curator-trust point (Hermes is both an untrusted agent and the merge gate) is partially mitigated by KB-7's owner approval for owner-only namespaces; extending owner approval to all `external`-trust proposals is left as an owner decision rather than silently specified.

## Corrections to the original critique

Two, for the record:

1. The critique said three of the four agents had "no proven way" to do scheduled check-ins. That was wrong for Muse (documented end to end) and too strong for Duet (connector path documented; only cadence is unproven). The accurate statement is C1's.
2. The critique implied the Phase 1 OAuth build would likely be "the wrong OAuth." The protocol surface is in fact stable and specified (C6); the real risk is implementation correctness and per-client quirks, which argues for testing against real clients early — a sequencing point, not a redesign.

## Changes made to the PRD in this commit

- Added **Phase 0 feasibility spike** (one week, toy `check_in` server) ahead of Phase 1, with per-agent proof points: DCR/CIMD registration, unattended scheduled check-in, one acted-on task, measured cadence, ChatGPT plan check, Claude's 10-second endpoint budget.
- Agent matrix corrected: Muse auth via DCR with static client as fallback only, tailnet note scoped to owner-run agents; Dots wake `subscription` → `none`, plan gate noted; Duet cadence marked Duet-controlled, connector account-sharing noted.
- Wake adapter table: `subscription` marked unsubstantiated.
- KB-5 split: full-text search P0, semantic search P1. Privacy section aligned (embeddings arrive with P1).
- Data model: `kb_docs.body` is plaintext and full-text indexed; column encryption reserved for credentials (privacy section rewritten to match).
- New AP-6: approvals bind to a hash of the exact action payload.
- TK-5 amended: boss lease + goal brief in the KB for failover.
- Check-in protocol: Relay returns its protocol version; stale setup instructions are flagged.
- Security table: Funnel path split enforced in tailscale serve/Funnel config; Funnel's port/hostname/bandwidth constraints recorded.
- Risks: OAuth-flow risk downgraded with reasons; new risk for the Dots plan gate.
- Open questions: Dots wake question marked answered; Duet background question marked partly answered; new question — which ChatGPT plan is Dots on?
- INTENT: success-metrics note pointing here, so "4 of 4 agents" is read as gated on Phase 0.

## Sources

- MCP authorization specification — https://modelcontextprotocol.io/specification/2025-03-26/basic/authorization
- Anthropic, Authentication for connectors (DCR, CIMD, static headers, latency budgets, no client_credentials) — https://claude.com/docs/connectors/building/authentication
- Claude scheduled tasks using a custom connector with OAuth refresh — https://github.com/giancarlosgza/blog-kit/issues/1
- Duet uses the Claude account's connectors (added once in Claude; account-wide) — https://docs.personalagentproxy.com/agents/mcp/
- Duet background behavior ("reads its messages … on its own background check"; nothing can wake Duet) — https://github.com/calebgrimes/claude-duet-bridge
- ChatGPT custom MCP servers by plan (Business/Enterprise full, Pro read-only) — https://www.postbase.so/blog/chatgpt-mcp
- ChatGPT scheduled tasks and their limits — https://crontap.com/mcp/chatgpt-cron-jobs
- ChatGPT dots: always-on agents, shared plugin permissions, scheduled tasks — https://storeseo.com/agent/chatgpt-dots
- Tailscale Funnel limits (ports, `*.ts.net`, TLS, bandwidth) — https://www.ssdnodes.com/learn/tailscale-funnel-limits-and-ports
- PostgreSQL full-text search on encrypted data — https://exchangetuts.com/how-do-you-do-a-postgresql-fulltext-search-on-encoded-or-encrypted-data-1641313563937128

## Addendum — Dec 8, 2026: the owner's plans and the $0 rule

Later on Dec 8, 2026 the owner stated his plans and a hard constraint: **ChatGPT Plus ($20/mo) and Claude Pro ($20/mo), and no cost beyond those two subscriptions.** Checked the same day:

- **Dots is included in Plus.** OpenAI opened dots to Plus worldwide on Dec 2, 2026 at no extra cost (one dot, Plus usage limits, gradual rollout). No upgrade is needed for Dots to exist.
- **But on Plus, custom MCP is read/fetch-only.** OpenAI's help center restricts write-capable custom MCP connectors to Business, Enterprise and Edu workspaces; Plus and Pro get read/fetch only. Some third-party guides claim Developer Mode unlocks writes on Plus, and OpenAI's own pages disagree with each other — so Phase 0 includes a five-minute test on the owner's own account. Planning assumption: read-only. Consequence: Dots can `check_in`, read its tasks and search the KB (Relay will annotate those tools `readOnlyHint` so ChatGPT offers Dots exactly the read set), but it cannot claim tasks, post results, ask the owner, or create tasks — so **the backup-boss role cannot route through Dots under this constraint**. Dots' working role becomes read-only participant: it reads Relay state, does its work inside ChatGPT, and reports to the owner there; the boss (or the owner) writes results back into Relay.
- **Tailscale is free for this.** The Personal plan is $0 ("free forever"): up to 6 users, unlimited user devices, 50 tagged resources, and Funnel included on every plan. It is for non-commercial use; a tailnet under a personal account qualifies. Relay needs one user and a handful of devices.
- **Everything else in the design can be $0:** hosting on the owner's own laptop or home box (no VPS), the `*.ts.net` name (no domain purchase), the open-source stack (NestJS, Postgres, pg-boss), Web Push, and Muse on its existing allowance. Two watch-items: backups must go to storage the owner already has or a free tier, not paid object storage; and P1 embeddings should use a local model, not a hosted API.

Total incremental cost of Relay as amended: **$0**. The constraint's only real casualty is Dots' write access, recorded above. The PRD has been amended in the same commit: the Dots matrix row and risk now treat read-only as the confirmed planning assumption, the plan open question is marked answered, and the deployment section carries the cost constraint.

Addendum sources:

- Dots included in Plus from Dec 2, 2026 — https://www.digitaltrends.com/computing/chatgpt-plus-just-got-the-ai-agent-that-used-to-need-a-100-pro-plan/
- Dots plan availability and limits (OpenAI-sourced explainer) — https://stacktr.ee/blog/what-are-chatgpt-dots
- OpenAI setup guidance: Plus/Pro custom MCP is read/fetch-only; writes need Business/Enterprise/Edu — https://help.boomi.com/docs/Atomsphere/Platform/Connect_chatgpt_setup
- OpenAI's pages disagree on Plus MCP rights; help center is the stricter source — https://fastero.com/blog/chatgpt-mcp
- Tailscale pricing (Personal $0, checked Dec 8, 2026) — https://www.ssdnodes.com/learn/tailscale-pricing-explained
- Tailscale free plan details, Funnel on all plans — https://everpod.ai/guides/tailscale-pricing

### Correction — Dec 8, 2026, later that night: Dots writes work on Plus

The owner's Phase 0 test on his own ChatGPT Plus account settled the open item the other way: Dots connected to the live Relay server and **successfully posted a result with a write tool**. The planning assumption in the addendum above (Plus is read/fetch-only, backup-boss role blocked) is therefore **superseded** and should not be planned against.

Consequences, applied in the same commit as Phase 1:

- Dots receives Relay's full tool set in Phase 1. Write tools stay annotated as writes (`readOnlyHint: false`) for every agent, Dots included; read tools keep `readOnlyHint: true` as accurate metadata, not as a gate.
- The backup-boss role is no longer blocked by the plan gate.
- The help-center wording remains OpenAI's documented position, and the third-party disagreement noted above is real; the operative fact for this deployment is the behavior of the owner's own account. Residual risk (OpenAI changing Plus behavior later) is recorded in the PRD risk table, with the read-only role as the fallback.
