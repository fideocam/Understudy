#!/usr/bin/env bash
# Starts the understudy proxy in the background if it isn't already running.
# Host/port come from ~/.config/understudy/config.json or UNDERSTUDY_HOST / UNDERSTUDY_PORT.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
URL="$(node "$ROOT/proxy/server.js" --print-url 2>/dev/null || echo http://127.0.0.1:8787)"
LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/understudy"
mkdir -p "$LOG_DIR"

if ! curl -fs "$URL/health" >/dev/null 2>&1; then
  nohup node "$ROOT/proxy/server.js" >>"$LOG_DIR/proxy.log" 2>&1 &
  for _ in $(seq 1 30); do
    curl -fs "$URL/health" >/dev/null 2>&1 && break
    sleep 0.1
  done
fi

if [ "$1" = "--hook" ]; then
  if ! curl -fs "$URL/health" >/dev/null 2>&1; then
    echo "{\"systemMessage\": \"understudy: proxy failed to start at $URL, see $LOG_DIR/proxy.log\"}"
  elif [ "${ANTHROPIC_BASE_URL%/}" != "$URL" ]; then
    echo "{\"systemMessage\": \"understudy: proxy is running at $URL, but this session is not using it. Set ANTHROPIC_BASE_URL=$URL (or launch with understudy).\"}"
  fi
elif [ "$1" = "--print-url" ]; then
  echo "$URL"
fi
exit 0
