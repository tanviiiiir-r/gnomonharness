#!/bin/sh
set -eu
bin=$(cat /opt/llama-server.path)
export LD_LIBRARY_PATH="$(dirname "$bin")"
"$bin" -m /opt/model.gguf --alias local-qwen --host 127.0.0.1 --port 8123 --jinja -c 8192 -n 512 -t 2 -ngl 0 >/tmp/llama-server.log 2>&1 &
for i in $(seq 1 180); do
  if curl -fsS --noproxy '*' http://127.0.0.1:8123/health >/dev/null; then exec "$@"; fi
  sleep 1
done
exit 71
