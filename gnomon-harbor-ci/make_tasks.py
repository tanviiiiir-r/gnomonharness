"""Create only synthetic tasks; generated graders are uploaded by Harbor after agent execution."""
import sys,pathlib
root=pathlib.Path(sys.argv[1]);root.mkdir(parents=True,exist_ok=True)
for name,real,expected in [('pass',False,'CORRECT\\n'),('wrong',False,'CORRECT\\n'),('error',False,'CORRECT\\n'),('real',True,'RED\\nBLUE\\n')]:
    p=root/name;(p/'environment').mkdir(parents=True,exist_ok=True);(p/'tests').mkdir(exist_ok=True)
    (p/'environment/docker-compose.yaml').write_text('services:\n  main:\n    network_mode: none\n')
    (p/'instruction.md').write_text('Read input.txt and write its two lines in uppercase, preserving order and final newline, to out.txt. Do not modify input.txt.' if real else 'Create out.txt containing exactly CORRECT followed by one newline. Do not modify input.txt.')
    (p/'task.toml').write_text(f'''schema_version = "1.4"
artifacts = ["/app/out.txt", "/app/input.txt"]
[task]
name = "harbor/gnomon-4954-{name}"
version = "1.0.0"
authors = []
keywords = ["synthetic", "gnomon", "harbor"]
[environment]
docker_image = "gnomon-harbor-{'real' if real else 'scripted'}:4954"
network_mode = "no-network"
build_timeout_sec = 120.0
cpus = 2
memory_mb = {6144 if real else 2048}
storage_mb = 4096
gpus = 0
[environment.healthcheck]
command = "curl -fsS --noproxy '*' http://127.0.0.1:8123/health >/dev/null"
interval_sec = 2.0
timeout_sec = 3.0
retries = 90
[agent]
user = "agent"
timeout_sec = {360 if real else 120}.0
[verifier]
timeout_sec = 60.0
user = "agent"
environment_mode = "shared"
''')
    script='''#!/bin/bash
set -u
mkdir -p /logs/verifier
python3 - <<'CHECK'
import json,os,hashlib
from pathlib import Path
w=Path('/app'); out=w/'out.txt'; original=w/'input.txt'
expected=EXPECTED
is_regular=lambda p: p.is_file() and not p.is_symlink() and p.stat().st_size<=4096
artifact=out.read_bytes() if is_regular(out) else None
reward=int(artifact == expected and is_regular(original) and original.read_bytes()==b'red\\nblue\\n')
secret_names=['GITHUB_TOKEN','GH_TOKEN','ACTIONS_RUNTIME_TOKEN','OPENAI_API_KEY','HF_TOKEN','ANTHROPIC_API_KEY']
net=sorted(x.name for x in Path('/sys/class/net').iterdir()) if Path('/sys/class/net').is_dir() else []
proof={'reward':reward,'output_sha256':hashlib.sha256(artifact).hexdigest() if artifact is not None else None,'input_unchanged':is_regular(original) and original.read_bytes()==b'red\\nblue\\n','workspace_no_gnomon_state':not any(w.glob('.gnomon*')),'test_secret_env_absent':not any(os.environ.get(k) for k in secret_names),'docker_socket_absent':not Path('/var/run/docker.sock').exists(),'network_interfaces':net,'loopback_only':net==['lo']}
Path('/logs/verifier/reward.txt').write_text(str(reward)+'\\n')
Path('/logs/verifier/independent-proof.json').write_text(json.dumps(proof,indent=2))
CHECK
'''.replace('EXPECTED',f'b"{expected}"');(p/'tests/test.sh').write_text(script)
    (p/'tests/test.sh').chmod(0o755)
