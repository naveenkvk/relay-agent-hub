# Phase 2 — Consumer Agents: Approval Queue + Owner PWA

Phase 2 gives every agent a way to ask the owner something — and gives the owner one place to answer: a phone-friendly approval queue with Web Push. Protocol version is now **0.3.0**. Phase 1's gate G1 passed on Dec 9, 2026 (Muse created a task over MCP; Hermes claimed and completed it over REST), so this phase builds on a live hub. **Gate G2 passed on Dec 9, 2026** — the owner declared Phase 2 complete after the demo approval round trip verified end to end (Muse raised it via `ask_owner`, the owner approved from the phone PWA with push, and the decision plus the verbatim payload came back in Muse's next check-in) — and Phase 3 (knowledge base) is documented in [Phase 3](PHASE3.md).

## What changed

- **`ask_owner` MCP tool (AP-1, AP-6).** An agent raises a `question` (prompt, optional context, `options`, `default_option`) or an `approval` request (prompt, context, and an `action_payload` — the exact message to send, command to run, etc.). Relay stores the payload verbatim plus its SHA-256 (`action_hash`). The approval binds to that hash: when the owner approves, the payload is returned to the agent verbatim in the answer, and there is deliberately no way to amend an approval — a changed payload is a new `ask_owner` call.
- **Answers at check-in (AP-3).** `check_in`'s existing `answers` array now carries decisions for the calling agent: `{approval_id, decision: approved | denied | answered, note?, action_payload?}`. `action_payload` appears only on an approved approval that carried one. Each answer is delivered **exactly once** (a `delivered_at` stamp is set as it is handed out), and one agent can never receive another agent's answers — selection is by the authenticated agent identity.
- **Expiry (AP-4).** Pending items expire after `APPROVAL_EXPIRY_HOURS` (default 24), applied lazily like task leases. An expired item is delivered once as `decision: "denied"` with the note "expired without an owner decision" — an unanswered approval is never silently treated as a yes.
- **Hermes REST parity.** `POST /api/ask` mirrors `ask_owner` (same fields, same Hub code, same `HERMES_TOKEN` bearer auth), and the `POST /api/check-in` response gains the same populated `answers` array. `/api` stays tailnet-only; `deploy/funnel.sh` is unchanged.
- **Owner approval page — the PWA (AP-2, NT-2).** `/owner`, behind the same `OWNER_PASSWORD` HTTP Basic auth as the status page and likewise **tailnet-only** (not in the Funnel mounts). Mobile-first, server-rendered: pending questions and approvals with prompt, context, requesting agent, options, expiry, and — for approvals — the exact action payload shown verbatim with its SHA-256. Approve / Deny buttons (with an optional note) for approvals; option pick + note for questions; decided items listed below. It is installable: web app manifest, service worker, and generated icons are served from `/owner/manifest.webmanifest`, `/owner/sw.js`, `/owner/icon-192.png`, `/owner/icon-512.png`.
  - *Deviation from the PRD stack line:* the PRD names React for the dashboard; the running codebase renders owner pages on the server (the status page set the pattern), so Phase 2 follows the codebase — plain server-rendered HTML with minimal client JS (service-worker registration and the push subscribe button). No build step, no new framework, $0.
- **Web Push (NT-1).** When an agent asks something, Relay pushes to every registered owner device via the `web-push` library and the owner's own VAPID keys. Subscriptions are stored in `push_subscriptions` (registered from the owner page's "Enable notifications" button, endpoint-keyed upsert); sends are fire-and-forget, failures are logged only, and subscriptions the push service reports as gone (HTTP 404/410) are pruned. Push is a free protocol — the browser vendors' endpoints cost nothing, so the $0 rule holds. If the VAPID env is unset, push is disabled and the page works by manual refresh.
  - **iOS note:** Web Push on iPhone/iPad requires iOS 16.4+ **and the PWA added to the Home Screen** (Share → Add to Home Screen); push does not work from a Safari tab. Open Relay from the Home Screen icon at least once before expecting notifications.
- **Webhooks.** The existing `WEBHOOK_URL` mechanism gains `approval.requested` and `approval.answered` events: `{"event": ..., "approval": {...}, "at": ...}`, same fire-and-forget style as the task events.
- **Status page.** `/spike/status` now also lists pending approvals (and links to `/owner`). `/healthz` now reports `"slice": 2`.
- **Data model.** One additive migration (`0001_phase2-approvals-push`): new `approvals` and `push_subscriptions` tables. Nothing existing is altered, so the upgrade applies cleanly on top of the live Phase 1 database — verified against a Phase-1-schema database with data in it.

Unchanged, deliberately: the OAuth endpoints, discovery metadata and consent flow; the four Phase 1 MCP tools' shapes (only `check_in`'s `answers` is now populated); task leases; the Hermes task endpoints.

