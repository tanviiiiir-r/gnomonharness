"""Direct harmless real-model tool-capability preflight; independent of Harbor task."""
import json,urllib.request
payload={'model':'local-qwen','messages':[{'role':'user','content':'Call the ping function with value pong. Do not write a text response.'}], 'tools':[{'type':'function','function':{'name':'ping','description':'Echo one value','parameters':{'type':'object','properties':{'value':{'type':'string','enum':['pong']}},'required':['value']}}}], 'tool_choice':'required','stream':False,'max_tokens':128,'temperature':0}
req=urllib.request.Request('http://127.0.0.1:8123/v1/chat/completions',data=json.dumps(payload).encode(),headers={'Content-Type':'application/json'})
try:
    o=json.load(urllib.request.urlopen(req,timeout=120));calls=o['choices'][0]['message'].get('tool_calls') or []
    ok=any(c['function']['name']=='ping' and json.loads(c['function']['arguments']).get('value')=='pong' for c in calls)
    print(json.dumps({'model_tool_probe_ok':ok,'tool_calls':len(calls),'usage_present':isinstance(o.get('usage'),dict)}))
    raise SystemExit(0 if ok else 1)
except Exception as exc:
    print(json.dumps({'model_tool_probe_ok':False,'error_class':type(exc).__name__}));raise SystemExit(1)
