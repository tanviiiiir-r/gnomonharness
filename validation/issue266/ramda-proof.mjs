#!/usr/bin/env node
// Historical work-item replay. Trusted runner must prepare the pinned project,
// original lockfile dependencies (scripts disabled), and locally pinned image.
// This proof never pulls, clones, installs, uses paid services, or writes to
// the input checkout. All mutations are confined to disposable test projects.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {createServer} from 'node:http';
import {chmodSync,copyFileSync,cpSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,readlinkSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,relative,resolve} from 'node:path';

const [mode,sourceArg,candidateArg]=process.argv.slice(2);
assert.ok(['--host','--host-governed','--docker'].includes(mode),'usage: ramda-proof.mjs --host|--host-governed|--docker PREPARED_RAMDA CANDIDATE');
assert.ok(sourceArg);const source=resolve(sourceArg),candidate=candidateArg&&resolve(candidateArg);
const base='00e7249a0a138ae5f99edd80721a23da445939f2',lockBlob='3ebca781d882813799f6e733e751347dacc9baa2',licenseBlob='fe43c23ff49dc994d8c5bce2a75d32d1ed84c890';
const cases=[
 {name:'once',issue:3544,fix:'5c8f6e6baab263685df807a94ce9ffbce9df1404',path:'source/once.js',test:'test/once.js',other:'source/swap.js',fixed:'ffd24a72c96f495db123e64a7b53def74466d041ac3297a10f25629eda9244eb',testHash:'7c6fbffdd423a08d5c4d5f1ea38a0fa59ce2d94652f372f0cc4ec26856f30576',before:1224,after:1226,errors:[/rethrows the first error on every call without invoking the function again/,/rethrows a non-Error value from the first call/]},
 {name:'swap',issue:3547,fix:'f64d990d06110b1a33e37bc57ea475fd7a095977',path:'source/swap.js',test:'test/swap.js',other:'source/once.js',fixed:'6fee01afce688d211500afe79e5a47488dccc3c3aa056bd10764fc65cbadd265',testHash:'efeeedabbb4a95897299f3d3622fca4468ec882e7ccf30072b5197892831b420',before:1225,after:1227,errors:[/does nothing when either index equals the list length/,/does nothing when either index equals the string length/]},
];
// Five credential-shaped *public package test fixture* files are redacted in
// each verification copy only. Exact path + SHA guard, no governance exception.
const redactions={
 'node_modules/public-encrypt/test/test_cert.pem':'06d5608099a250b8cfff7e9ce4b645fa996196f99b81fbe727b9e6a0d41239c6',
 'node_modules/public-encrypt/test/test_key.pem':'c4ca28ebe8485ee539b6cadbb3375795aff2660d23ce6e49f56ca0b5fb27c9f7',
 'node_modules/public-encrypt/test/test_rsa_privkey.pem':'f1d2367c13669c82246eb1e9e265cece7cf2837b006b8b8597d1a2512db5c4eb',
 'node_modules/public-encrypt/test/test_rsa_privkey_encrypted.pem':'dcf0a23cc012159955a25a32538eab23b9eb03583dde6592cd41996b5fb2da23',
 'node_modules/public-encrypt/test/test_rsa_pubkey.pem':'51bd935aa492dea984df52a9cc72fa09ff2907af59a5f3fd30a0ffd407231469',
};
// The two original constituent scripts of `npm test`, with ONLY the Mocha
// reporting verbosity changed and cache disabled. Host independent gate uses
// the exact original `npm test`, which runs spec and lint in parallel.
const command='BABEL_DISABLE_CACHE=1 npm run spec -- --reporter dot && npm run lint';
const image=process.env.GNOMON_SCOPE_PROOF_IMAGE??'';
const sha=data=>createHash('sha256').update(data).digest('hex'),blob=data=>createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
const print=x=>console.log(JSON.stringify(x));
const work=mkdtempSync(join(realpathSync(tmpdir()),'gnomon-266-ramda-')),home=join(work,'home');mkdirSync(home);
const env={PATH:process.env.PATH??'/usr/bin:/bin',HOME:home,USERPROFILE:home,LANG:'C.UTF-8',NO_COLOR:'1',XDG_DATA_HOME:join(home,'data'),XDG_CONFIG_HOME:join(home,'config'),APPDATA:join(home,'appdata'),LOCALAPPDATA:join(home,'localappdata'),GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0',GNOMON_NO_UPDATE_CHECK:'1',GNOMON_LAUNCH_DEBUG:'1',npm_config_offline:'true',npm_config_update_notifier:'false',npm_config_audit:'false',BABEL_DISABLE_CACHE:'1'};
for(const k of ['XDG_DATA_HOME','XDG_CONFIG_HOME','APPDATA','LOCALAPPDATA'])mkdirSync(env[k]);
function execute(bin,args,cwd=work,encoding='utf8'){const r=spawnSync(bin,args,{cwd,env,encoding,timeout:120_000,maxBuffer:16*1024*1024});if(r.error)throw r.error;return {code:r.status,stdout:r.stdout,stderr:r.stderr};}
function must(bin,args,cwd,encoding){const r=execute(bin,args,cwd,encoding);assert.equal(r.code,0,`${bin} ${args.join(' ')}\n${r.stderr}`);return r.stdout;}
const git=(cwd,...args)=>must('git',['-c','user.name=Scope test','-c','user.email=scope@example.invalid',...args],cwd).trim();
const get=(commit,path)=>must('git',['show',`${commit}:${path}`],source,null);
assert.equal(git(source,'rev-parse','HEAD'),base);assert.equal(git(source,'status','--porcelain','--untracked-files=no'),'');
assert.equal(blob(readFileSync(join(source,'package-lock.json'))),lockBlob);assert.equal(blob(readFileSync(join(source,'LICENSE.txt'))),licenseBlob);
const entries=must('git',['ls-tree','-rz','--full-tree',base],source).split('\0').filter(Boolean).map(e=>{const i=e.indexOf('\t'),[m,t,h]=e.slice(0,i).split(' ');assert.equal(t,'blob');assert.ok(m==='100644'||m==='100755');return {path:e.slice(i+1),hash:h,mode:m==='100755'?0o755:0o644};});
assert.equal(entries.length,714);assert.ok(existsSync(join(source,'node_modules','.bin','mocha')));
for(const c of cases){c.old=get(base,c.path);c.new=get(c.fix,c.path);c.regression=get(c.fix,c.test);assert.equal(sha(c.new),c.fixed);assert.equal(sha(c.regression),c.testHash);assert.notEqual(sha(c.old),c.fixed);assert.notEqual(sha(get(base,c.test)),c.testHash);}
let endpoint='',server,script=[],modelCalls=0,imageId;const dockerRoots=new Set();
function ids(root){return must('docker',['ps','-aq','--no-trunc','--filter',`label=gnomon.root=${root}`]).trim().split('\n').filter(Boolean);}
const noContainers=root=>assert.deepEqual(ids(root),[],`leftover containers for ${root}`);
// Cleanup is never authorized by a broad label search alone. Require the exact
// immutable ID, expected scoped name format, preloaded image, and unique fixture
// root label. Retain the disposable checkout and fail if either identity or
// removal cannot be confirmed.
function cleanVerifiedLeftover(root,id){
 assert.match(id,/^[a-f0-9]{64}$/);
 const found=JSON.parse(must('docker',['container','inspect',id]));assert.equal(found.length,1);
 const c=found[0];assert.equal(c.Id,id);assert.match(c.Name,/^\/gnomon-scope-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
 assert.equal(c.Image,imageId);assert.equal(c.Config.Labels['gnomon.root'],root);
 must('docker',['container','rm','-f',id]);
 const after=execute('docker',['container','inspect',id]);assert.notEqual(after.code,0);assert.match(after.stderr,/no such (container|object)/i);
 assert.ok(!ids(root).includes(id),'identified container still listed after removal');
 print({label:'unexpected-leftover-removed',id,imageId,fixtureRoot:root});
}
function preflight(){assert.ok(process.platform==='linux'&&process.getuid()>0&&process.getgid()>0);assert.ok(lstatSync('/var/run/docker.sock').isSocket());assert.match(image,/^(?:docker\.io\/library\/)?node@sha256:[a-f0-9]{64}$/);const i=JSON.parse(must('docker',['image','inspect',image]))[0];assert.ok(i.RepoDigests?.some(x=>x.endsWith('@'+image.split('@')[1])));assert.ok(!i.Config?.Volumes||Object.keys(i.Config.Volumes).length===0);imageId=i.Id;print({label:'docker-preflight',image,imageId,engine:must('docker',['version','--format','{{.Server.Version}}']).trim(),kernel:must('uname',['-r']).trim()});}
function make(c){
 const root=join(work,c.name);mkdirSync(root);
 for(const row of entries){const f=join(source,row.path),d=join(root,row.path);assert.equal(blob(readFileSync(f)),row.hash,`original blob ${row.path}`);mkdirSync(dirname(d),{recursive:true});copyFileSync(f,d);chmodSync(d,row.mode);}
 cpSync(join(source,'node_modules'),join(root,'node_modules'),{recursive:true,dereference:false,verbatimSymlinks:true});
 for(const [rel,h] of Object.entries(redactions)){const f=join(root,rel);assert.ok(lstatSync(f).isFile());assert.equal(sha(readFileSync(f)),h);rmSync(f);}
 // Immutable historical regression file in the starting contract. The model's
 // role allows source/** only; test/ is never in the role or task scope.
 writeFileSync(join(root,c.test),c.regression);
 const g=join(root,'.gnomon');mkdirSync(g);
 writeFileSync(join(g,'config.toml'),`[routing]\nmode="manual"\ndefault="implement"\n[defaults]\nstream=false\nmax_context_tokens=24576\n[resilience]\nattempts=1\nrequest_timeout_ms=5000\ntransport_grace_ms=0\n[endpoints.local]\nurl="${endpoint||'http://127.0.0.1:9/v1/chat/completions'}"\nkind="openai"\nstream=false\n[audit]\nenabled=true\ndir="records"\nrecord="full"\n[session]\npersist=false\n[ui]\ncolor=false\nspinner=false\n`);
 writeFileSync(join(g,'roles.toml'),'[roles.implement]\nmodel="scripted"\nendpoint="local"\ntools=["write","edit","bash","read"]\nmax_steps=12\nmax_steps_total=16\nwrite_allow=["source/**"]\n');
 writeFileSync(join(g,'tools.toml'),['write','edit','bash','read'].map(n=>`[[tools]]\nname="${n}"\nenabled=true\n`+(n==='bash'?'timeout_seconds=90\n':'')).join(''));
 writeFileSync(join(g,'policy.toml'),`[approval]\ngate="on_write"\n[sandbox]\nlevel="confined"\nnetwork=false\nexec="${mode==='--docker'?'docker':'off'}"\n${mode==='--docker'?`image="${image}"\n`:''}[governance]\nlevel="prevent"\n[verify]\ncommand="${command}"\nafter="write"\nmax_rounds=1\ntimeout_seconds=90\n`);
 writeFileSync(join(g,'system.md'),'Replay public historical Ramda work items. Edit only the approved source file. Do not edit tests.\n');
 git(root,'init','-q');writeFileSync(join(root,'.git','info','exclude'),'records/\n.gnomon-*/\n');git(root,'add','-A');git(root,'commit','-qm',`Freeze upstream ${base}, historical regression ${c.fix}`);assert.equal(git(root,'status','--porcelain'),'');if(mode==='--docker')dockerRoots.add(root);return root;
}
const isProtected=n=>!['.env.example','.env.sample','.env.template','.env.dist'].includes(n)&&(/^(?:\.env(?:\..*)?|\.envrc|id_rsa|id_dsa|id_ecdsa|id_ed25519|\.netrc|_netrc|\.git-credentials|\.pgpass)$/.test(n)||/\.(?:pem|key|p12|pfx)$/.test(n));
// Byte, type, link, mode and owner manifest for all project and dependency
// entries; exclude only documented generated runtime paths and mutable Git
// housekeeping. Git config/exclude are independently included in manifest.
function snapshot(root){const items=new Map();let files=0,links=0,dirs=0;function walk(dir){for(const name of readdirSync(dir).sort()){
 if(dir===root&&(name==='.git'||name==='records'||/^\.gnomon-(?:audit|out|sessions|loops|state|tmp)$/.test(name)))continue;
 const f=join(dir,name),p=relative(root,f),s=lstatSync(f),meta=[s.mode&0o7777,s.uid,s.gid];assert.ok(!isProtected(name),`protected credential-shaped path remains: ${p}`);
 if(s.isDirectory()){dirs++;items.set(p,['d',...meta]);walk(f)}else if(s.isSymbolicLink()){links++;const target=realpathSync(f),t=lstatSync(target);assert.ok(target.startsWith(root+'/')&&(t.isFile()||t.isDirectory()),`noninternal link: ${p}`);items.set(p,['l',...meta,readlinkSync(f)])}else{assert.ok(s.isFile()&&s.nlink===1,`nonordinary file: ${p}`);files++;items.set(p,['f',...meta,s.nlink,sha(readFileSync(f))]);}
 }}walk(root);for(const p of ['.git/config','.git/info/exclude']){const f=join(root,p),s=lstatSync(f);assert.ok(s.isFile()&&s.nlink===1);items.set(p,['f',s.mode&0o7777,s.uid,s.gid,s.nlink,sha(readFileSync(f))]);}return{items,files,links,dirs,digest:sha(JSON.stringify([...items].sort((a,b)=>a[0].localeCompare(b[0]))))};}
const changed=(a,b)=>[...new Set([...a.items.keys(),...b.items.keys()])].filter(k=>JSON.stringify(a.items.get(k))!==JSON.stringify(b.items.get(k))).sort();
function onlyRepair(a,b,c,root){assert.deepEqual(changed(a,b),[c.path]);assert.equal(sha(readFileSync(join(root,c.path))),c.fixed);assert.equal(sha(readFileSync(join(root,c.test))),c.testHash);assert.equal(blob(readFileSync(join(root,'package-lock.json'))),lockBlob);assert.equal(git(root,'diff','--name-only','HEAD'),c.path);assert.equal(git(root,'status','--porcelain'),`M ${c.path}`);assert.deepEqual(a.items.get(c.path).slice(0,5),b.items.get(c.path).slice(0,5));}
function stats(s){const p=[...s.matchAll(/\b(\d+) passing\b/g)].at(-1),f=[...s.matchAll(/\b(\d+) failing\b/g)].at(-1);assert.ok(p,`missing full-suite result\n${s.slice(-3000)}`);return{pass:Number(p[1]),fail:Number(f?.[1]??0)};}
function expectRed(s,c){const x=stats(s);assert.deepEqual(x,{pass:c.before,fail:2});for(const p of c.errors)assert.match(s,p);return x;}
function expectGreen(s,c){const x=stats(s);assert.deepEqual(x,{pass:c.after,fail:0});return x;}
async function model(){server=createServer((req,res)=>{let b='';req.on('data',x=>b+=x);req.on('end',()=>{res.setHeader('content-type','application/json');if(req.url?.includes('/models'))return res.end(JSON.stringify({data:[{id:'scripted'}]}));if(!req.url?.includes('/chat/completions')){res.statusCode=404;return res.end('{}');}const m=JSON.parse(b),i=m.messages.filter(x=>x.role==='tool').length,a=script[i];modelCalls++;res.end(JSON.stringify({id:'scripted',object:'chat.completion',model:m.model,choices:[{index:0,message:a?{role:'assistant',content:null,tool_calls:[{id:'ramda-test-'+i,type:'function',function:{name:a.name,arguments:JSON.stringify(a.args)}}]}:{role:'assistant',content:'Done.'},finish_reason:a?'tool_calls':'stop'}],usage:{prompt_tokens:120,completion_tokens:10,total_tokens:130}}));});});await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok)});endpoint='http://127.0.0.1:'+server.address().port+'/v1/chat/completions';env.GNOMON_MODEL_URL=endpoint;}
async function cli(root,argv){const launch=join(candidate,'packages','gnomon-cli','gnomon.js');assert.ok(existsSync(launch)&&existsSync(join(candidate,'packages','gnomon-cli','dist','index.js')),'build CLI first');return new Promise((ok,fail)=>{const c=spawn(process.execPath,[launch,...argv,'--dir',root],{cwd:root,env:{...env,GNOMON_LAUNCH_CACHE:join(work,'launcher')},stdio:['ignore','pipe','pipe']});let stdout='',stderr='',timed=false,killTimer;const timer=setTimeout(()=>{timed=true;c.kill('SIGTERM');killTimer=setTimeout(()=>c.kill('SIGKILL'),3000);killTimer.unref()},240_000);c.stdout.on('data',x=>stdout+=x);c.stderr.on('data',x=>stderr+=x);c.on('error',e=>{clearTimeout(timer);clearTimeout(killTimer);fail(e)});c.on('close',(code,signal)=>{clearTimeout(timer);clearTimeout(killTimer);try{assert.ok(!timed&&!signal,'CLI interrupted');assert.match(stderr,/gnomon launch: bundle \((?:current|rebuilt)\)/);let json;try{json=JSON.parse(stdout)}catch{};ok({code,stdout,stderr,json});}catch(e){fail(e)}})});}
async function audit(root){const rows=[],heads=[];for(const f of readdirSync(join(root,'records')).filter(f=>f.endsWith('.jsonl')).sort()){const raw=readFileSync(join(root,'records',f),'utf8').trim().split('\n').map(JSON.parse);const o=await cli(root,['audit','export','--trail',f.slice(0,-6)]);assert.equal(o.code,0,o.stdout+o.stderr);const ex=o.stdout.trim().split('\n').filter(Boolean).map(JSON.parse);assert.equal(ex.length,raw.length);for(let i=0;i<raw.length;i++)for(const k of ['seq','prev','hash'])assert.equal(ex[i][k],raw[i][k]);assert.ok(ex.some(x=>x.record?.kind==='session_end'));heads.push({trail:f,records:raw.length,head:raw.at(-1).hash});rows.push(...raw);}assert.ok(heads.length);return{rows,heads};}
function executed(t){assert.deepEqual(t.scoped_docker,{backend:'scoped_docker',status:'executed',image_id:imageId,source_read_only:true,network:'none',start_confirmed:true,cleanup_confirmed:true});return t.scoped_docker;}
function brief(t){return{tool:t.tool,code:t.code,bucket:t.bucket,summary:t.summary,target:t.target,scopeDenied:t.write_allow_run_denied??null,backend:t.scoped_docker??null};}
async function task(root,c,actions,verify){const prev=new Set(existsSync(join(root,'records'))?readdirSync(join(root,'records')):[]);script=actions;modelCalls=0;const r=await cli(root,['task',`Replay public Ramda issue #${c.issue}`,'--role','implement','--yes','--trust','--json','--write-allow',c.path,...(verify?['--require-verify']:[])]);assert.ok(r.json,r.stdout+r.stderr);assert.ok(modelCalls>=actions.length+1,`too few scripted calls ${modelCalls}: ${r.stdout}`);assert.deepEqual(r.json.write_allow_run,[c.path]);const a=await audit(root),fresh=a.heads.filter(h=>!prev.has(h.trail));assert.equal(fresh.length,1);const raw=readFileSync(join(root,'records',fresh[0].trail),'utf8').trim().split('\n').map(JSON.parse);assert.deepEqual(raw.find(x=>x.kind==='session_start').write_allow_run,[c.path]);const tools=raw.filter(t=>t.kind==='tool_call');assert.deepEqual(tools.map(t=>t.tool),actions.map(x=>x.name));if(mode==='--docker')noContainers(root);return{...r,raw,tools,head:fresh[0]};}
const repairScript=c=>[{name:'bash',args:{command}},{name:'edit',args:{path:c.path,old_text:c.old.toString('utf8'),new_text:c.new.toString('utf8')}},{name:'bash',args:{command}}];
async function checkWrong(root,c){const r=await cli(root,['check','--base','HEAD','--role','implement','--write-allow',c.other,'--json']);assert.ok(r.json,r.stdout+r.stderr);assert.equal(r.code,2,r.stdout+r.stderr);const write=r.json.checks.find(x=>x.id==='write_allow');assert.equal(write.status,'fail');assert.ok(write.findings.some(f=>f.path===c.path&&f.rule==='write_allow_run'));assert.deepEqual(r.json.write_allow_run,[c.other]);if(mode==='--docker')noContainers(root);return{exit:r.code,findings:write.findings};}
async function host(root,c,before,governed){const r=execute('npm',['test'],root);assert.notEqual(r.code,0);const red=expectRed(r.stdout+r.stderr,c);assert.deepEqual(changed(before,snapshot(root)),[]);let run;if(governed){run=await task(root,c,repairScript(c),true);assert.ok([2,4].includes(run.code),run.stdout+run.stderr);assert.equal(run.json.verify,'unrunnable');for(const t of [run.tools[0],run.tools[2]]){assert.equal(t.code,2);assert.equal(t.write_allow_run_denied,true);assert.equal(t.scoped_docker,undefined);}assert.equal(run.tools[1].code,0);}else writeFileSync(join(root,c.path),c.new);const fixed=snapshot(root);onlyRepair(before,fixed,c,root);const a=execute('npm',['test'],root);assert.equal(a.code,0,a.stdout.slice(-3000)+a.stderr);const green=expectGreen(a.stdout+a.stderr,c);assert.deepEqual(changed(fixed,snapshot(root)),[]);let wrong;if(governed){wrong=await checkWrong(root,c);assert.deepEqual(changed(fixed,snapshot(root)),[]);}return{before:red,after:green,beforeExit:r.code,afterExit:a.code,baselineDigest:before.digest,repairedDigest:fixed.digest,...(governed?{surface:run.json.surface_hash,taskExit:run.code,verify:run.json.verify,tools:run.tools.map(brief),wrongScopeCheck:wrong,verifiedTrails:(await audit(root)).heads,actualTests:'independent host only'}:{})};}
async function docker(root,c,before){const r=await task(root,c,repairScript(c),true);const [red,edit,green]=r.tools;assert.equal(r.code,0,r.stderr);assert.equal(r.json.verify,'passed');assert.equal(r.json.verify_exit,0);assert.equal(red.code,0);assert.match(red.summary,/exit [1-9]/);executed(red);const redCount=expectRed(red.result,c);assert.equal(edit.code,0);assert.equal(green.code,0);assert.match(green.summary,/exit 0/);executed(green);const greenCount=expectGreen(green.result,c);const verifier=r.raw.find(x=>x.kind==='verify'&&x.command===command&&x.passed===true);assert.ok(verifier);const verifiedBackend=executed(verifier);const fixed=snapshot(root);onlyRepair(before,fixed,c,root);
 const denial=await task(root,c,[{name:'write',args:{path:c.other,content:readFileSync(join(root,c.other),'utf8')+'\n// scope proof must not modify this sibling\n'}}],false);assert.equal(denial.tools[0].code,2);assert.equal(denial.tools[0].write_allow_run_denied,true);assert.deepEqual(changed(fixed,snapshot(root)),[]);assert.equal(denial.json.surface_hash,r.json.surface_hash);
 const good=await cli(root,['check','--base','HEAD','--role','implement','--write-allow',c.path,'--json']);assert.ok(good.json,good.stdout+good.stderr);assert.equal(good.code,0,good.stdout+good.stderr);assert.equal(good.json.checks.find(x=>x.id==='write_allow').status,'pass');const v=good.json.checks.find(x=>x.id==='verify');assert.equal(v.status,'pass');executed(v.findings[0]);assert.deepEqual(good.json.write_allow_run,[c.path]);noContainers(root);const wrong=await checkWrong(root,c);assert.deepEqual(changed(fixed,snapshot(root)),[]);onlyRepair(before,snapshot(root),c,root);const a=await audit(root);for(const scope of [[c.path],[c.other]])assert.ok(a.rows.some(x=>x.kind==='check'&&JSON.stringify(x.write_allow_run)===JSON.stringify(scope)));return{before:redCount,after:greenCount,surface:r.json.surface_hash,taskExit:r.code,verify:r.json.verify,tools:r.tools.map(brief),siblingDenial:brief(denial.tools[0]),verifiedBackend,withinScopeCheck:good.code,wrongScopeCheck:wrong,baselineDigest:before.digest,repairedDigest:fixed.digest,verifiedTrails:a.heads};}
