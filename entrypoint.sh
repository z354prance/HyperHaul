#!/bin/sh
# Run as PUID:PGID (Unraid uses 99:100) and make sure the data folder is writable.
set -e
PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
DATA_DIR="${DATA_DIR:-/data}"
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  chown -R "$PUID:$PGID" "$DATA_DIR" 2>/dev/null || echo "warning: could not change owner of $DATA_DIR"
  exec su-exec "$PUID:$PGID" node /app/server.js
fi
exec node /app/server.js
