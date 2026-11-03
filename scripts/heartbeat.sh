#!/bin/sh
# Send one signed heartbeat to voidlight.
#   HEARTBEAT_INGEST_SECRET=... scripts/heartbeat.sh https://status.example.com flock
# Needs curl and openssl. See "Heartbeats" in README.md.
set -eu
[ "$#" -eq 2 ] || { echo "usage: $0 <voidlight-url> <source>" >&2; exit 2; }
: "${HEARTBEAT_INGEST_SECRET:?set HEARTBEAT_INGEST_SECRET}"
# The source goes into a JSON string unescaped, so allow only what voidlight
# accepts as a source name (lowercase letters, digits, hyphens; 30 at most).
case "$2" in
'' | *[!a-z0-9-]*) echo "invalid source name" >&2; exit 2 ;;
esac
[ "${#2}" -le 30 ] || { echo "invalid source name" >&2; exit 2; }
body="{\"version\":1,\"source\":\"$2\"}"
ts=$(($(date +%s) * 1000))
sig=$(printf '%s.%s' "$ts" "$body" | openssl dgst -sha256 -hmac "$HEARTBEAT_INGEST_SECRET" -hex | sed 's/^.* //')
curl -fsS --retry 2 -X POST "$1/ingest/heartbeat" \
    -H "x-voidlight-timestamp: $ts" \
    -H "x-voidlight-signature: sha256=$sig" \
    --data "$body"
