# Relay — Feature Wishlist

Dec 8, 2026 · Naveen

Ideas that would build on Relay's core once v1 works. They are not commitments and carry no priority. Where the [PRD](PRD.md) already covers an idea in whole or in part, the "In the PRD" column names the requirement, so this list adds to the PRD instead of repeating it. An idea moves into the PRD, with a requirement ID and a priority, when it is picked up.

**Status (Dec 9, 2026):** Wishlist Tranche 1 — items **#1 (track-record
half), #4, #5, #8 and #10** — was picked up and **implemented in
[Phase 5](PHASE5.md)** (protocol 0.6.0). Items #2 and #3 remain deferred
(#3 on the external VisionClaw dependency), #6 was already covered by
TK-7 hop chains, #7 is the next-tranche candidate (needs merge
semantics), and #9 is mostly covered with stuck-while-checking-in
detection noted as the residual.

| # | Idea | What it would do | In the PRD |
| --- | --- | --- | --- |
| 1 | **Agent routing by skill and cost** | The boss picks who gets a task by each agent's track record, speed and price, instead of a fixed list. | Partly: AG-3 and TK-4 route by declared capability. Ranking by track record, speed and cost is new. **Status: track-record + speed ranking implemented in Phase 5 (`list_agents`); price ranking deferred — Relay records no cost data.** |
| 2 | **Recurring goals** | Standing jobs such as "watch eBird alerts" or "check my inbox at 8" that Relay re-dispatches on a schedule. | No. **Status: deferred (needs a scheduler design).** |
| 3 | **Glasses as an input** | VisionClaw sends what the owner sees or says straight into Relay as a new goal or a knowledge base note. | No. **Status: deferred (external VisionClaw dependency).** |
| 4 | **Approval rules** | Auto-approve low-risk actions per agent, so the owner's phone only buzzes for what matters. | Yes: AP-5 (P1). **Status: implemented in Phase 5.** |
| 5 | **Audit and replay** | A timeline of who did what with which context, so a task can be rerun with a different agent. | Partly: ST-4 is the audit log and ST-5 moves a task to another agent. Replaying a finished task with its original context is new. **Status: implemented in Phase 5 (`replay_task`, audit timeline).** |
| 6 | **Agent handoff chains** | One agent's output becomes the next one's input: for example Dots researches, Duet drafts and Hermes files it locally. | Yes: TK-7 (P1). **Status: already covered by TK-7 hop chains (Phase 4); nothing new built.** |
| 7 | **Second opinions** | Send the same question to two agents and have the boss compare or merge the answers before they reach the owner. | Partly: TK-8 has a second agent review a result. Asking two agents in parallel and merging their answers is new. **Status: deferred to the next tranche (needs merge semantics).** |
| 8 | **Budget and usage caps** | A spend and token limit per agent per day, with Relay pausing that agent's work when it hits its cap. | Partly: ST-3 records usage remaining and TK-5 fails over when the boss is out of usage. Owner-set caps that pause work are new. **Status: implemented in Phase 5.** |
| 9 | **Health checks and failover** | If an agent is down or stuck, Relay reroutes the task and tells the owner once. | Mostly: the check-in protocol marks agents `stale` and `offline` and reassigns unclaimed tasks, TK-3 returns tasks with expired leases, TK-5 covers boss failover and NT-1 alerts on stale agents. Detecting an agent that is stuck while still checking in is new. **Status: mostly covered; stuck-while-checking-in detection is the noted residual, not built.** |
| 10 | **Knowledge base hygiene** | Stale or conflicting notes get flagged, so agents don't act on old facts. | Partly: KB-3 has the curator resolve conflicts when merging proposals. Flagging notes that have gone stale, or that conflict with notes already merged, is new. **Status: implemented in Phase 5 (`kb_hygiene`).** |
