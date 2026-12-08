# Relay — Feature Wishlist

Dec 8, 2026 · Naveen

Ideas that would build on Relay's core once v1 works. **None of these are in scope yet.** They are not commitments and carry no priority. Where the [PRD](PRD.md) already covers an idea in whole or in part, the "In the PRD" column names the requirement, so this list adds to the PRD instead of repeating it. An idea moves into the PRD, with a requirement ID and a priority, when it is picked up.

| # | Idea | What it would do | In the PRD |
| --- | --- | --- | --- |
| 1 | **Agent routing by skill and cost** | The boss picks who gets a task by each agent's track record, speed and price, instead of a fixed list. | Partly: AG-3 and TK-4 route by declared capability. Ranking by track record, speed and cost is new. |
| 2 | **Recurring goals** | Standing jobs such as "watch eBird alerts" or "check my inbox at 8" that Relay re-dispatches on a schedule. | No |
| 3 | **Glasses as an input** | VisionClaw sends what the owner sees or says straight into Relay as a new goal or a knowledge base note. | No |
| 4 | **Approval rules** | Auto-approve low-risk actions per agent, so the owner's phone only buzzes for what matters. | Yes: AP-5 (P1) |
| 5 | **Audit and replay** | A timeline of who did what with which context, so a task can be rerun with a different agent. | Partly: ST-4 is the audit log and ST-5 moves a task to another agent. Replaying a finished task with its original context is new. |
| 6 | **Agent handoff chains** | One agent's output becomes the next one's input: for example Dots researches, Duet drafts and Hermes files it locally. | Yes: TK-7 (P1) |
| 7 | **Second opinions** | Send the same question to two agents and have the boss compare or merge the answers before they reach the owner. | Partly: TK-8 has a second agent review a result. Asking two agents in parallel and merging their answers is new. |
| 8 | **Budget and usage caps** | A spend and token limit per agent per day, with Relay pausing that agent's work when it hits its cap. | Partly: ST-3 records usage remaining and TK-5 fails over when the boss is out of usage. Owner-set caps that pause work are new. |
| 9 | **Health checks and failover** | If an agent is down or stuck, Relay reroutes the task and tells the owner once. | Mostly: the check-in protocol marks agents `stale` and `offline` and reassigns unclaimed tasks, TK-3 returns tasks with expired leases, TK-5 covers boss failover and NT-1 alerts on stale agents. Detecting an agent that is stuck while still checking in is new. |
| 10 | **Knowledge base hygiene** | Stale or conflicting notes get flagged, so agents don't act on old facts. | Partly: KB-3 has the curator resolve conflicts when merging proposals. Flagging notes that have gone stale, or that conflict with notes already merged, is new. |
