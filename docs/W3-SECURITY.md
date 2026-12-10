# W-3 — Security hardening

Dec 9, 2026 · built on branch `w-3-security-hardening`, protocol **unchanged at 0.6.0**.

W-3 is the security tranche from the [Wishlist](WISHLIST.md): take the
owner pages off the public port (W-3.1), rotate to strong separate
secrets (W-3.2, owner action), stop password guessing (W-3.3), and add a
Funnel on/off switch (W-3.4). No database migration — no schema change
was needed. No agent-facing behaviour changes: MCP, OAuth and the Hermes
REST API are untouched, and agents need no setup-message update.

## What shipped

- **W-3.1 — owner pages off the public port.** `/owner` and `/spike`
  no longer exist on the public listener at all (they answer 404
  there). They live on a second listener, the **owner port**
  (`OWNER_PORT`, default **8443**), served by the same app process from
  the same store/hub/push objects. `deploy/funnel.sh` Serve-mounts them
  tailnet-only from `:8443` while the Funnel mounts still point at
  `:3000`; `docker-compose.yml` publishes `127.0.0.1:8443:8443`
  (localhost only, like `:3000`). Two more layers in the app itself:
  the owner port refuses any request carrying the
  `Tailscale-Funnel-Request` header (Funnel marks its requests with it),
  so a mistaken Funnel mount can never serve these pages; and when
  `OWNER_TAILSCALE_LOGIN` is set, the request must carry a
  `Tailscale-User-Login` header equal to it — Serve adds that header,
  so the page is only served to a request that arrived over the tailnet
  as the owner, even with the right password. Without the env var the
  old password/session auth applies (dev machines, tests).
- **W-3.2 — strong, separate secrets.** Owner action, not code — see
  [Owner steps](#owner-steps-w-32) below. Nothing in this build
  generates, sets or rotates a secret.
- **W-3.3 — stop password guessing.** `@fastify/rate-limit` on all
  three password surfaces: `POST /authorize/consent`, `/owner` and
  `/spike` — **5 tries per 15 minutes per IP** by default
  (`RATE_LIMIT_MAX_ATTEMPTS`, `RATE_LIMIT_WINDOW_MINUTES`). The key is
  the client IP from the first `X-Forwarded-For` entry, because
  Tailscale Serve/Funnel terminate TLS and proxy to localhost, so the
  socket peer is always 127.0.0.1. Requests carrying a valid owner
  session cookie are allow-listed — they are not password attempts, and
  the owner pages auto-reload every 10 seconds. A **global lockout**
  trips after **20 failed owner logins in an hour**
  (`RATE_LIMIT_LOCKOUT_THRESHOLD`): further failed attempts answer 429
  until the owner clears it from the owner page (`POST /owner/unlock`,
  behind owner auth). A correct password still signs in while locked,
  so the owner can always reach the Unlock button. Every failed try is
  written to the audit timeline (`auth.failed_login`,
  `auth.lockout_activated`, `auth.lockout_cleared`, visible on
  `/spike/status`), and the owner page shows a lockout banner with the
  failure count while one is active. Password compares are constant-time
  everywhere now (`src/auth-guard.ts`: both sides SHA-256 hashed, then
  `timingSafeEqual`) — the `===` compares in `src/owner.ts` and
  `src/server.ts` are gone, and the OAuth consent/client-secret compares
  use the same helper. Side effect worth knowing: the owner session
  cookie's path widened from `/owner` to `/`, so one session now
  authenticates both owner pages on the owner port (the status page's
  auto-reload would otherwise burn the attempt budget).
- **W-3.4 — Funnel on/off switch.** `deploy/funnel.sh` takes a command:
  `on` (default, the old behaviour — Funnel mounts plus tailnet-only
  Serve mounts), `off` (removes each Funnel path mapping individually,
  leaves the Serve mounts in place, and re-asserts them; the owner
  pages stay reachable on the tailnet), and `status` (prints
  `tailscale funnel status` and `tailscale serve status` side by side).
  `off` snapshots the serve config to
  `deploy/serve-config-backup.json` first. Do **not** use
  `tailscale funnel --https=443 off` — it wipes the entire serve config,
  not just the funnel flag.

## Owner steps (W-3.2)

Do these on the Mac, in `~/relay-agent-hub` (or wherever the repo lives
there). Generate each value with `openssl rand -base64 32` (44
characters) — never reuse one value for two secrets.

1. **`OWNER_PASSWORD`** — new 32+ character random value. Put it in
   `.env`, restart (`docker compose up -d`). The owner page and the
   OAuth consent screen use the new password immediately; no agent
   setup changes (agents never use it). Note: changing it signs the
   owner out of the PWA once — re-enter the password on the owner page.
2. **`OWNER_SESSION_SECRET`** — a separate fresh random value, also in
   `.env`, restart. Once set, changing `OWNER_PASSWORD` no longer
   invalidates sessions. Setting it for the first time signs the owner
   out once.
3. **`POSTGRES_PASSWORD`** — new random value. The value in `.env`
   only applies when the Postgres volume is first created, so for the
   existing database change it inside Postgres first, then update
   `.env` and restart:
   `docker compose exec postgres psql -U relay -d relay -c "ALTER USER relay PASSWORD '<new-value>';"`
   (then set the same value in `.env` and `docker compose up -d`).
   Do not delete the volume — that deletes the task/KB data.
4. **`HERMES_TOKEN`** — new random value in `.env`, restart Relay —
   and put the **same** value in Hermes' own config, then restart
   Hermes. Until both sides match, the Hermes REST API answers 401.
5. **`OWNER_TAILSCALE_LOGIN`** — your Tailscale login. Set it in
   `.env` and restart to switch on the W-3.1 login check. Find your
   exact value first with `tailscale status --json` (it is the login
   shown for your own node) — a wrong value locks you out of the owner
   pages (fix by removing the line from `.env` and restarting).

## Deploy

```sh
git pull
docker compose up -d --build     # new owner-port listener + 8443 mapping
sh deploy/funnel.sh on           # Funnel mounts (:3000) + Serve mounts (:8443)
sh deploy/funnel.sh status       # verify: /owner and /spike appear ONLY under Serve
```

Verify on the Mac (this cannot be checked from the build machine —
`tailscale funnel status` lives on the Mac): after `status`,
`/owner` and `/spike` must appear only in the Serve list, never in the
Funnel list. Public check from outside the tailnet: the owner page URL
must refuse (the app also 403s Funnel-marked requests). While you are
there, confirm the owner page still opens from the phone PWA and that
push still works after the restart.

Roll back: `git checkout main`, `docker compose up -d --build`,
`sh deploy/funnel.sh on`. The owner pages return to `:3000` on the old
build; no data migration is involved, so the rollback is clean.

## Tests

65 tests pass (`npm test`), including a new suite
`test/w3-security.test.ts` (7 tests): 404s for owner pages on the
public port, both pages on the owner port behind auth, Funnel-header
refusal, Tailscale-login enforcement, 5-per-15-minutes on consent and
on the owner pages with a valid session allow-listed, and the 20-failure
global lockout with audit entries and owner-only clear. The older
suites were updated to the owner port and run with loosened W-3 limits
(the real limits are exercised in the W-3 suite). `npm run build`
passes. No migration: nothing to prove against an old-shaped database.