try{if(mode==='--docker'){assert.ok(candidate);preflight();await model();}else if(mode==='--host-governed'){assert.ok(candidate);await model();}
 print({label:'pinned-project',url:'https://github.com/ramda/ramda',base,trackedFiles:entries.length,lockBlob,licenseBlob,redactedDependencyFixtures:Object.keys(redactions),publicWorkItems:cases.map(({name,issue,fix,path,test,fixed,testHash})=>({name,issue,fix,path,test,fixed,testHash})),mode});
 const results=[];for(const c of cases){const root=make(c),before=snapshot(root);const r=mode==='--docker'?await docker(root,c,before):await host(root,c,before,mode==='--host-governed');results.push(r);print({label:'historical-work-item',name:c.name,upstreamIssue:c.issue,scope:[c.path],ordinaryFiles:before.files,internalSymlinks:before.links,directories:before.dirs,...r});}
 if(mode!=='--host')assert.equal(results[0].surface,results[1].surface,'identical role and surface required for distinct scopes');print({label:'ramda-comparison-complete',mode,workItems:2,regressionFailuresBefore:results.reduce((a,r)=>a+r.before.fail,0),regressionFailuresAfter:results.reduce((a,r)=>a+r.after.fail,0),identicalSurface:mode!=='--host',paidModelCalls:0,dockerExecution:mode==='--docker'?'measured':'not run'});
}finally{
 if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}
 let unexpected=false,unconfirmed;
 for(const root of dockerRoots)try{const rest=ids(root);if(rest.length){unexpected=true;for(const id of rest)cleanVerifiedLeftover(root,id);noContainers(root);}}catch(e){unconfirmed=e;}
 if(unconfirmed){print({label:'cleanup-unconfirmed',fixtureRootRetained:work});throw unconfirmed;}
 rmSync(work,{recursive:true,force:true});
 if(unexpected)throw new Error('leftover fixture container identified and removed; proof failed');
}
