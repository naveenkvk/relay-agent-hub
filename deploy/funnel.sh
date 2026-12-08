#!/bin/sh
# Expose Relay's public paths through Tailscale Funnel, and the spike status
# page to the tailnet only (Serve). Run once on the box that hosts Relay,
# after `docker compose up -d`. Re-running replaces the mounts.
#
# Public (Funnel) — only what cloud agents need:
#   /mcp, the OAuth endpoints, and discovery metadata.
# Private (Serve, tailnet only) — the owner status page at /spike.
# Everything else stays unreachable from the internet.
set -e

BACKEND="http://127.0.0.1:3000"

tailscale funnel --bg --set-path=/mcp "$BACKEND"
tailscale funnel --bg --set-path=/authorize "$BACKEND"
tailscale funnel --bg --set-path=/token "$BACKEND"
tailscale funnel --bg --set-path=/register "$BACKEND"
tailscale funnel --bg --set-path=/revoke "$BACKEND"
tailscale funnel --bg --set-path=/.well-known "$BACKEND"

tailscale serve --bg --set-path=/spike "$BACKEND"

echo
echo "Funnel status:"
tailscale funnel status
echo
echo "Your public MCP URL is: https://$(tailscale status --json | grep -o '"DNSName": *"[^"]*"' | head -1 | sed 's/.*: *"//; s/"$//; s/\.$//')/mcp"
echo "Put that host (without /mcp) in PUBLIC_URL in .env, then restart: docker compose up -d"
