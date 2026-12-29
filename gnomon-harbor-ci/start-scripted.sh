#!/bin/sh
set -eu
python3 /opt/fixture-server.py >/tmp/fixture-server.log 2>&1 &
for i in $(seq 1 50); do
  if curl -fsS --noproxy '*' http://127.0.0.1:8123/health >/dev/null; then exec "$@"; fi
  sleep 0.1
done
exit 70
