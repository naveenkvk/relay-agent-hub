# Slice 0 — Spike Runbook

Slice 0 is Relay's real skeleton, not a throwaway: a Fastify service exposing an OAuth-protected MCP endpoint with two tools (`check_in`, `post_result`) and one demo task. Its job is to answer Phase 0's questions with real connections (see [PRD](PRD.md#milestones-risks-and-open-questions) and [Analysis](ANALYSIS.md)):

1. Can each cloud agent register (DCR) and connect?
2. Can it call `check_in` **unattended**, on a schedule?
3. Can it act on the returned task and close the loop with `post_result`?
4. Can Dots — on the owner's ChatGPT Plus plan — call a **write** tool at all?
5. Do the OAuth endpoints answer well inside Claude's 10-second budget? (They answer in milliseconds locally; Funnel adds relay latency — watch for timeouts during connect.)

The automated half of the proof lives in `test/spike.test.ts`: discovery → DCR → consent → PKCE exchange → MCP `check_in` → `post_result` → refresh rotation, plus the negative cases. Run it with `npm test`. The live half needs the owner's box and accounts — steps below.

## What runs where

- Relay runs in Docker on the owner's always-on box (or laptop for the first test).
- Tailscale is installed on the same box: **Funnel** exposes only `/mcp`, the OAuth paths and `/.well-known`; **Serve** keeps the status page on the tailnet.
- Total cost: $0 (Tailscale Personal plan; see the cost constraint in the PRD).

## Owner setup (one time, ~15 minutes)

1. **Tailscale.** Create a free Personal account at tailscale.com (sign up with a personal identity — a custom-domain signup is treated as business use), install Tailscale on the box, and enable HTTPS certificates + the `funnel` node attribute in the tailnet policy (Tailscale prompts for both).
2. **Docker.** Install Docker Desktop (Mac/Windows) or Docker Engine (Linux) on the box.
3. **Relay.** Clone this repo on the box, then:
   ```sh
   cp .env.example .env
   # set OWNER_PASSWORD to a long random value; leave PUBLIC_URL for step 5
   docker compose up -d
   curl http://127.0.0.1:3000/healthz   # {"ok":true,...}
   ```
4. **Expose it.** `sh deploy/funnel.sh` — it prints your public `*.ts.net` host.
5. **Point Relay at its public name.** Put `PUBLIC_URL=https://<that host>` in `.env` (no trailing slash), then `docker compose up -d` again. OAuth metadata is built from this value; if it doesn't match the address agents connect to, sign-in fails.
6. **Verify discovery from anywhere** (your phone off Wi-Fi works):
   ```sh
   curl https://<host>/.well-known/oauth-protected-resource
   curl https://<host>/.well-known/oauth-authorization-server
   ```
   Both should return JSON naming the same host.

## Connect Claude (and Duet)

1. In Claude: **Customize → Connectors → Add custom connector**. Name: `Relay`. URL: `https://<host>/mcp`.
2. Choose **Sign in now** / **Register automatically** (DCR) if asked. Claude opens Relay's consent page: pick the agent name **`claude`**, enter the owner password, approve.
3. Back in Claude, start a chat with the Relay connector enabled and paste the **setup message** below. Ask Claude to create its recurring check-in (a scheduled task) as the message instructs.
4. Duet uses the same account connector — no second add. Give Duet the same setup message (agent name `duet`) and approve its consent as `duet` when it connects. Duet checks in on its own background schedule; note the real interval it settles into — that's a Phase 0 measurement.

### Setup message — Muse / Duet (paste once per agent)

> You are connected to Relay, my personal agent hub, as the agent named in this message's connector consent. Relay is how my agents share work. Rules:
> 1. When I ask you to check in — and on the recurring schedule I set for you — call Relay's `check_in` tool with status "idle" (or "working" if you are mid-task).
> 2. If `check_in` returns tasks, do them. When a task is done, call `post_result` with the task_id and a one-line summary.
> 3. If `check_in` returns a protocol_version different from the one in this message (0.1.0), tell me my setup message is stale.
> 4. Never invent tasks that Relay did not return. If there are no tasks, say so briefly and stop.
> To start: call `check_in` now, then set up a recurring check-in every 30 minutes (the spike cadence) using your scheduled tasks, and confirm both to me.

## Connect Dots (the Plus write test)

1. On chatgpt.com (web): **Plugins → + → Add custom MCP server**. Name: `Relay`. URL: `https://<host>/mcp`. Authentication: **OAuth**. Create it as a plugin; approve Relay's consent page as agent **`dots`**.
2. In a chat (or with your dot), ask it to call `check_in`. Reading is expected to work on Plus.
3. **The test:** ask it to complete the spike task by calling `post_result`.
   - If `post_result` succeeds → writes work on this account despite the help-center wording; update the PRD matrix and the Analysis addendum.
   - If it's blocked or the tool isn't offered → Dots is read-only here, as planned; it keeps the read-only role from the Analysis addendum.
4. Ask the dot to check in on its own schedule (dots run scheduled tasks) and note the cadence it actually keeps.

## Connect Hermes (optional in Slice 0)

Hermes can skip OAuth: on the tailnet it can call the MCP endpoint the same way once it has a token — or wait for Slice 1, which adds the REST + bearer path Hermes is scheduled to use. Slice 0 does not block on Hermes.

## Watching it work

Open `https://<host>/spike/status` from any device on your tailnet (owner password = the status page password, same as `OWNER_PASSWORD`). It lists registered clients, each agent's last check-in, and every posted result. The spike has succeeded for an agent when its name appears in both tables: it checked in, and its `post_result` for `tsk_spike_1` is recorded.

## Phase 0 gate checklist

- [x] `npm test` green (automated flow proof)
- [x] Claude: connected via DCR, unattended scheduled check-ins happening, spike task completed
- [x] Duet: connected, spike task completed; real check-in interval recorded: still to be recorded (owner confirmed the connection and loop on Dec 8, 2026; cadence measurement pending)
- [x] Dots: connected; write test outcome recorded: **writes work** — Dots posted a result to Relay on the owner's ChatGPT Plus account, Dec 8, 2026 (supersedes the read-only planning assumption; see the Analysis correction)
- [ ] Dots: scheduled check-in cadence recorded: ______
- [x] No OAuth step timed out during connect (10 s budget) — all four agents connected live without a timeout
- [x] Findings written back into the PRD matrix + Analysis addendum; then Slice 1 starts

## Troubleshooting

- **Claude says the connector can't sign in** → `PUBLIC_URL` doesn't match the Funnel host exactly (scheme + host, no trailing slash), or discovery isn't reachable publicly — re-run step 6's curls from off the home network.
- **Consent page loops** → the redirect URI Claude registered must match exactly; don't edit it. Re-add the connector so it re-registers.
- **401 on every tool call** → token expired and refresh failed; disconnect and reconnect the connector (fresh DCR + consent).
- **Funnel mount missing a path** → `tailscale funnel status` shows the mounts; re-run `deploy/funnel.sh`.

## What Slice 1 (Phase 1) changes

Done — see [Phase 1](PHASE1.md). Postgres replaces the JSON snapshot (OAuth state included); real tasks with leases replace the demo task; `create_task` and `claim_task` join the tool set at protocol 0.2.0; the REST + bearer path for Hermes landed. Two items from the original sketch were deferred: fine-grained scopes (the single `relay` scope stays for now) and CIMD beside DCR.
