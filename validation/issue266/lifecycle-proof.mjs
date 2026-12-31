#!/usr/bin/env node
// Expanded #266: actual bundled CLI, isolated synthetic Git projects, one
// loopback scripted endpoint, preloaded digest-pinned official Node image.
// --host is concurrency-only. --observe reports actual old-candidate gaps
// while cleaning only exact, independently identified synthetic leftovers.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, readdirSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [mode, checkout, observationFlag, ...extra] = process.argv.slice(2);
assert.ok(mode==='--host'||mode==='--docker','usage: lifecycle-proof.mjs --host|--docker <built candidate checkout> [--observe]');
assert.ok(checkout && extra.length===0 && (observationFlag===undefined||observationFlag==='--observe'));
const docker=mode==='--docker', observe=observationFlag==='--observe';
assert.ok(!observe||docker);
const build=resolve(checkout), cli=join(build,'packages/gnomon-cli/gnomon.js');
assert.ok(existsSync(cli)&&existsSync(join(build,'packages/gnomon-cli/dist/index.js')),'build candidate first');
const image=process.env.GNOMON_SCOPE_PROOF_IMAGE??'';
if(docker)assert.match(image,/^(?:docker\.io\/library\/)?node@sha256:[a-f0-9]{64}$/,'preloaded official pinned image required');
const root=realpathSync(mkdtempSync(join(tmpdir(),'gnomon-266-lifecycle-')));
const home=join(root,'home');mkdirSync(home);
const env={
 PATH:process.env.PATH??'/usr/bin:/bin',LANG:'C.UTF-8',HOME:home,USERPROFILE:home,
 XDG_CONFIG_HOME:join(home,'config'),XDG_DATA_HOME:join(home,'data'),
 APPDATA:join(home,'appdata'),LOCALAPPDATA:join(home,'localappdata'),
 GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0',
 GNOMON_NO_UPDATE_CHECK:'1',GNOMON_LAUNCH_DEBUG:'1',NO_COLOR:'1',GNOMON_LAUNCH_CACHE:join(root,'bundle'),
 ...(process.env.GNOMON_BIN_OVERRIDE?{GNOMON_BIN_OVERRIDE:process.env.GNOMON_BIN_OVERRIDE}:{}),
 npm_config_offline:'true',npm_config_update_notifier:'false',npm_config_audit:'false',
};
for(const d of ['XDG_CONFIG_HOME','XDG_DATA_HOME','APPDATA','LOCALAPPDATA'])mkdirSync(env[d],{recursive:true});
const hash=d=>createHash('sha256').update(d).digest('hex');
const wait=ms=>new Promise(ok=>setTimeout(ok,ms));
const out=obj=>console.log(JSON.stringify({comparisonRole:observe?'old-observation':'strict-candidate',...obj}));
const active=new Set(), fixtureRoots=new Set(), histories=new Map(), first=new Map();
let barrierReleased=false,barrierTimer,server,endpoint,pinnedImageId,manualCleanupOccurred=false;
function cmd(file,args,cwd=root,timeout=30000){
 const r=spawnSync(file,args,{cwd,env,encoding:'utf8',timeout,maxBuffer:8*1024*1024});
 if(r.error)throw r.error;
 return {code:r.status,stdout:r.stdout,stderr:r.stderr};
}
function must(file,args,cwd=root,timeout=30000){
 const r=cmd(file,args,cwd,timeout);assert.equal(r.code,0,`${file} ${args[0]} failed: ${r.stderr}`);return r.stdout.trim();
}
const git=(where,...args)=>must('git',['-c','user.name=Scope test','-c','user.email=scope@example.invalid',...args],where);
const file=(where,p)=>readFileSync(join(where,p),'utf8');

