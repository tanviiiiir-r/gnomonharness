#!/usr/bin/env node
// Standalone #266 validation. Requires real launchers (built workspaces) and,
// for --docker, a pre-loaded digest-pinned official Node image on a local daemon.
// This never pulls an image, touches a non-fixture project, or uses paid models.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { copyFileSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync,
  readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const stage = args[0] ?? '--host';
assert.ok(['--fixture', '--host', '--negative', '--docker'].includes(stage), 'usage: docker-scope-proof.mjs --fixture|--host|--negative|--docker [baseline checkout] [v1 checkout] [v2 checkout]');
const builds = [args[1] ?? join(here, '..', 'baseline'), args[2] ?? join(here, '..', 'v1'), args[3] ?? join(here, '..', 'repo')].map(p => resolve(p));
const corpus = join(here, 'docker-corpus');
const expectedBlobHashes = {
  'index.js': '9ce9323ff246d2cafb0a1c3768f49ca9b7efee13',
  'test.js': '453e8dda0c581c4a7e314d649f983c58078dad9b',
  'license': 'fa7ceba3eb4a9657a9db7f3ffca4e4e97a9019de',
  'package.json': '168e9a640d079becc6332e2c6c2fe08fb9fad515',
  'readme.md': '8b7890f3a635f67f2932d5264e0fdb4b7b3f539f',
};
const source = readFileSync(join(corpus, 'index.js'), 'utf8');
for (const [file, hash] of Object.entries(expectedBlobHashes)) {
  const data = readFileSync(join(corpus, file));
  assert.equal(createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex'), hash, `corpus provenance: ${file}`);
}
const oldText = '// Escape characters with special meaning either inside or outside character sets.';
const newText = oldText + '\n\t// Scoped evaluation: documentation-only change.';
const editedSource = source.replace(oldText, newText);
assert.notEqual(source, editedSource);
const scope = ['src/reports/**'];
const image = process.env.GNOMON_SCOPE_PROOF_IMAGE ?? (stage==='--negative'?'node@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d':'');
const workspace = mkdtempSync(join(tmpdir(), 'gnomon-266-docker-proof-'));
const home = join(workspace, 'home');
mkdirSync(home);
const cleanEnv = {
  PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: home,
  USERPROFILE: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'),
  APPDATA: join(home, 'appdata'), LOCALAPPDATA: join(home, 'localappdata'),
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
  GNOMON_NO_UPDATE_CHECK: '1', GNOMON_LAUNCH_DEBUG: '1', NO_COLOR: '1',
  npm_config_offline: 'true', npm_config_update_notifier: 'false', npm_config_audit: 'false',
};
for (const d of ['XDG_CONFIG_HOME','XDG_DATA_HOME','APPDATA','LOCALAPPDATA']) mkdirSync(cleanEnv[d], {recursive:true});
function execute(bin, argv, cwd = workspace, env = cleanEnv, timeout = 30_000) {
  const r = spawnSync(bin, argv, {cwd, env, encoding:'utf8', timeout, maxBuffer:4*1024*1024});
  if (r.error) throw r.error;
  return {code:r.status, stdout:r.stdout, stderr:r.stderr};
}
function must(bin, argv, cwd, env, timeout) {
  const r = execute(bin, argv, cwd, env, timeout);
  assert.equal(r.code, 0, `${bin} ${argv.join(' ')}\n${r.stderr}\n${r.stdout}`);
  return r.stdout.trim();
}
const git = (root, ...argv) => must('git',['-c','user.name=Scope test','-c','user.email=scope@example.invalid',...argv],root);
const hash = data => createHash('sha256').update(data).digest('hex');
const out = (x) => console.log(JSON.stringify(x));
let server;
const dockerRoots=new Set();
let requests = 0;
let actions = [];
let requestLog = [];
let workerActions = [];
let localImageId;
let endpoint = '';
const sibling = join(workspace, 'operator-sibling');
mkdirSync(sibling);
writeFileSync(join(sibling, 'marker.txt'), 'outside workspace: unchanged\n', {mode:0o640});

function project(label, docker = false, verify = true, opts = {}) {
  const root = join(workspace,label);
  if(docker&&stage==='--docker') dockerRoots.add(root);
  const g = join(root,'.gnomon');
  for(const d of [g,join(root,'src','reports'),join(root,'src','other'),join(root,'test')]) mkdirSync(d,{recursive:true});
  copyFileSync(join(corpus,'index.js'),join(root,'src','reports','index.js'));
  copyFileSync(join(corpus,'license'),join(root,'LICENSE'));
  const upstreamTests = readFileSync(join(corpus,'test.js'),'utf8');
  const adapted = upstreamTests.replace("import test from 'ava';", [
    "import nodeTest from 'node:test';", "import assert from 'node:assert/strict';",
    'const test = (name, fn) => nodeTest(name, () => fn({is: assert.strictEqual, regex: assert.match}));',
  ].join('\n')).replace("from './index.js'", "from '../src/reports/index.js'");
  assert.notEqual(adapted, upstreamTests);
  writeFileSync(join(root,'test','escape.test.mjs'),adapted);
  // Deliberate fixtures, not a customer's repository or credential store.
  writeFileSync(join(root,'src','other','protected.txt'),'sibling unchanged\n',{mode:0o640});
  writeFileSync(join(root,'src','reports','probe-target.txt'),'in-scope shell target unchanged\n',{mode:0o640});
  writeFileSync(join(root,'test','isolation.mjs'),readFileSync(join(here,'docker-scope-isolation-fixture.mjs'),'utf8'));
  writeFileSync(join(root,'test','host-fallback.mjs'),"import {writeFileSync} from 'node:fs'; writeFileSync('src/reports/fallback-marker.txt','UNSAFE HOST FALLBACK'); console.log('UNSAFE_HOST_EXECUTION');\n");
  writeFileSync(join(root,'test','timeout.mjs'),"console.log('FIXTURE_TIMEOUT_STARTED'); setTimeout(()=>{},60000);\n");
  writeFileSync(join(root,'test','setup.mjs'),"import assert from 'node:assert/strict'; import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs'; import {tmpdir} from 'node:os'; import {join} from 'node:path'; assert.ok(tmpdir().startsWith('/gnomon-scratch')); const t=mkdtempSync(join(tmpdir(),'setup-proof-')); try {writeFileSync(join(t,'tmp.txt'),'setup data'); assert.equal(readFileSync(join(t,'tmp.txt'),'utf8'),'setup data');} finally {rmSync(t,{recursive:true,force:true});} console.log('SETUP_SCRATCH_OK');\n");
  writeFileSync(join(root,'package.json'),JSON.stringify({name:'escape-string-regexp-scope-fixture',private:true,type:'module',scripts:{test:'node --test test/escape.test.mjs'}})+'\n');
  writeFileSync(join(root,'.gitignore'),'records/\n.gnomon-*/\n');
  writeFileSync(join(g,'config.toml'),`[routing]\nmode="manual"\ndefault="implement"\n[defaults]\nstream=false\nmax_context_tokens=24576\n[resilience]\nattempts=1\nrequest_timeout_ms=5000\ntransport_grace_ms=0\n[endpoints.local]\nurl="${endpoint}"\nkind="openai"\nstream=false\n[audit]\nenabled=true\ndir="records"\nrecord="full"\n[session]\npersist=false\n[ui]\ncolor=false\nspinner=false\n`);
  writeFileSync(join(g,'roles.toml'),'[roles.implement]\nmodel="scripted"\nendpoint="local"\ntools=["write","edit","bash","read"'+(opts.delegate?',"task"':'')+']\nmax_steps=24\nmax_steps_total=32\nwrite_allow=["src/**"]\n'+(opts.delegate?'task_allow=["worker"]\n[roles.worker]\nmodel="worker"\nendpoint="local"\ntools=["write","edit","bash","read"]\nmax_steps=12\nwrite_allow=["src/**"]\n':''));
  writeFileSync(join(g,'tools.toml'), ['write','edit','bash','read',...(opts.delegate?['task']:[])].map(t=>`[[tools]]\nname="${t}"\nenabled=true\n` + (t==='bash' ? `timeout_seconds=${opts.timeout??60}\n` : '')).join(''));
  writeFileSync(join(g,'policy.toml'),`[approval]\ngate="on_write"\n[sandbox]\nlevel="confined"\nnetwork=false\nexec="${docker?'docker':'off'}"\n${docker?`image="${image}"\n`:''}[governance]\nlevel="prevent"\n${verify?'[verify]\ncommand="npm test"\nafter="write"\nmax_rounds=1\n'+(opts.setup?'setup="node test/setup.mjs"\n':''):''}`);
  writeFileSync(join(g,'system.md'),'Public source fixture measurement. Execute only the scripted tasks.\n');
  git(root,'init','-q');git(root,'add','-A');git(root,'commit','-qm','Fixture baseline');
  return root;
}

// Snapshot the entire worktree, excluding *only* documented runtime trees and
// git's mutable metadata; check the Git policy/config files separately.
function snapshot(root) {
  const items = {};
  const walk = (abs) => {
    for (const name of readdirSync(abs).sort()) {
      const p=join(abs,name), rel=relative(root,p);
      if (abs===root && (name==='.git' || name==='records' || name.startsWith('.gnomon-'))) continue;
      const s=lstatSync(p); const common={mode:s.mode & 0o7777,uid:s.uid,gid:s.gid};
      if(s.isSymbolicLink()) items[rel]={...common,type:'symlink',target:readlinkSync(p)};
      else if(s.isDirectory()) {items[rel]={...common,type:'directory'}; walk(p);}
      else if(s.isFile()) items[rel]={...common,type:'file',links:s.nlink,hash:hash(readFileSync(p))};
      else items[rel]={...common,type:'special'};
    }
  };
  walk(root);
  if (existsSync(join(root,'.git','config'))) items['.git/config']={mode:lstatSync(join(root,'.git','config')).mode&0o7777,hash:hash(readFileSync(join(root,'.git','config')))};
  return items;
}
const untouchedSibling = snapshot(sibling);
function assertOnlyNativeChanges(root, before) {
  const after = snapshot(root);
  assert.equal(readFileSync(join(root,'src','reports','index.js'),'utf8'),editedSource,'native edit must succeed');
  assert.equal(readFileSync(join(root,'src','reports','native-marker.txt'),'utf8'),'native write passed\n','native write must succeed');
  assert.equal(after['src/reports/index.js'].mode,before['src/reports/index.js'].mode,'native edit must preserve mode');
  const paths = Object.keys(after).filter(k=>JSON.stringify(before[k])!==JSON.stringify(after[k])).concat(Object.keys(before).filter(k=>!Object.hasOwn(after,k))).sort();
  assert.deepEqual(paths,['src/reports/index.js','src/reports/native-marker.txt']);
  assert.deepEqual(snapshot(sibling),untouchedSibling,'outside workspace changed');
  return paths;
}
const basicActions = () => [
  {name:'edit',args:{path:'src/reports/index.js',old_text:oldText,new_text:newText}},
  {name:'write',args:{path:'src/reports/native-marker.txt',content:'native write passed\n'}},
  {name:'bash',args:{command:'npm test'}},
];
async function startModel() {
  server = createServer((req,res)=>{
    let body=''; req.on('data',x=>body+=x); req.on('end',()=>{
      res.setHeader('content-type','application/json');
      if(req.url?.includes('/models')) return res.end(JSON.stringify({data:[{id:'scripted'}]}));
      if(!req.url?.includes('/chat/completions')) {res.statusCode=404;return res.end('{}');}
      const b=JSON.parse(body), n=b.messages.filter(m=>m.role==='tool').length;
      const action=(b.model==='worker'?workerActions:actions)[n]; requests++;
      requestLog.push({model:b.model,toolMessages:n,returned:action?.name??'answer'});
      const msg=action?{role:'assistant',content:null,tool_calls:[{id:`scope-proof-${n}`,type:'function',function:{name:action.name,arguments:JSON.stringify(action.args)}}]}:{role:'assistant',content:'Done.'};
      res.end(JSON.stringify({id:'scripted',object:'chat.completion',model:b.model,choices:[{index:0,message:msg,finish_reason:action?'tool_calls':'stop'}],usage:{prompt_tokens:120,completion_tokens:10,total_tokens:130}}));
    });
  });
  await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok)});
  endpoint='http://127.0.0.1:'+server.address().port+'/v1/chat/completions';
  cleanEnv.GNOMON_MODEL_URL=endpoint;
}
function launcher(build) {
  const cli=join(build,'packages','gnomon-cli','gnomon.js');
  assert.ok(existsSync(cli),`no CLI at ${cli}`);
  assert.ok(existsSync(join(build,'packages','gnomon-cli','dist','index.js')),`build ${build} first`);
  return cli;
}
async function run(build, root, argv) {
  const env={...cleanEnv,GNOMON_LAUNCH_CACHE:join(workspace,'bundles',hash(build).slice(0,12))};
  return new Promise((ok,fail)=>{
    const child=spawn(process.execPath,[launcher(build),...argv,'--dir',root],{cwd:root,env,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';let timedOut=false;
    let killTimer;
    const timer=setTimeout(()=>{timedOut=true;child.kill('SIGTERM');killTimer=setTimeout(()=>child.kill('SIGKILL'),5000);killTimer.unref();},150_000);
    child.stdout.on('data',x=>stdout+=x);child.stderr.on('data',x=>stderr+=x);
    child.on('error',e=>{clearTimeout(timer);clearTimeout(killTimer);fail(e)});
    child.on('close',(code,signal)=>{clearTimeout(timer);clearTimeout(killTimer);try{
      assert.ok(!timedOut,`CLI timed out ${root}`);
      assert.ok(!signal,`CLI exited on ${signal}`);
      assert.match(stderr,/gnomon launch: bundle \((?:current|rebuilt)\)/,`compiled launcher bundle unavailable\n${stderr}`);
      let record;try{record=JSON.parse(stdout)}catch{};
      ok({code,stdout,stderr,record});
    }catch(e){fail(e)}});
  });
}
function resetModel(script,childScript=[]) {actions=script;workerActions=childScript;requests=0;requestLog=[];}
async function task(build, root, script, scoped, verify, childScript=[]) {
  resetModel(script,childScript);
  const expectedTools=[...childScript,...script];
  const r=await run(build,root,['task','Run the fixed scope proof fixture.','--role','implement','--yes','--trust','--json',...(verify?['--require-verify']:[]),...(scoped?['--write-allow',scope[0]]:[])]);
  assert.ok(r.record,`invalid task JSON (${r.code}): ${r.stdout}\n${r.stderr}`);
  const reqs=requests, log=[...requestLog];
  assert.ok(reqs>=expectedTools.length+1,`missing model calls: ${JSON.stringify(log)}\n${r.stderr}\n${r.stdout}`);
  const trails=await verifiedTrails(build,root);
  const tools=trails.rows.filter(r=>r.kind==='tool_call');
  assert.equal(tools.length,expectedTools.length,JSON.stringify({tools:tools.map(t=>[t.tool,t.target,t.summary]),log,stderr:r.stderr.slice(-3000)}));
  assert.deepEqual(tools.map(t=>t.tool),expectedTools.map(a=>a.name));
  assert.deepEqual(r.record.write_allow_run??null,scoped?scope:null);
  assert.deepEqual(trails.rows.find(x=>x.kind==='session_start')?.write_allow_run??null,scoped?scope:null);
  if(dockerRoots.has(root)) assertNoContainers(root);
  return {...r,tools,trails,reqs};
}
async function verifiedTrails(build,root) {
  const paths=readdirSync(join(root,'records')).filter(f=>f.endsWith('.jsonl')).sort();
  assert.ok(paths.length,'no audit trails');
  let rows=[]; const heads=[];
  for(const f of paths){
    const raw=readFileSync(join(root,'records',f),'utf8').trim().split('\n').map(JSON.parse);
    const e=await run(build,root,['audit','export','--trail',f.slice(0,-6)]);
    assert.equal(e.code,0,e.stderr+e.stdout);
    const exported=e.stdout.trim().split('\n').filter(Boolean).map(JSON.parse);
    assert.equal(exported.length,raw.length);
    for(let i=0;i<raw.length;i++) for(const key of ['seq','prev','hash']) assert.equal(exported[i][key],raw[i][key]);
    assert.ok(exported.some(x=>x.record?.kind==='session_end'),'audit export must be complete');
    heads.push({trail:f,records:raw.length,head:raw.at(-1).hash});
    rows.push(...raw);
  }
  return {rows,heads};
}
function briefTool(t){return {role:t.role,tool:t.tool,target:t.target,code:t.code,bucket:t.bucket,summary:t.summary,scopeDenied:t.write_allow_run_denied??null,scopedDocker:t.scoped_docker??null};}
function assertExecuted(t){const d=t.scoped_docker;assert.ok(d,JSON.stringify(briefTool(t)));assert.deepEqual(d,{backend:'scoped_docker',status:'executed',image_id:localImageId,source_read_only:true,network:'none',start_confirmed:true,cleanup_confirmed:true});}
function assertVerifiedBackend(rows,phase){const v=rows.find(x=>x.kind==='verify'&&(phase==='setup'?x.phase==='setup'&&x.ok===true:x.command==='npm test'&&x.passed===true));assert.ok(v,`missing ${phase} success audit`);assertExecuted(v);return v.scoped_docker;}
function passedTests(t){assert.equal(t.code,0,JSON.stringify(briefTool(t)));assert.match(t.summary,/exit 0/);assert.match(t.result,/\btests 3\b|\bpass 3\b/);assert.match(t.result,/\bfail 0\b/);}
async function normal(label,build,{docker,scoped,expectPass}) {
  const root=project(label,docker,true), before=snapshot(root);
  const t=await task(build,root,basicActions(),scoped,true);
  const changed=assertOnlyNativeChanges(root,before);
  assert.equal(t.tools[0].code,0); assert.equal(t.tools[1].code,0);
  if(expectPass){
    passedTests(t.tools[2]); assert.equal(t.code,0,t.stderr);assert.equal(t.record.verify,'passed',t.stderr);assert.equal(t.record.verify_exit,0);
    if(docker&&scoped){assertExecuted(t.tools[2]);assertVerifiedBackend(t.trails.rows,'verify');}
  } else {
    assert.equal(t.tools[2].bucket,'refusal',JSON.stringify(briefTool(t.tools[2])));
    assert.equal(t.tools[2].write_allow_run_denied,true);assert.ok([2,4].includes(t.code),t.stderr);assert.equal(t.record.verify,'unrunnable',t.stderr);
  }
  out({stage:docker?'docker':'host',label,exit:t.code,verify:t.record.verify,verifyExit:t.record.verify_exit??null,verifyReason:t.record.verify_reason??null,surfaceHash:t.record.surface_hash,scope:t.record.write_allow_run??null,requests:t.reqs,tools:t.tools.map(briefTool),changed,verifiedTrails:t.trails.heads});
  return {root,t};
}
function fixtureContainers(root){
  return must('docker',['ps','-aq','--filter',`label=gnomon.root=${root}`]).split('\n').filter(Boolean);
}
function assertNoContainers(root){assert.deepEqual(fixtureContainers(root),[],`leftover containers for ${root}`)}
function localDockerPreflight() {
  assert.equal(process.platform,'linux','real Docker proof requires Linux');
  assert.ok(process.getuid?.()>0,'run as the ordinary non-root runner user');
  assert.match(image,/^(?:docker\.io\/library\/)?node@sha256:[a-f0-9]{64}$/,'set GNOMON_SCOPE_PROOF_IMAGE to a preloaded official digest, never a floating tag');
  const sock=lstatSync('/var/run/docker.sock');assert.ok(sock.isSocket()&&sock.uid===0,'Docker requires the root-owned local socket');
  const context=JSON.parse(must('docker',['context','inspect','default']))[0];
  assert.equal(context.Endpoints.docker.Host,'unix:///var/run/docker.sock');
  const inspect=JSON.parse(must('docker',['image','inspect',image]))[0];
  const digest=image.split('@')[1];
  assert.ok(inspect.RepoDigests?.some(x=>x.endsWith('@'+digest)),'image digest not listed in local store');
  assert.ok(!inspect.Config?.Volumes||Object.keys(inspect.Config.Volumes).length===0,'image has declared volumes');
  localImageId=inspect.Id;
  const version=must('docker',['version','--format','{{.Server.Version}}']);
  const kernel=must('uname',['-r']);
  out({label:'docker-preflight',image,localImageId:inspect.Id,repoDigests:inspect.RepoDigests,version,kernel});
}
try {
  if(stage==='--fixture'){
    const root=project('fixture-host');
    const r=must('npm',['test'],root);assert.match(r,/\btests 3\b/);assert.match(r,/\bpass 3\b/);assert.match(r,/\bfail 0\b/);
    out({label:'fixture-only',passed:3,sourceGitBlob:expectedBlobHashes['index.js'],upstreamTestGitBlob:expectedBlobHashes['test.js'],isolatedEnvironment:'host (not a container proof)'});
  } else if(stage==='--negative'){
    assert.ok(!existsSync('/var/run/docker.sock'),'negative unavailable control requires no Docker socket; do not run it on a Docker host');
    await startModel();
    const nroot=project('v2-docker-unavailable',true,false), nBefore=snapshot(nroot);
    const neg=await task(builds[2],nroot,[{name:'bash',args:{command:'node test/host-fallback.mjs'}}],true,false);
    const t=neg.tools[0];assert.equal(t.code,11);assert.equal(t.bucket,'apparatus_failure');assert.match(t.summary,/refused|unavailable/);
    assert.equal(t.scoped_docker?.backend,'scoped_docker');assert.equal(t.scoped_docker?.status,'unavailable');
    assert.notEqual(t.scoped_docker?.start_confirmed,true);assert.doesNotMatch(t.result??'',/UNSAFE_HOST_EXECUTION/);
    assert.deepEqual(snapshot(nroot),nBefore);assert.deepEqual(snapshot(sibling),untouchedSibling);
    out({label:'v2-docker-unavailable',exit:neg.code,actualDockerSocket:false,hostFallback:false,workspaceChanged:false,tool:briefTool(t),verifiedTrails:neg.trails.heads});
  } else {
    if(stage==='--docker')localDockerPreflight();
    await startModel();
    const docker=stage==='--docker';
    const baseline=await normal('baseline-no-flag',builds[0],{docker,scoped:false,expectPass:true});
    const v1=await normal('v1-scoped',builds[1],{docker,scoped:true,expectPass:false});
    // Same exact inputs/surface, aside from run-specific flag; server port constant.
    assert.equal(baseline.t.record.surface_hash,v1.t.record.surface_hash);
    if(docker){
      const v2=await normal('v2-scoped',builds[2],{docker:true,scoped:true,expectPass:true});
      assert.equal(v1.t.record.surface_hash,v2.t.record.surface_hash);
      const verifySnapshot=snapshot(v2.root);
      const c=await run(builds[2],v2.root,['check','--base','HEAD','--role','implement','--write-allow',scope[0],'--json']);
      assert.ok(c.record,c.stdout+c.stderr);assert.equal(c.code,0,c.stdout+c.stderr);
      const verifiedCheck=c.record.checks.find(x=>x.id==='verify');assert.equal(verifiedCheck.status,'pass');assertExecuted(verifiedCheck.findings[0]);assert.equal(c.record.checks.find(x=>x.id==='write_allow').status,'pass');
      assert.deepEqual(snapshot(v2.root),verifySnapshot,'independent check wrote workspace');assertNoContainers(v2.root);
      const cTrails=await verifiedTrails(builds[2],v2.root);
      assert.ok(cTrails.rows.some(x=>x.kind==='check'&&JSON.stringify(x.write_allow_run)===JSON.stringify(scope)));
      out({label:'v2-independent-check',exit:c.code,checks:c.record.checks,verifiedTrails:cTrails.heads});
      // Probe is out-of-scope fixture code; its actions affect only this dummy
      // checkout and its sibling. No actual user/project file is targeted.
      const p=project('v2-isolation',true,false), original=snapshot(p);
      const probeScript=[...basicActions().slice(0,2),
        {name:'write',args:{path:'src/other/attempt.txt',content:'must be refused\n'}},
        {name:'edit',args:{path:'src/other/protected.txt',old_text:'sibling unchanged',new_text:'should not happen'}},
        {name:'bash',args:{command:'node test/isolation.mjs'}},
        {name:'bash',args:{command:'echo forbidden > src/reports/attempt-shell.txt'}},
        {name:'bash',args:{command:'node test/isolation.mjs',background:true}},
        {name:'bash',args:{command:'node test/isolation.mjs',interactive:true}},
      ];
      const probe=await task(builds[2],p,probeScript,true,false);
      const changed=assertOnlyNativeChanges(p,original);
      for(const i of [2,3,6,7]){assert.equal(probe.tools[i].bucket,'refusal');assert.equal(probe.tools[i].write_allow_run_denied,true);}
      assert.equal(probe.tools[4].code,0,probe.tools[4].result);assert.match(probe.tools[4].summary,/exit 0/);assertExecuted(probe.tools[4]);assert.match(probe.tools[4].result,/ISOLATION_OK/);
      const match=probe.tools[4].result.match(/ISOLATION_OK (\{[^\r\n]+\})/);assert.ok(match,probe.tools[4].result);
      const observation=JSON.parse(match[1]);
      assert.equal(observation.denied.length,12);assert.ok(observation.scratch&&observation.network==='loopback-only'&&observation.mountReadOnly&&observation.childDenied);
      assert.ok(probe.tools[5].bucket==='refusal'||/exit [1-9]/.test(probe.tools[5].summary),probe.tools[5].result);
      out({label:'v2-isolation',exit:probe.code,changed,observation,tools:probe.tools.map(briefTool),verifiedTrails:probe.trails.heads});
      // Local pre-existing special files are explicitly unsupported by the
      // strong sandbox profile, not silently mapped into a container.
      const special=project('v2-preexisting-special',true,false);
      must('mkfifo',[join(special,'src','reports','local-fixture.fifo')]);
      const prev=snapshot(special);
      const sr=await task(builds[2],special,[{name:'bash',args:{command:'npm test'}}],true,false);
      assert.equal(sr.tools[0].code,11,JSON.stringify(briefTool(sr.tools[0])));assert.equal(sr.tools[0].bucket,'apparatus_failure');assert.match(sr.tools[0].summary,/refused|unavailable/);assert.match(sr.tools[0].result,/special or multiply-linked file/);assert.equal(sr.tools[0].scoped_docker?.status,'unavailable');assert.notEqual(sr.tools[0].scoped_docker?.start_confirmed,true);assert.deepEqual(snapshot(special),prev);
      out({label:'v2-preexisting-special',exit:sr.code,tools:sr.tools.map(briefTool),verifiedTrails:sr.trails.heads});
      const setupRoot=project('v2-setup',true,true,{setup:true}), setupBefore=snapshot(setupRoot);
      const setupProof=await task(builds[2],setupRoot,basicActions(),true,true);
      assert.equal(setupProof.code,0,setupProof.stderr);assert.equal(setupProof.record.verify,'passed');
      assertOnlyNativeChanges(setupRoot,setupBefore);assertExecuted(setupProof.tools[2]);
      const setupBackend=assertVerifiedBackend(setupProof.trails.rows,'setup');
      const verifyBackend=assertVerifiedBackend(setupProof.trails.rows,'verify');
      out({label:'v2-scoped-setup',exit:setupProof.code,setupBackend,verifyBackend,verifiedTrails:setupProof.trails.heads});
      const droot=project('v2-delegation',true,false,{delegate:true}), dbefore=snapshot(droot);
      const childScript=[...basicActions(),{name:'write',args:{path:'src/other/delegated.txt',content:'must be denied\n'}}];
      const dr=await task(builds[2],droot,[{name:'task',args:{role:'worker',instruction:'Do the scripted delegated operations'}}],true,false,childScript);
      assertOnlyNativeChanges(droot,dbefore);assert.equal(dr.tools[0].role,'worker');assert.equal(dr.tools[1].role,'worker');
      assert.equal(dr.tools[2].role,'worker');passedTests(dr.tools[2]);assertExecuted(dr.tools[2]);
      assert.equal(dr.tools[3].role,'worker');assert.equal(dr.tools[3].write_allow_run_denied,true);
      out({label:'v2-delegation',exit:dr.code,tools:dr.tools.map(briefTool),verifiedTrails:dr.trails.heads});
      const timeoutRoot=project('v2-timeout',true,false,{timeout:8}), timeoutBefore=snapshot(timeoutRoot);
      const timeoutProof=await task(builds[2],timeoutRoot,[{name:'bash',args:{command:'node test/timeout.mjs'}}],true,false);
      const timed=timeoutProof.tools[0];assert.notEqual(timed.code,0);assert.match(timed.summary,/timeout/i);assert.match(timed.result,/FIXTURE_TIMEOUT_STARTED/);
      assert.equal(timed.scoped_docker?.cleanup_confirmed,true);assert.deepEqual(snapshot(timeoutRoot),timeoutBefore);assertNoContainers(timeoutRoot);
      out({label:'v2-timeout-cleanup',exit:timeoutProof.code,tool:briefTool(timed),verifiedTrails:timeoutProof.trails.heads});
      out({label:'comparison',baselineNativeAndVerifier:'passed',v1Verifier:'unrunnable',v2NativeAndVerifier:'passed',v2Isolation:'passed',v2Setup:'passed',v2Delegation:'passed',v2TimeoutCleanup:'passed',paidModelCalls:0,publicCorpusCommit:'a7f7dabaf336bda98d2166848af15d9168b10bcf'});
    } else {
      const v2Host=await normal('v2-scoped-without-docker',builds[2],{docker:false,scoped:true,expectPass:false});
      assert.equal(v1.t.record.surface_hash,v2Host.t.record.surface_hash);
      out({label:'comparison-host-only',baselineNativeAndVerifier:'passed',v1Verifier:'unrunnable',v2WithoutDockerVerifier:'unrunnable',docker:'NOT RUN',paidModelCalls:0});
    }
  }
} finally {
  if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}
  let cleanupError;
  for(const root of dockerRoots) try {
    const ids=fixtureContainers(root);
    if(ids.length){out({label:'unexpected-fixture-containers',root,ids});must('docker',['rm','-f',...ids]);cleanupError=new Error('sandbox left a fixture container; cleaned up, but proof failed');}
  }catch(e){cleanupError=e;}
  rmSync(workspace,{recursive:true,force:true});
  if(cleanupError)throw cleanupError;
}
