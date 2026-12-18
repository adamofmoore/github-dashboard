#!/bin/bash
# Starts the dashboard and opens it. Set HOST=0.0.0.0 to let others on your network sign in
# (put it behind HTTPS/Tailscale when sharing outside localhost).
# Pass --restart to force a restart; otherwise restarts automatically if server files changed.
cd "$(dirname "$0")"
PORT=${PORT:-4747}
PID_FILE="cache/server.pid"
mkdir -p cache
[ -f .env ] && set -a && . ./.env && set +a

needs_restart=0
[ "${1:-}" = "--restart" ] && needs_restart=1
if [ "$needs_restart" -eq 0 ] && [ -f "$PID_FILE" ]; then
  if find . -maxdepth 1 -name '*.mjs' -newer "$PID_FILE" 2>/dev/null | grep -q . || [ public/dates.js -nt "$PID_FILE" ]; then
    needs_restart=1
  fi
fi

if [ "$needs_restart" -eq 1 ] && [ -f "$PID_FILE" ]; then
  old_pid=$(cat "$PID_FILE" 2>/dev/null)
  if [ -n "$old_pid" ] && ps -p "$old_pid" -o args= 2>/dev/null | grep -q 'server\.mjs'; then
    kill "$old_pid" 2>/dev/null
    for _ in $(seq 1 20); do kill -0 "$old_pid" 2>/dev/null || break; sleep 0.1; done
  fi
fi

if ! curl -s -o /dev/null "http://localhost:$PORT/"; then  # any HTTP answer means it is running
  nohup node server.mjs > server.log 2>&1 &
  echo $! > "$PID_FILE"
  for _ in $(seq 1 30); do curl -s -o /dev/null "http://localhost:$PORT/" && break; sleep 0.3; done
fi
open "http://localhost:$PORT"