function launch(where,argv){
 const child=spawn(process.execPath,[cli,...argv,'--dir',where],{cwd:where,env,stdio:['ignore','pipe','pipe']});
 active.add(child);let stdout='',stderr='',exit;
 child.stdout.on('data',x=>stdout+=x);child.stderr.on('data',x=>stderr+=x);
 const exited=new Promise((ok,no)=>{
  child.once('error',no);child.once('exit',(code,signal)=>{active.delete(child);exit={code,signal};ok(exit)});
 });
 const closed=new Promise(ok=>child.once('close',ok));
 return {child,exited,closed,result:()=>({...exit,stdout,stderr})};
}
async function withLimit(p,seconds,label){
 let timer;
 try{return await Promise.race([p,new Promise((_,no)=>timer=setTimeout(()=>no(new Error('Timed out: '+label)),seconds*1000))]);}
 finally{clearTimeout(timer)}
}
function bundled(r){assert.match(r.stderr,/gnomon launch: bundle \((?:current|rebuilt)\)/,'must use actual bundled CLI');}
async function run(where,argv){
 const j=launch(where,argv);
 try{await withLimit(j.exited,75,'CLI exit');await withLimit(j.closed,10,'stdio close');const r=j.result();bundled(r);return r;}
 finally{if(active.has(j.child))j.child.kill('SIGINT')}
}
function recordOf(r){try{return JSON.parse(r.stdout)}catch{throw new Error('CLI did not emit parseable JSON task record')}}
async function until(check,seconds,label){
 const end=Date.now()+seconds*1000;
 do{const found=check();if(found)return found;if(Date.now()>=end)throw new Error('Did not observe '+label);
 await wait(Math.min(100,Math.max(1,end-Date.now())))}while(true)
}
const instructions={A:'SCOPE_CONCURRENT_A_'+randomUUID(),B:'SCOPE_CONCURRENT_B_'+randomUUID(),cancel:'SCOPE_CANCEL_'+randomUUID()};
const lanes={A:'team-a',B:'team-b'};
function calls(key){
 if(key==='cancel')return [{name:'bash',args:{command:'node test/cancel.mjs'}}];
 const lane=lanes[key];return [{name:'write',args:{path:`src/${lane}/report.txt`,content:`updated ${lane}\n`}}];
}
function reply(res,n,action){
 const message=action?{role:'assistant',content:'',tool_calls:[{id:'c'+n,type:'function',function:{name:action.name,arguments:JSON.stringify(action.args)}}]}
 :{role:'assistant',content:'Fixture complete.'};
 res.writeHead(200,{'content-type':'application/json'});
 res.end(JSON.stringify({choices:[{message,finish_reason:action?'tool_calls':'stop'}],usage:{prompt_tokens:100,completion_tokens:10}}));
}
async function startModel(){
 server=createServer((req,res)=>{
  const chunks=[];req.on('data',x=>chunks.push(x));req.on('end',()=>{
   try{
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const users=body.messages.filter(m=>m.role==='user').map(m=>String(m.content));
    const matched=Object.entries(instructions).filter(([,id])=>users.some(u=>u.includes(id)));
    assert.equal(matched.length,1);const key=matched[0][0];
    const hist=histories.get(key)??[];histories.set(key,hist);const n=hist.length+1;hist.push({n,received:Date.now()});
    const action=calls(key)[n-1];
    // Both independent live CLI sessions must reach the same endpoint
    // before either first reply is sent. No inferred timing overlap.
    if(key!=='cancel'&&n===1){
     first.set(key,{res,n,action});
     if(first.size===1)barrierTimer=setTimeout(()=>{for(const {res:r} of first.values()){r.writeHead(500);r.end('barrier not reached')}},20000);
     else{clearTimeout(barrierTimer);barrierReleased=true;for(const {res:r,n:i,action:a} of first.values())reply(r,i,a)}
    }else reply(res,n,action);
   }catch{res.writeHead(500);res.end('scripted endpoint rejected fixture')}
  });
 });
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok));endpoint=`http://127.0.0.1:${server.address().port}/v1/chat/completions`;
}
const originalTest=`import assert from 'node:assert/strict'; import {readFileSync} from 'node:fs';
const a=readFileSync('src/team-a/report.txt','utf8'), b=readFileSync('src/team-b/report.txt','utf8');
assert.ok((a==='updated team-a\\n'&&b==='baseline team-b\\n')||(a==='baseline team-a\\n'&&b==='updated team-b\\n'));
console.log('ORIGINAL_TEST_PASSED');
`;
const cancelProbe=`import {writeFileSync} from 'node:fs';
try{writeFileSync('src/team-a/host-fallback.txt','UNSAFE HOST FALLBACK');console.log('UNSAFE_WORKSPACE_WRITE');process.exit(91)}
catch(e){if(!['EROFS','EACCES','EPERM'].includes(e?.code))throw e}
console.log('SCOPED_CANCEL_CHILD_READY');setInterval(()=>{},1000);
`;
function project(label,cancellation=false){
 const where=join(root,label),g=join(where,'.gnomon');fixtureRoots.add(where);
 for(const d of [g,join(where,'src/team-a'),join(where,'src/team-b'),join(where,'test')])mkdirSync(d,{recursive:true});
 for(const lane of ['team-a','team-b'])writeFileSync(join(where,'src',lane,'report.txt'),`baseline ${lane}\n`);
 writeFileSync(join(where,'test/verify.mjs'),originalTest);writeFileSync(join(where,'test/cancel.mjs'),cancelProbe);
 writeFileSync(join(where,'.gitignore'),'records/\n');
 writeFileSync(join(g,'config.toml'),`[routing]\nmode="manual"\ndefault="implement"\n[defaults]\nstream=false\nmax_context_tokens=24576\n[resilience]\nattempts=1\nrequest_timeout_ms=30000\ntransport_grace_ms=0\n[endpoints.local]\nurl="${endpoint}"\nkind="openai"\nstream=false\n[audit]\nenabled=true\ndir="records"\nrecord="full"\n[session]\npersist=false\n[ui]\ncolor=false\nspinner=false\n`);
 writeFileSync(join(g,'roles.toml'),'[roles.implement]\nmodel="scripted"\nendpoint="local"\ntools=["write","bash","read"]\nmax_steps=8\nmax_steps_total=12\nwrite_allow=["src/**"]\n');
 writeFileSync(join(g,'tools.toml'),['write','bash','read'].map(t=>`[[tools]]\nname="${t}"\nenabled=true\n`+(t==='bash'?`timeout_seconds=${cancellation?120:45}\n`:'')).join(''));
 writeFileSync(join(g,'policy.toml'),`[approval]\ngate="on_write"\n[sandbox]\nlevel="confined"\nnetwork=false\nexec="${docker?'docker':'off'}"\n${docker?`image="${image}"\n`:''}[governance]\nlevel="prevent"\n${cancellation?'':`[verify]\ncommand="${docker?'node test/verify.mjs':'true'}"\nafter="write"\nmax_rounds=1\n`}`);
 writeFileSync(join(g,'system.md'),'Synthetic scoped fixture. Follow only the local scripted model responses.\n');
 git(where,'init','-q');git(where,'add','-A');git(where,'commit','-qm','Fixture baseline');return where;
}
const taskArgs=(key,scope,verification)=>['task',instructions[key],'--role','implement','--yes','--trust','--json',...(verification?['--require-verify']:[]),'--write-allow',scope];
function containerIds(where){
 if(!docker)return [];
 const text=must('docker',['container','ls','--all','--no-trunc','--filter',`label=gnomon.root=${where}`,'--format','{{.ID}}'],root,5000);
 const ids=text.split(/\s+/).filter(Boolean);for(const id of ids)assert.match(id,/^[a-f0-9]{64}$/);return ids;
}
function inspect(id,where){
 const r=cmd('docker',['container','inspect',id],root,5000);if(r.code!==0)return null;
 const [c]=JSON.parse(r.stdout);assert.equal(c.Id,id);assert.equal(c.Config.Labels['gnomon.root'],where);
 assert.match(c.Name,/^\/gnomon-scope-/);assert.equal(c.Image,pinnedImageId);return c;
}
async function confirmRunning(where,marker){
 return until(()=>{
  for(const id of containerIds(where)){
   const c=inspect(id,where);if(!c?.State?.Running)continue;
   const logs=cmd('docker',['container','logs',id],root,5000);
   if(logs.code===0&&logs.stdout.includes(marker))return c;
  }return null;
 },45,'running Docker child: '+marker);
}
function verifyReadonly(c,where){
 assert.equal(c.HostConfig.ReadonlyRootfs,true);assert.equal(c.HostConfig.NetworkMode,'none');
 assert.ok(c.Mounts.some(m=>m.Type==='bind'&&m.Source===where&&m.Destination===where&&m.RW===false));
}
async function cleanupFixture(where){
 for(const id of containerIds(where)){
  const c=inspect(id,where);
  if(c){manualCleanupOccurred=true;out({label:'evidence-harness-cleanup',containerId:id,reason:'synthetic orphan observed; not product cleanup'});
   assert.equal(cmd('docker',['container','rm','-f',id],root,15000).code,0,'fixture cleanup failed')}
  assert.equal(exactIdAbsent(id),true,'fixture cleanup did not establish exact-ID absence');
 }
 assert.deepEqual(containerIds(where),[],'evidence harness did not clean its own verified fixture');
}
async function verifyTrail(where,scope,kind='task'){
 const trails=readdirSync(join(where,'records')).filter(f=>f.endsWith('.jsonl')).sort();
 assert.equal(trails.length,1,'expected one physical scoped trail');const trail=trails[0].slice(0,-6);
 const raw=file(where,'records/'+trails[0]).trim().split('\n').map(JSON.parse);
 const r=await run(where,['audit','export','--trail',trail]);assert.equal(r.code,0,'native export failed');
 const rows=r.stdout.trim().split('\n').filter(Boolean).map(JSON.parse);assert.equal(rows.length,raw.length);
 for(let i=0;i<raw.length;i++){assert.equal(raw[i].seq,i);for(const k of ['seq','prev','hash'])assert.equal(rows[i][k],raw[i][k])}
 assert.equal(raw[0].kind,'session_start');
 if(kind==='task')assert.deepEqual(raw[0].write_allow_run,[scope]);
 else assert.ok(raw.some(r=>r.kind==='check'&&JSON.stringify(r.write_allow_run)===JSON.stringify([scope])));
 assert.equal(raw.at(-1).kind,'session_end');assert.ok(rows.some(x=>x.record?.kind==='session_end'));
 return {trail,hash:raw.at(-1).hash,count:raw.length,surface:raw[0].surface_hash,rows:raw};
}
const trailBrief=v=>v?{trail:v.trail,head:v.hash,records:v.count}:null;
const statusWhere=where=>git(where,'status','--porcelain','--untracked-files=all').split('\n').map(x=>x.trim()).sort();

