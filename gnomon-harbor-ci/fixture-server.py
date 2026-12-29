"""Synthetic OpenAI Chat Completions endpoint. No outbound traffic or real model."""
import json
from pathlib import Path
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer

USAGE={'prompt_tokens':100,'completion_tokens':20,'total_tokens':120,'prompt_tokens_details':{'cached_tokens':40}}
def response(req,mode):
    messages=req.get('messages',[]);tool_seen=any(m.get('role')=='tool' for m in messages if isinstance(m,dict))
    has_write=any(t.get('function',{}).get('name')=='write' for t in req.get('tools',[]) if isinstance(t,dict))
    if has_write and not tool_seen:
        value='CORRECT\n' if mode=='pass' else 'WRONG\n'
        msg={'role':'assistant','content':None,'tool_calls':[{'id':'call_fixture_write','type':'function','function':{'name':'write','arguments':json.dumps({'path':'out.txt','content':value},separators=(',',':'))}}]}
        return msg,'tool_calls'
    return {'role':'assistant','content':'Done.'},'stop'

def chunks(req,mode):
    msg,finish=response(req,mode);base={'id':'chatcmpl-fixture','object':'chat.completion.chunk','created':1,'model':req.get('model','fixture')}
    yield {**base,'choices':[{'index':0,'delta':{'role':'assistant'},'finish_reason':None}]}
    if 'tool_calls' in msg:
        t={**msg['tool_calls'][0],'index':0};yield {**base,'choices':[{'index':0,'delta':{'tool_calls':[t]},'finish_reason':None}]}
    else:yield {**base,'choices':[{'index':0,'delta':{'content':msg['content']},'finish_reason':None}]}
    yield {**base,'choices':[{'index':0,'delta':{},'finish_reason':finish}]}
    yield {**base,'choices':[],'usage':USAGE}

class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args):pass
    def reply(self,status,data):
        b=json.dumps(data).encode();self.send_response(status);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(b)));self.end_headers();self.wfile.write(b)
    def do_GET(self):
        if self.path=='/health':return self.reply(200,{'status':'ok'})
        if self.path.endswith('/models'):return self.reply(200,{'object':'list','data':[{'id':'fixture','object':'model','owned_by':'synthetic','context_length':8192}]})
        return self.reply(404,{'error':{'message':'fixture unknown route'}})
    def do_POST(self):
        mode=self.path.strip('/').split('/')[0]
        if mode not in {'pass','wrong','error'} or not self.path.endswith('/chat/completions'):return self.reply(404,{'error':{'message':'unknown fixture route'}})
        n=int(self.headers.get('Content-Length','0'));assert 0<n<2_000_000
        req=json.loads(self.rfile.read(n))
        # Allowlisted diagnostic fields only; no request text, keys, or headers.
        try:
            with Path('/logs/agent/fixture-request-meta.jsonl').open('a') as log:
                log.write(json.dumps({'mode':mode,'stream_requested':bool(req.get('stream')),'has_tools':bool(req.get('tools')),'status':401 if mode=='error' else 200})+'\n')
        except OSError:pass
        if mode=='error':return self.reply(401,{'error':{'message':'Unauthorized fixture','type':'invalid_request_error','code':'invalid_api_key'}})
        if not req.get('stream'):
            msg,finish=response(req,mode);return self.reply(200,{'id':'chatcmpl-fixture','object':'chat.completion','created':1,'model':req.get('model','fixture'),'choices':[{'index':0,'message':msg,'finish_reason':finish}],'usage':USAGE})
        raw=b''.join(('data: '+json.dumps(c)+'\n\n').encode() for c in chunks(req,mode))+b'data: [DONE]\n\n'
        self.send_response(200);self.send_header('Content-Type','text/event-stream');self.send_header('Cache-Control','no-cache');self.send_header('Content-Length',str(len(raw)));self.end_headers();self.wfile.write(raw);self.wfile.flush()

if __name__=='__main__':ThreadingHTTPServer(('127.0.0.1',8123),Handler).serve_forever()
