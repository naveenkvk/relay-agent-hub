#!/bin/sh
# Relay exposure switch (W-3.1, W-3.4). Run on the box that hosts Relay,
# after `docker compose up -d`.
#
#   sh deploy/funnel.sh on      (default) expose the public paths on Funnel,
#                               owner pages tailnet-only on Serve
#   sh deploy/funnel.sh off     take the public paths off Funnel; the owner
#                               pages stay reachable on the tailnet
#   sh deploy/funnel.sh status  show what is public and what is tailnet-only
#
# Public (Funnel, port 443) — only what cloud agents need:
#   /mcp, the OAuth endpoints, and discovery metadata. Served from the
#   public listener on :3000.
# Private (Serve, tailnet only) — the status page at /spike and the owner
# approvals page at /owner. Served from the owner listener on :8443, a
# different local port (W-3.1), so no Funnel mount can ever serve them.
# Everything else stays unreachable from the internet.
#
# Landmine: `tailscale funnel --https=443 off` wipes the ENTIRE serve
# config, not just the funnel flag. `off` below removes each Funnel path
# mapping individually instead, and snapshots the serve config first so
# it can be replayed if anything goes wrong.
set -e

BACKEND="http://127.0.0.1:${PORT:-3000}"
OWNER_BACKEND="http://127.0.0.1:${OWNER_PORT:-8443}"
FUNNEL_PATHS="/mcp /authorize /token /register /revoke /.well-known"

cmd="${1:-on}"

funnel_on() {
  for p in $FUNNEL_PATHS; do
    tailscale funnel --bg --set-path="$p" "$BACKEND"
  done
  tailscale serve --bg --set-path=/spike "$OWNER_BACKEND"
  tailscale serve --bg --set-path=/owner "$OWNER_BACKEND"
}

funnel_off() {
  # Snapshot first: the per-path removals below should not touch Serve,
  # but if they ever do, this file replays the tailnet-only mounts.
  tailscale serve status --json > deploy/serve-config-backup.json || true
  for p in $FUNNEL_PATHS; do
    tailscale funnel --bg --set-path="$p" "$BACKEND" off || true
  done
  # Re-assert the tailnet-only mounts; they should have survived, and
  # re-running them is a no-op if they did.
  tailscale serve --bg --set-path=/spike "$OWNER_BACKEND"
  tailscale serve --bg --set-path=/owner "$OWNER_BACKEND"
}

show_status() {
  echo "Funnel status (public):"
  tailscale funnel status || true
  echo
  echo "Serve status (tailnet only — /owner and /spike must appear here, never above):"
  tailscale serve status || true
}

case "$cmd" in
  on)
    funnel_on
    echo
    show_status
    echo
    echo "Your public MCP URL is: https://$(tailscale status --json | grep -o '"DNSName": *"[^"]*"' | head -1 | sed 's/.*: *"//; s/"$//; s/\.$//')/mcp"
    echo "Put that host (without /mcp) in PUBLIC_URL in .env, then restart: docker compose up -d"
    ;;
  off)
    funnel_off
    echo
    echo "Funnel is off. Cloud agents can no longer reach this Relay until you run: sh deploy/funnel.sh on"
    echo
    show_status
    ;;
  status)
    show_status
    ;;
  *)
    echo "usage: sh deploy/funnel.sh [on|off|status]" >&2
    exit 1
    ;;
esac