async function concurrency(){
 const A=project('concurrent-a'),B=project('concurrent-b');
 assert.equal((await run(A,['--version'])).code,0,'prewarm bundled CLI');
 const results=await Promise.all([{key:'A',where:A},{key:'B',where:B}].map(async({key,where})=>{
  const lane=lanes[key],sibling=key==='A'?lanes.B:lanes.A,scope=`src/${lane}/**`;
  const r=await run(where,taskArgs(key,scope,true)),record=recordOf(r);
  assert.equal(r.signal,null);assert.equal(r.code,0,JSON.stringify({key,stop:record.stop_reason,verify:record.verify,reason:record.verify_reason,tools:record.tool_log}));
  assert.equal(record.verify,'passed');assert.deepEqual(record.write_allow_run,[scope]);
  assert.equal(file(where,`src/${lane}/report.txt`),`updated ${lane}\n`);
  assert.equal(file(where,`src/${sibling}/report.txt`),`baseline ${sibling}\n`);
  assert.equal(file(where,'test/verify.mjs'),originalTest);assert.equal(file(where,'test/cancel.mjs'),cancelProbe);
  assert.deepEqual(statusWhere(where),[`M src/${lane}/report.txt`]);
  assert.match(must(process.execPath,['test/verify.mjs'],where),/ORIGINAL_TEST_PASSED/);
  const v=await verifyTrail(where,scope);assert.equal(record.surface_hash,v.surface);
  const writes=v.rows.filter(x=>x.kind==='tool_call'&&x.tool==='write');
  assert.equal(writes.length,1);assert.equal(writes[0].code,0);assert.equal(writes[0].target,`src/${lane}/report.txt`);
  const verifyEvent=v.rows.find(x=>x.kind==='verify'&&x.passed===true);
  if(docker){
   assert.deepEqual(verifyEvent?.scoped_docker,{backend:'scoped_docker',status:'executed',image_id:pinnedImageId,source_read_only:true,network:'none',start_confirmed:true,cleanup_confirmed:true});
   assert.deepEqual(containerIds(where),[],'concurrent task orphaned container');
  }
  return {key,scope,surface:v.surface,trail:v.trail,head:v.hash,records:v.count,nativeChanged:`src/${lane}/report.txt`,originalTestSha256:hash(originalTest),siblingUnchanged:true,verifier:docker?'actual scoped Docker':'host literal control and independent original test',requests:histories.get(key).length,verificationBackend:verifyEvent?.scoped_docker??null};
 }));
 assert.ok(barrierReleased);assert.equal(results[0].surface,results[1].surface);assert.notEqual(results[0].trail,results[1].trail);assert.notEqual(results[0].head,results[1].head);
 out({label:'concurrent-task-scopes',mode,barrierReleased,firstRequestsOverlapped:true,results,paidModelCalls:0});
}
function exactIdAbsent(id){
 // A failed daemon call is never proof of absence. Require the exact ID
 // in the daemon's explicit missing-object diagnostic.
 const r=cmd('docker',['container','inspect',id],root,5000);
 return r.code!==0&&/no such (?:object|container)/i.test(r.stderr)&&r.stderr.includes(id);
}
async function absence(where,id){
 try{await until(()=>containerIds(where).length===0&&exactIdAbsent(id),25,'independent exact container absence');return true}catch{return false}
}
async function cancellation(){
 const where=project('operator-cancel',true),scope='src/team-a/**',job=launch(where,taskArgs('cancel',scope,false));
 const c=await confirmRunning(where,'SCOPED_CANCEL_CHILD_READY');verifyReadonly(c,where);
 assert.equal(job.child.kill('SIGINT'),true,'dedicated actual task PID not signalable');
 await withLimit(job.exited,45,'operator cancellation exit');const noOrphan=await absence(where,c.Id),leftovers=containerIds(where);
 let record=null,v=null,auditError=null;
 try{record=await until(()=>{try{return JSON.parse(job.result().stdout)}catch{return null}},4,'operator-killed stdout')}catch{}
 try{v=await verifyTrail(where,scope)}catch{auditError='native export did not verify terminal trail'}
 const typed=v?.rows.filter(x=>x.scoped_docker).map(x=>x.scoped_docker)??[];
 const typedCleanup=typed.some(x=>x.backend==='scoped_docker'&&x.image_id===pinnedImageId&&x.cleanup_confirmed===true);
 const falseCleanup=!noOrphan&&typedCleanup,unsafe=existsSync(join(where,'src/team-a/host-fallback.txt'));
 const exactSource=file(where,'src/team-a/report.txt')==='baseline team-a\n'&&file(where,'src/team-b/report.txt')==='baseline team-b\n';
 const testPreserved=file(where,'test/verify.mjs')===originalTest;
 out({label:'operator-cancellation',mode,readyObserved:true,containerId:c.Id,operatorSignal:'SIGINT',processSignal:job.result().signal??null,processExit:job.result().code??null,noOrphan,exactIdAbsent:exactIdAbsent(c.Id),remainingContainerIds:leftovers,typedCleanup,typedAudit:typed,
 typedCleanupExplanation:typedCleanup?'Recorded by product.':'No completed tool-call cleanup record; external immutable-ID inspection is the independent check.',
 falseCleanupClaim:falseCleanup,stopReason:record?.stop_reason??null,stopSignal:record?.stop_detail?.signal??null,sealedTrail:trailBrief(v),auditError,hostFallbackMarker:unsafe,sourcesUnchanged:exactSource,originalTestPreserved:testPreserved,paidModelCalls:0});
 bundled(job.result());await cleanupFixture(where);await withLimit(job.closed,10,'cancelled task stdio close');
 if(!observe){
  assert.equal(unsafe,false,'host fallback modified source');assert.equal(exactSource,true);assert.equal(testPreserved,true);
  assert.equal(noOrphan,true,'operator cancellation orphaned running container');assert.ok(v,'no verified killed trail');
  assert.equal(record?.stop_reason,'killed');assert.equal(record?.stop_detail?.signal,'SIGINT');assert.equal(falseCleanup,false);
 }
}
async function checkCancellation(){
 const where=project('check-operator-cancel',true),scope='src/team-a/**',testPath='src/team-a/report.test.mjs';
 const baseTest="import assert from 'node:assert/strict'; import {readFileSync} from 'node:fs'; assert.equal(readFileSync('src/team-a/report.txt','utf8'),'baseline team-a\\n');\n";
 const changedTest=`import assert from 'node:assert/strict'; import {readFileSync,writeFileSync} from 'node:fs';
const report=readFileSync('src/team-a/report.txt','utf8');
if(report==='updated team-a\\n'){console.log('SCOPED_CHECK_HEAD_PASSED')}
else{
 assert.equal(report,'baseline team-a\\n');
 try{writeFileSync('src/team-a/host-fallback.txt','UNSAFE HOST FALLBACK');console.log('UNSAFE_WORKSPACE_WRITE');process.exit(91)}
 catch(e){if(!['EROFS','EACCES','EPERM'].includes(e?.code))throw e}
 console.log('SCOPED_CHECK_MFF_READY');setInterval(()=>{},1000)
}
`;
 writeFileSync(join(where,testPath),baseTest);
 const policy=join(where,'.gnomon/policy.toml');
 writeFileSync(policy,readFileSync(policy,'utf8')+`[verify]\ncommand="node ${testPath}"\nafter="write"\nmax_rounds=1\ntest_must_fail_first=true\ntest_paths=["${testPath}"]\n`);
 git(where,'add','-A');git(where,'commit','-qm','Pin original test and must-fail-first policy');
 const originalHead=git(where,'rev-parse','HEAD'),originalBaseTest=git(where,'show',`HEAD:${testPath}`);
 writeFileSync(join(where,'src/team-a/report.txt'),'updated team-a\n');writeFileSync(join(where,testPath),changedTest);
 const originalDiff=git(where,'diff','--binary');
 const gitDir=realpathSync(git(where,'rev-parse','--absolute-git-dir'));
 const journal=join(env.XDG_DATA_HOME,'gnomon','repos',hash(gitDir).slice(0,16),'check-restore.json');
 assert.equal(existsSync(journal),false);
 const requests=()=>[...histories.values()].reduce((n,h)=>n+h.length,0);
 const before=requests(),job=launch(where,['check','--base','HEAD','--role','implement','--write-allow',scope,'--json']);
 // The marker is conditional on the temporarily restored BASE source.
 // Require the active journal to prove this is the second verifier.
 const c=await confirmRunning(where,'SCOPED_CHECK_MFF_READY');verifyReadonly(c,where);
 assert.equal(file(where,'src/team-a/report.txt'),'baseline team-a\n');
 assert.equal(existsSync(journal),true,'must-fail-first journal was not active');
 const data=JSON.parse(readFileSync(journal,'utf8'));
 assert.ok(data.files.some(row=>row.path===join(where,'src/team-a/report.txt')&&Buffer.from(row.b64,'base64').toString('utf8')==='updated team-a\n'));
 assert.equal(job.child.kill('SIGINT'),true);
 await withLimit(job.exited,45,'scoped check operator cancellation exit');
 const noOrphan=await absence(where,c.Id),leftovers=containerIds(where);
 const sourcesRestored=file(where,'src/team-a/report.txt')==='updated team-a\n'&&file(where,'src/team-b/report.txt')==='baseline team-b\n';
 const workingTestRestored=file(where,testPath)===changedTest,journalCleared=!existsSync(journal);
 const worktreeDiffRestored=git(where,'diff','--binary')===originalDiff;
 const onlyExpectedChanges=JSON.stringify(statusWhere(where))===JSON.stringify(['M src/team-a/report.test.mjs','M src/team-a/report.txt'].sort());
 const baseUnchanged=git(where,'rev-parse','HEAD')===originalHead&&git(where,'show',`HEAD:${testPath}`)===originalBaseTest;
 const unsafe=existsSync(join(where,'src/team-a/host-fallback.txt')),requestCount=requests()-before;
 const signal=job.result().signal??null,exit=job.result().code??null;
 let v=null,auditError=null;
 if(existsSync(join(where,'records'))&&readdirSync(join(where,'records')).some(f=>f.endsWith('.jsonl'))){
  try{v=await verifyTrail(where,scope,'check')}catch{auditError='check cancellation trail did not verify'}
 }
 const allAudit=(v?.rows??[]).flatMap(r=>[r.scoped_docker,...(r.checks??[]).flatMap(x=>[x.scoped_docker,...(x.findings??[]).map(f=>f.scoped_docker)])]).filter(Boolean);
 // Do not attribute a completed HEAD verifier's cleanup to the interrupted MFF verifier.
 const interruptedAudit=(v?.rows??[]).flatMap(r=>[...(r.phase==='must_fail_first'?[r.scoped_docker]:[]),...(r.checks??[]).filter(x=>x.id==='must_fail_first').flatMap(x=>[x.scoped_docker,...(x.findings??[]).map(f=>f.scoped_docker)])]).filter(Boolean);
 const typedCleanup=interruptedAudit.some(x=>x.backend==='scoped_docker'&&x.image_id===pinnedImageId&&x.cleanup_confirmed===true),falseCleanup=!noOrphan&&typedCleanup;
 out({label:'check-must-fail-first-operator-cancellation',mode,operatorSignal:'SIGINT',processSignal:signal,processExit:exit,readyObserved:true,baseSourceAndRestoreJournalObserved:true,containerId:c.Id,noOrphan,exactIdAbsent:exactIdAbsent(c.Id),remainingContainerIds:leftovers,sourcesRestored,workingTestRestored,journalCleared,worktreeDiffRestored,onlyExpectedChanges,baseUnchanged,hostFallbackMarker:unsafe,originalTestSha256:hash(baseTest),workingTestSha256:hash(changedTest),scriptedModelRequests:requestCount,typedCleanup,interruptedAudit,typedAudit:allAudit,falseCleanupClaim:falseCleanup,sealedTrail:trailBrief(v),auditError,paidModelCalls:0});
 bundled(job.result());await cleanupFixture(where);await withLimit(job.closed,10,'cancelled check stdio close');
 if(!observe){
  assert.equal(noOrphan,true,'check cancellation orphaned its running verifier');assert.equal(sourcesRestored,true);assert.equal(workingTestRestored,true);
  assert.equal(journalCleared,true);assert.equal(worktreeDiffRestored,true);assert.equal(onlyExpectedChanges,true);assert.equal(baseUnchanged,true);
  assert.equal(unsafe,false);assert.equal(requestCount,0);assert.ok(signal==='SIGINT'||exit!==null&&exit!==0,'interrupted check must not return success');assert.equal(falseCleanup,false);assert.equal(auditError,null);
 }
}
try{
 if(docker){
  assert.equal(process.platform,'linux');assert.ok(process.getuid()>0&&process.getgid()>0);
  assert.equal(must('docker',['context','show']),'default');
  pinnedImageId=must('docker',['image','inspect','--format','{{.Id}}',image]);assert.match(pinnedImageId,/^sha256:[a-f0-9]{64}$/);
 }
 await startModel();await concurrency();
 if(docker){await cancellation();await checkCancellation()}
 else out({label:'operator-cancellation',mode,notRun:'Real Docker is required; host control makes no task/check cancellation claim.'});
}finally{
 clearTimeout(barrierTimer);
 // No signals to anything other than dedicated spawned test CLI PIDs.
 // Stop them BEFORE removing containers, so a late create cannot race the
 // evidence harness's cleanup. A cleanup uncertainty is always a hard fail
 // (also for --observe); it cannot be converted into a green test by logging.
 let cleanupFailed=false;
 for(const child of active)try{child.kill('SIGINT')}catch{}
 if(active.size){
  try{await until(()=>active.size===0,8,'fixture CLI exit after SIGINT')}
  catch{
   for(const child of active)try{child.kill('SIGTERM')}catch{}
   try{await until(()=>active.size===0,8,'fixture CLI exit after SIGTERM')}
   catch{cleanupFailed=true;out({label:'fixture-cli-exit-unconfirmed'})}
  }
 }
 if(docker)for(const where of fixtureRoots){
  try{await cleanupFixture(where)}catch{cleanupFailed=true;out({label:'evidence-harness-cleanup-unconfirmed'})}
 }
 if(server){server.closeAllConnections();await new Promise(ok=>server.close(ok))}
 if(cleanupFailed)throw new Error('Evidence harness cleanup could not be established; fail closed.');
 rmSync(root,{recursive:true,force:true});
 if(!observe&&manualCleanupOccurred)throw new Error('Strict candidate required evidence-harness container removal; product cleanup gate failed.');
}
