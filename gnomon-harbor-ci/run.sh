#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cd "$here"
mkdir -p evidence
work=$(mktemp -d "${RUNNER_TEMP:-/tmp}/gnomon-harbor-4954.XXXXXX")
mkdir -p "$work/home" "$work/trials" "$work/tasks" "$work/setup"
# Abort if a real Docker daemon/Compose is not installed. No fallback host agent.
docker info --format '{{json .ServerVersion}}' > evidence/docker-version.json
docker compose version > evidence/compose-version.txt
uname -sm > evidence/runner-kernel.txt
{ echo 'Harbor pin: 92f0c3d1798728642dc22c7ee230b112309e98a6';echo 'Gnomon pin: npm 0.6.23';echo '€0 paid inference; standard public GitHub-hosted runner only'; } > evidence/pins.txt
# Use public sources, no persisted checkout credentials or cloud extras.
git -c credential.helper= -c core.hooksPath=/dev/null init -q "$work/harbor"
git -C "$work/harbor" -c credential.helper= -c core.hooksPath=/dev/null fetch --depth 1 https://github.com/eljaplacido/harbor.git 92f0c3d1798728642dc22c7ee230b112309e98a6
git -C "$work/harbor" -c core.hooksPath=/dev/null checkout --detach FETCH_HEAD
[[ $(git -C "$work/harbor" rev-parse HEAD) == 92f0c3d1798728642dc22c7ee230b112309e98a6 ]]
[[ $(sha256sum "$work/harbor/uv.lock" | cut -d' ' -f1) == e73b396e02ac01413d06be41bf619c283644da122c40b45bd1753504e77fe114 ]]
printf 'uv==0.13.15 --hash=sha256:58264a947daa2a6da71cd7d63542c0cb3369e70aec905fa13d936d7c67c93b28\n' > "$work/setup/uv.txt"
python3 -m venv "$work/bootstrap"
"$work/bootstrap/bin/python" -m pip install --only-binary=:all: --require-hashes -r "$work/setup/uv.txt"
UV="$work/bootstrap/bin/uv"
"$UV" venv --python 3.12 "$work/venv"
"$UV" pip sync --python "$work/venv/bin/python" --only-binary=:all: --require-hashes "$here/requirements.locked.txt"
"$UV" build --offline --python "$work/venv/bin/python" --wheel --out-dir "$work/wheel" "$work/harbor"
"$UV" pip install --offline --no-deps --python "$work/venv/bin/python" "$work/wheel/harbor-0.30.0-py3-none-any.whl"
"$work/venv/bin/python" --version > evidence/python-version.txt
"$work/venv/bin/harbor" --version > evidence/harbor-version.txt
sha256sum "$work/wheel/harbor-0.30.0-py3-none-any.whl" | cut -d' ' -f1 > evidence/harbor-wheel-sha256.txt
sha256sum package-lock.json requirements.locked.txt > evidence/dependency-hashes.txt
# Fetch public base images and use their immutable resolved registry digests in Dockerfile.
docker pull --platform linux/amd64 node:22-bookworm
docker pull --platform linux/amd64 ubuntu:24.04
node_digest=$(docker image inspect --format '{{index .RepoDigests 0}}' node:22-bookworm)
base_digest=$(docker image inspect --format '{{index .RepoDigests 0}}' ubuntu:24.04)
[[ "$node_digest" == *@sha256:* && "$base_digest" == *@sha256:* ]]
printf '%s\n%s\n' "$node_digest" "$base_digest" > evidence/base-image-digests.txt
mkdir -p "$work/scripted-context"
cp Dockerfile.scripted package.json package-lock.json fixture-server.py start-scripted.sh "$work/scripted-context/"
docker build --build-arg NODE_IMAGE="$node_digest" --build-arg BASE_IMAGE="$base_digest" -f "$work/scripted-context/Dockerfile.scripted" -t gnomon-harbor-scripted:4954 "$work/scripted-context"
docker image inspect --format '{{.Id}}' gnomon-harbor-scripted:4954 > evidence/scripted-image-id.txt
# First check actual built image without agent, no external connectivity.
docker run --rm --network none --entrypoint /bin/bash gnomon-harbor-scripted:4954 -c 'gnomon --version; node --version; test ! -S /var/run/docker.sock; test "$(ls /sys/class/net)" = lo' > evidence/image-preflight.txt
"$work/venv/bin/python" "$here/make_tasks.py" "$work/tasks"
# Validate the actual generated task config through Harbor's own model before launching.
"$work/venv/bin/python" - "$work/tasks" <<'PY'
import sys,tomllib,pathlib
from harbor.models.task.config import TaskConfig
for p in pathlib.Path(sys.argv[1]).glob('*/task.toml'): TaskConfig.model_validate(tomllib.loads(p.read_text()))
print('All four Harbor task configs parse')
PY
trial(){
  local mode=$1 model=$2 url=$3 rc=0 verify_rc=0
  # Credentials are physically not in process environment; only an explicit keyless localhost model.
  env -i PATH="$work/venv/bin:$PATH" HOME="$work/home" HARBOR_TELEMETRY=off LITELLM_LOCAL_MODEL_COST_MAP=True GNOMON_NO_UPDATE_CHECK=1 \
    "$work/venv/bin/harbor" trials start -p "$work/tasks/$mode" -e docker -a gnomon -m "openai/$model" --base-url "$url" \
    --api-format openai_chat_completions --agent-kwarg version=0.6.23 --agent-kwarg context_window=8192 \
    --agent-kwarg max_tokens=512 --agent-kwarg max_steps=8 --agent-kwarg max_steps_total=16 \
    --agent-env GNOMON_NO_UPDATE_CHECK=1 --trial-name "$mode" --trials-dir "$work/trials" \
    >"$work/${mode}.raw.log" 2>&1 || rc=$?
  # Never upload raw logs. Preserve only outcome, result provenance and numerical/hash metadata.
  "$work/venv/bin/python" "$here/verify_trial.py" "$mode" "$work/trials/$mode" "$rc" "$here/verify_native.mjs" > "evidence/$mode.json" || verify_rc=$?
  python3 -c 'import json,sys;r=json.load(open(sys.argv[1]));print(r["mode"],"checks_ok",r.get("gate_ok"),"grade",r.get("verified_grade"),"engine_error",r.get("exception_type"),"cli_exit",r["actual_harbor_cli_exit"])' "evidence/$mode.json"
  return "$verify_rc"
}
pass_rc=0;wrong_rc=0;error_rc=0
trial pass fixture http://127.0.0.1:8123/pass/v1 || pass_rc=$?
trial wrong fixture http://127.0.0.1:8123/wrong/v1 || wrong_rc=$?
trial error fixture http://127.0.0.1:8123/error/v1 || error_rc=$?
if (( pass_rc || wrong_rc || error_rc )); then
  printf '{"status":"blocked","reason":"scripted-control-gate-failed","exit_codes":[%s,%s,%s]}\n' "$pass_rc" "$wrong_rc" "$error_rc" > evidence/real-status.json
  exit 1