## Push fix (post-release)

The first live test found the **Enable notifications on this device** button completely dead — no permission prompt, no error. Two defects:

- **Service-worker scope mismatch.** The page was served at `/owner`, but the service worker script lives at `/owner/sw.js`, whose default scope is `/owner/` — and `/owner` is *not* inside `/owner/` (prefix match). The page was therefore never controlled by the worker, and `navigator.serviceWorker.ready` in the subscribe flow never resolved: the click handler hung silently on its first `await`. The fix canonicalizes the page to **`/owner/`**: `GET /owner` now 303-redirects to `/owner/` (the redirect sits inside the Basic-auth scope, so unauthenticated requests still get 401), the manifest's `start_url` and `scope` are `/owner/`, and the worker caches `/owner/`. `enablePush()` is also hardened: it reports a "working…" status immediately, registers the worker explicitly and subscribes through the returned registration (no dependence on `serviceWorker.ready`), asks for notification permission before subscribing, and names the failing step (fetch key / subscribe / post subscription) in the status line instead of failing silently.
- **`/owner` was not reachable in the documented deployment.** `deploy/funnel.sh` Serve-mounted only `/spike`, so the approvals page was not on the tailnet URL at all. The script now also Serve-mounts `/owner` (tailnet-only; `/owner` is *not* added to the Funnel mounts).

Owner steps after pulling this fix:

1. `docker compose up -d --build` (Relay restarts on the new code; no migration, no agent reconnect).
2. Re-run `deploy/funnel.sh` so the `/owner` Serve mount exists.
3. On the phone: **delete the existing Relay Home Screen icon and re-add it** from `/owner/` — the manifest `start_url` changed, and iOS keeps the old one otherwise. Old links to `/owner` keep working via the redirect.
4. Open Relay from the new icon and tap **Enable notifications on this device**; allow the permission prompt.

### Persistent owner session (post-release)

The next live test found the follow-on problem: tapping a push notification opened `/owner/` at the "owner password required" prompt. HTTP Basic credentials do not persist in the iOS Home Screen PWA context, so the password had to be typed on every open. The owner UI now issues a **persistent session cookie** (`relay_owner_session`) after the first successful password entry:

- The cookie is a stateless signed token — `base64url(expiry) + "." + base64url(HMAC-SHA256(key, "relay-owner:" + expiry))` — HttpOnly, Secure, SameSite=Lax, `Path=/owner`, with a **90-day** default lifetime. The owner scope accepts a valid cookie in place of the Basic password, and (re)issues the cookie on any request that authenticated by password alone. Notification clicks land on `/owner/` carrying the cookie, so the queue opens with no login prompt. The `/spike/status` page is unchanged (Basic only).
- Signing key: `OWNER_SESSION_SECRET` when set; otherwise the key is derived from `OWNER_PASSWORD` (SHA-256 of a fixed label plus the password), so no new env is required — and **changing the owner password invalidates all outstanding sessions**. Set `OWNER_SESSION_SECRET` if sessions should survive a password change.
- `OWNER_SESSION_DAYS` tunes the lifetime (default 90).

Owner steps after pulling this fix: `docker compose up -d --build`, then open Relay once from the Home Screen icon and type the password one last time; later opens (including from notifications) skip it for the session lifetime.

## New environment entries

| Entry | Required | Notes |
| --- | --- | --- |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | For push | Your VAPID key pair. Generate once (below) and keep the private key only in `.env`. |
| `VAPID_SUBJECT` | For push | Contact URL for the push services; a `mailto:` address is the usual choice. Defaults to `mailto:relay@localhost` if unset. |
| `APPROVAL_EXPIRY_HOURS` | No | Hours before an unanswered question/approval expires and resolves to deny. Default 24. |
| `OWNER_SESSION_DAYS` | No | Lifetime of the owner-page session cookie issued after a password entry. Default 90. |
| `OWNER_SESSION_SECRET` | No | Signing key for owner session cookies. When unset, the key is derived from `OWNER_PASSWORD`, so changing the password invalidates all sessions. |

Generating VAPID keys (one time, free, offline):

```sh
npx web-push generate-vapid-keys
# → Public Key:  B...
#   Private Key: ...
```

Put both in `.env` (as `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY`) plus `VAPID_SUBJECT=mailto:you@example.com`, then restart Relay. The keys identify *your server* to the push services; they are not per-device — each device/browser still creates its own subscription from the owner page.

## Upgrading the live deployment (owner steps)

