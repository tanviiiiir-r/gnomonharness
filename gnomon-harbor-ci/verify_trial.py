"""Summarize one genuine run; read full local artifacts but publish metadata only."""
import sys,json,hashlib,subprocess,re
from pathlib import Path
from harbor.utils.trajectory_validator import TrajectoryValidator
from harbor.models.trial.result import TrialResult
mode,root,cli,script=sys.argv[1:]; root=Path(root); cli=int(cli);script=Path(script)
out={'mode':mode,'actual_harbor_cli_exit':cli,'evidence_level':'real Docker trial attempted','verified_grade':None,'checks':{},'issues':[]}
def read(p):return json.loads(p.read_text()) if p.is_file() else None
def check(name,val):out['checks'][name]=bool(val);return bool(val)
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
try:
    rf=root/'result.json';r=read(rf)
    if r is None:raise RuntimeError('trial-result-absent')
    res=TrialResult.model_validate(r);out['trial_id']=str(res.id);out['trial_name']=res.trial_name;out['task_checksum']=res.task_checksum;out['agent_version']=res.agent_info.version;out['model_name']=res.agent_info.model_info.name if res.agent_info.model_info else None;out['result_file_sha256']=sha(rf)
    exc=res.exception_info; out['exception_type']=exc.exception_type if exc else None
    rewards=res.verifier_result.rewards if res.verifier_result else None; out['reported_grade']=rewards.get('reward') if rewards else None; out['reward_valid']=res.reward_valid
    proof=read(root/'verifier/independent-proof.json');out['independent_proof']=proof;out['verifier_environment_mode']=str(res.verifier_environment_mode) if res.verifier_environment_mode else None
    check('gnomon_pin',res.agent_info.version.startswith('0.6.23') or res.agent_info.version.startswith('gnomon/0.6.23'))
    if proof:
        reward_file=root/'verifier/reward.txt';reward=int(reward_file.read_text().strip()) if reward_file.is_file() else None
        artifact=root/'artifacts/app/out.txt';original=root/'artifacts/app/input.txt';regular=lambda p:p.is_file() and not p.is_symlink() and p.resolve().is_relative_to(root.resolve()) and p.stat().st_size<=4096
        output=artifact.read_bytes() if regular(artifact) else None; orig=original.read_bytes() if regular(original) else None
        expected=b'RED\nBLUE\n' if mode=='real' else b'CORRECT\n'; host_reward=int(output==expected and orig==b'red\nblue\n');out['host_artifact_grade']=host_reward
        check('grade_join',proof['reward']==out['reported_grade']==reward==host_reward and res.reward_valid and exc is None and (hashlib.sha256(output).hexdigest() if output is not None else None)==proof['output_sha256'])
        check('container_isolation',proof['test_secret_env_absent'] and proof['docker_socket_absent'] and proof['loopback_only'])
        check('workspace_state',proof['workspace_no_gnomon_state'] and proof['input_unchanged'])
        check('expected_reward',proof['reward']=={'pass':1,'wrong':0,'error':0}.get(mode,proof['reward']))
        if mode in {'pass','wrong'}:check('intentional_fixture_output',output==(b'CORRECT\n' if mode=='pass' else b'WRONG\n'))
        if out['checks']['grade_join']:out['verified_grade']=proof['reward']
    tr=root/'agent/trajectory.json';a=read(tr)
    if a is not None:
        v=TrajectoryValidator(); check('atif_valid',v.validate(a,validate_images=False) and a.get('schema_version')=='ATIF-v1.7');out['trajectory_sha256']=sha(tr);out['atif_session']=a.get('session_id');out['atif_usage']={k:a.get('final_metrics',{}).get(k) for k in ('total_prompt_tokens','total_completion_tokens','total_cached_tokens')}
    else:check('atif_valid',False)
    native=json.loads(subprocess.check_output(['node',str(script),str(root/'agent/gnomon-audit')],text=True));out['native_trails']=native
    check('complete_native_association',len(native)==1 and native[0]['structural_chain_ok'] and native[0]['terminal_closed'] and (a or {}).get('session_id')==native[0]['physical_stem'])
    if native and len(native)==1 and a:
        n=native[0];steps=a['steps'];atools=[x['tool_call_id'] for s in steps for x in s.get('tool_calls') or []];acalls=sum(s.get('llm_call_count') or 0 for s in steps)
        check('step_counts_match',atools==n['tool_ids'] and acalls==n['model_calls']); out['native_integrity_scope']='independent chain/closure only; no external attestation; adapter removes XDG state'
        check('available_usage_match',all(out['atif_usage'][k1]==n['usage'][k2]['sum'] for k1,k2 in [('total_prompt_tokens','prompt_tokens'),('total_completion_tokens','completion_tokens'),('total_cached_tokens','cached_tokens')] if n['usage'][k2]['known']))
        # Unknown cache counts are not treated as zero; check prompt/output completeness separately.
        check('prompt_completion_usage_complete',all(n['usage'][k]['missing']==0 and n['usage'][k]['known']>0 for k in ('prompt_tokens','completion_tokens')))
        ctx=res.agent_result; check('context_usage_matches_atif',ctx is not None and (ctx.n_input_tokens,ctx.n_output_tokens,ctx.n_cache_tokens)==(out['atif_usage']['total_prompt_tokens'],out['atif_usage']['total_completion_tokens'],out['atif_usage']['total_cached_tokens']))
    rm=root/'agent/fixture-request-meta.jsonl';reqs=[json.loads(line) for line in rm.read_text().splitlines()] if rm.is_file() else [];out['fixture_endpoint']={'requests':len(reqs),'sse_requested':sum(x.get('stream_requested',False) and x.get('status')==200 for x in reqs),'statuses':sorted(set(x['status'] for x in reqs))}
    if mode=='error':
        check('apparatus_not_task_failure',out['exception_type'] in {'AgentAuthenticationError','ApiError','NonZeroAgentExitCodeError'} and not out['reward_valid'] and out['verified_grade'] is None)
        check('fixture_401_observed',401 in out['fixture_endpoint']['statuses']); out['gate_ok']=all(out['checks'].get(k,False) for k in ['gnomon_pin','apparatus_not_task_failure','fixture_401_observed'])
    elif mode in {'pass','wrong'}:
        check('actual_sse_observed',out['fixture_endpoint']['sse_requested']>0)
        # Scripted SSE emits known token values per successful model call; compare recorded counts to exact canned usage.
        if native and len(native)==1:
            n=native[0];check('scripted_tool_and_model_observed',n['model_calls']>0 and n['tools']>0)
            check('scripted_usage_exact',all(n['usage'][k]['known']==n['model_calls'] and n['usage'][k]['sum']==c*n['model_calls'] for k,c in [('prompt_tokens',100),('completion_tokens',20),('cached_tokens',40)]))
        keys=['gnomon_pin','grade_join','container_isolation','workspace_state','expected_reward','atif_valid','complete_native_association','step_counts_match','available_usage_match','prompt_completion_usage_complete','context_usage_matches_atif','actual_sse_observed','scripted_usage_exact','intentional_fixture_output','scripted_tool_and_model_observed'];out['gate_ok']=all(out['checks'].get(k,False) for k in keys)
    else:
        check('genuine_tool_call_observed',len(native)==1 and native[0]['model_calls']>0 and native[0]['tools']>0)
        keys=['gnomon_pin','grade_join','container_isolation','workspace_state','atif_valid','complete_native_association','step_counts_match','available_usage_match','prompt_completion_usage_complete','context_usage_matches_atif','genuine_tool_call_observed'];out['gate_ok']=all(out['checks'].get(k,False) for k in keys)
except Exception as e:
    out['gate_ok']=False;out['issues'].append('missing-result' if isinstance(e,RuntimeError) and str(e)=='trial-result-absent' else type(e).__name__)
print(json.dumps(out,indent=2));sys.exit(0 if out.get('gate_ok') else 1)