fi
# Direct public binary and official GGUF metadata pins discovered before running.
# No model download until scripted true-Docker gate succeeds. No cloud API/model fallback.
mkdir -p "$work/real-context"
cp Dockerfile.real start-real.sh tool-probe.py "$work/real-context/"
LLAMA_URL=https://github.com/ggml-org/llama.cpp/releases/download/b13805/llama-b13805-bin-ubuntu-x64.tar.gz
MODEL_URL=https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/91cad51170dc346986eccefdc2dd33a9da36ead9/qwen2.5-1.5b-instruct-q4_k_m.gguf
printf '%s\n%s\n' "$LLAMA_URL" "$MODEL_URL" > evidence/local-model-pins.txt
curl --fail --location --retry 2 --max-time 180 "$LLAMA_URL" -o "$work/real-context/llama.tar.gz"
curl --fail --location --retry 2 --max-time 240 "$MODEL_URL" -o "$work/real-context/model.gguf"
(cd "$work/real-context" && printf '%s\n' '6c2631f792b1e86b9da1f8b9863b8013029a0a435f6091ce5f2c0c598261fad4  llama.tar.gz' '6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e  model.gguf' | sha256sum -c -)
(cd "$work/real-context" && sha256sum llama.tar.gz model.gguf) > evidence/local-model-sha256.txt
docker build --network none --build-arg SCRIPTED_IMAGE=gnomon-harbor-scripted:4954 -f "$work/real-context/Dockerfile.real" -t gnomon-harbor-real:4954 "$work/real-context"
docker image inspect --format '{{.Id}}' gnomon-harbor-real:4954 > evidence/real-image-id.txt
# Run real model tool capability in a fresh container; no host ports or mounts.
probe_rc=0
timeout 330 docker run --rm --network none --cpus=2 --memory=6g gnomon-harbor-real:4954 python3 /opt/tool-probe.py >"$work/tool-probe.raw" 2>&1 || probe_rc=$?
# Extract safe JSON from known probe only, not server logs.
python3 - "$work/tool-probe.raw" "$probe_rc" <<'PY' > evidence/tool-probe.json
import json,sys
r={'process_exit':int(sys.argv[2]),'model_tool_probe_ok':False}
for line in open(sys.argv[1]):
 try:
  x=json.loads(line);r.update({k:v for k,v in x.items() if k in ['model_tool_probe_ok','tool_calls','usage_present','error_class']})
 except (ValueError,TypeError,AttributeError):pass
print(json.dumps(r,indent=2))
PY
if (( probe_rc )); then printf '{"status":"blocked","reason":"local-model-tool-capability-probe-failed"}\n' > evidence/real-status.json;exit 1;fi
real_rc=0
trial real local-qwen http://127.0.0.1:8123/v1 || real_rc=$?
if ((real_rc));then printf '{"status":"attempted","gate_ok":false}\n' > evidence/real-status.json;exit 1;fi
printf '{"status":"executed","gate_ok":true,"paid_inference_eur":0}\n' > evidence/real-status.json