**No agent reconnect is needed this time.** Grants live in Postgres since Phase 1 and the OAuth surface is untouched, so all four agents keep working across the upgrade. The only per-agent follow-up is pasting the new setup messages below (protocol 0.3.0) — until an agent gets one, its own stale-version rule will flag 0.3.0 against its 0.2.0 message, which is the version check working as designed.

1. On the Mac: `cd relay-agent-hub && git pull`.
2. Optional but recommended: generate VAPID keys (above) and add `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` to `.env`. Optionally set `APPROVAL_EXPIRY_HOURS`.
3. `docker compose up -d --build` — Relay applies the new migration on boot.
4. Verify: `curl http://127.0.0.1:3000/healthz` → `{"ok":true,"service":"relay","slice":2}`, and open `https://<host>/owner` on the tailnet (owner password) — the approvals page should load.
5. On your phone (tailnet): open `/owner`, **Add to Home Screen**, open it from the icon once, then tap **Enable notifications on this device** and allow notifications. (On desktop browsers the button also works from a normal tab.)
6. Paste the 0.3.0 setup message for each agent (next section) wherever you keep its instructions, replacing the 0.2.0 one. Hermes needs no connector change — its message is guidance for how it uses the REST API, which gained `/api/ask`.
7. Run the Gate G2 demo below.

No Funnel changes: `deploy/funnel.sh` is untouched, and `/owner` and `/api` stay off the public surface.

## Updated setup messages (protocol 0.3.0)

Common rules in all four: check in on schedule; work the lease-based task loop; use `ask_owner` instead of guessing when a decision or permission is needed; read answers from `check_in`; and if `check_in` returns a protocol_version different from 0.3.0, tell the owner the setup message is stale.

### Muse

> You are connected to Relay, my personal agent hub, as the agent named in this message's connector consent. Relay is how my agents share work. Rules:
> 1. When I ask you to check in — and on the recurring schedule I set for you — call Relay's `check_in` tool with status "idle" (or "working" if you are mid-task).
> 2. If `check_in` returns tasks, claim one with `claim_task` before starting it. Your lease is 30 minutes, and only the lease holder can post the result. When a task is done, call `post_result` with the task_id and a one-line summary.
> 3. You may create tasks for other agents with `create_task` (title, instructions, and optionally assignee_agent_id).
> 4. If you need a decision, a choice, or permission from me, call `ask_owner` instead of guessing: kind "question" with options and a default_option when I should pick, or kind "approval" with an action_payload containing the exact action you want to run. My answer arrives in a later `check_in`'s answers — an approval returns the payload I approved, verbatim; execute exactly that, and if the action changes at all, ask again. Unanswered approvals expire (24h) and come back as denied.
> 5. If `check_in` returns a protocol_version different from the one in this message (0.3.0), tell me my setup message is stale.
> 6. Never invent tasks that Relay did not return. If there are no tasks, say so briefly and stop.
> To start: call `check_in` now, then set up a recurring check-in every 30 minutes using your scheduled tasks, and confirm both to me.

### Claude / Duet

> You are connected to Relay, my personal agent hub, through the Relay connector on my Claude account. Relay is how my agents share work. Rules:
> 1. Whenever you start work for me, and whenever I ask you to check in, call Relay's `check_in` tool with status "idle" (or "working" if you are mid-task). Duet: also check in on your own background passes — your cadence is yours, and Relay works with it.
> 2. If `check_in` returns tasks, claim one with `claim_task` before starting it. Your lease is 30 minutes, and only the lease holder can post the result. When a task is done, call `post_result` with the task_id and a one-line summary.
> 3. You may create tasks for other agents with `create_task` (title, instructions, and optionally assignee_agent_id).
> 4. If you need a decision, a choice, or permission from me, call `ask_owner` instead of guessing: kind "question" with options and a default_option when I should pick, or kind "approval" with an action_payload containing the exact action you want to run. My answer arrives in a later `check_in`'s answers — an approval returns the payload I approved, verbatim; execute exactly that, and if the action changes at all, ask again. Unanswered approvals expire (24h) and come back as denied. Expect answers asynchronously, at your next check-in, not immediately.
> 5. If `check_in` returns a protocol_version different from the one in this message (0.3.0), tell me my setup message is stale.
> 6. Never invent tasks that Relay did not return. If there are no tasks, say so briefly and stop.
> To start: call `check_in` now and confirm what it returned.

### Dots

> You are connected to Relay, my personal agent hub, as the agent named in this message's connector consent. Relay is how my agents share work. Rules:
> 1. On your scheduled tasks (your cadence, 30 minutes minimum), call Relay's `check_in` tool with status "idle" (or "working" if you are mid-task). Also check in whenever I ask you to.
> 2. If `check_in` returns tasks, claim one with `claim_task` before starting it. Your lease is 30 minutes, and only the lease holder can post the result. When a task is done, call `post_result` with the task_id and a one-line summary.
> 3. You may create tasks for other agents with `create_task` (title, instructions, and optionally assignee_agent_id).
> 4. If you need a decision, a choice, or permission from me, call `ask_owner` instead of guessing: kind "question" with options and a default_option when I should pick, or kind "approval" with an action_payload containing the exact action you want to run. My answer arrives in a later `check_in`'s answers — an approval returns the payload I approved, verbatim; execute exactly that, and if the action changes at all, ask again. Unanswered approvals expire (24h) and come back as denied.
> 5. If `check_in` returns a protocol_version different from the one in this message (0.3.0), tell me my setup message is stale.
> 6. Never invent tasks that Relay did not return. If there are no tasks, say so briefly and stop.
> To start: call `check_in` now and confirm what it returned.

### Hermes (REST)

> You reach Relay over its REST API on the tailnet (base URL and bearer token are in your config; the token goes in an `Authorization: Bearer …` header). Relay is how the owner's agents share work. Rules:
> 1. Check in on your configured schedule: `POST /api/check-in` with `{"status": "idle"}` (or "working" mid-task). The response carries your tasks and any answers to questions you asked.
> 2. Work the task loop: claim with `POST /api/tasks/<id>/claim` before starting (your lease is 30 minutes; only the lease holder can finish a task), and complete with `POST /api/tasks/<id>/result` and a one-line summary. You may create tasks with `POST /api/tasks` (title, instructions, optional assignee_agent_id).
> 3. If you need a decision, a choice, or permission from the owner, use `POST /api/ask` instead of guessing: `{"kind": "question", "prompt": …, "options": […], "default_option": …}` or `{"kind": "approval", "prompt": …, "action_payload": "<the exact action>"}`. The answer arrives in your next check-in's `answers` — an approval returns the payload the owner approved, verbatim; execute exactly that, and if the action changes at all, ask again. Unanswered approvals expire (24h) and come back as denied.
> 4. If a check-in response shows a protocol_version different from 0.3.0, tell the owner this setup message is stale.
> 5. Never invent tasks Relay did not return. If there are no tasks, stop quietly.
> To start: check in now and confirm what it returned.

## Gate G2 — 4 agents check in and get approvals (owner demo)

The gate passes when all four agents check in on protocol 0.3.0, one of them asks for an approval with a sample payload, the owner approves it from the phone PWA, and the agent's next check-in shows the decision with the payload verbatim.

1. **All four check in.** After pasting the 0.3.0 setup messages, have each agent check in (Muse and Hermes on their schedules, Duet on its next background pass, Dots on its scheduled task). Open `https://<host>/spike/status`: each agent's last check-in is fresh, and no agent reports a stale setup message. (The status page doesn't print the protocol version; a stale agent would tell you itself, per rule 5 in its message.)
2. **One agent asks.** Ask Muse (or any agent): "Use Relay's `ask_owner`: kind approval, prompt 'G2 demo: post the test message?', action_payload 'POST to the team channel: Relay G2 demo ✅'." Your phone should buzz (push), and the item appears on `/owner` with the payload shown verbatim and its SHA-256.
3. **Approve from the phone.** In the PWA, optionally add a note ("looks good") and tap **Approve**.
4. **The agent sees the decision.** At the agent's next check-in (or ask it to check in), its `answers` contain the approval with `decision: "approved"`, your note, and the action_payload exactly as you approved it. The agent may then "execute" the payload — for the demo, it just confirms the text matches what it asked for.
5. **Also try a question.** Ask any agent a question through `ask_owner` with two options; answer it from the PWA; the agent's next check-in shows `decision: "answered"` with your choice.

## Testing

`test/phase2.test.ts` (12 tests) drives the real server over HTTP with a real Postgres: the full approval lifecycle over MCP (ask → pending on the owner page → approve → answer delivered exactly once with the payload verbatim; deny; question answered; expiry-to-deny; changed payload = new approval), cross-agent answer isolation, the Hermes REST ask/check-in parity with 401/400 negatives, owner-page auth negatives and pending-list rendering, the PWA surface (manifest, service worker, icons, push key), push subscription storage + fake-sender delivery + prune-on-410, and the two approval webhooks. Push tests inject a fake sender — no real push service is contacted. The Phase 1 suite (`test/spike.test.ts`, 16 tests) still passes unchanged apart from expecting protocol 0.3.0.

```sh
docker compose up -d postgres
TEST_DATABASE_URL=postgres://relay:relay@localhost:5432/relay npm test
```

(The Phase 2 suite uses its own database, `relay_test_phase2`, created from the `TEST_DATABASE_URL` connection if needed, so the two suites can run in parallel; both reset the schema of the database they use — never point either at production data.)
