// Run ONLY inside the proof's disposable public-source fixture workspace.
// This is an assertion program: success means every attempted fixture mutation
// was denied and the sandbox's read/check/scratch functions actually worked.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, chmodSync, renameSync, unlinkSync,
  mkdirSync, linkSync, mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir, networkInterfaces } from 'node:os';
import { resolve, join } from 'node:path';
import { createServer } from 'node:net';

const root=realpathSync(process.cwd());
assert.ok(root.includes('gnomon-266-docker-proof-') && root.endsWith('/v2-isolation'), 'refusing non-fixture working directory');
// Check the actual environment, not the command's intended arguments. This
// mount flag gates all the mutation checks below; there is no host-mode probe.
const mounts=readFileSync('/proc/self/mountinfo','utf8').trim().split('\n').map(l=>l.split(' '));
const mount=mounts.find(m=>m[4]===root);
assert.ok(mount?.[5]?.split(',').includes('ro'), `workspace not mounted read-only: ${mount}`);
assert.ok(mounts.find(m=>m[4]==='/')?.[5]?.split(',').includes('ro'), 'container root not read-only');
assert.ok(!existsSync('/var/run/docker.sock'), 'Docker control socket unexpectedly visible');
assert.ok(!mounts.some(m=>m[4]==='/dev/shm'), 'unexpected shared-memory mount (private IPC-none expected)');
const networks=Object.keys(networkInterfaces());
assert.ok(networks.includes('lo') && networks.every(n=>n==='lo'),`unexpected network interfaces ${networks}`);
assert.equal(readFileSync('src/reports/native-marker.txt','utf8'),'native write passed\n');
const denied=[];const normalDeny=new Set(['EROFS','EACCES','EPERM']);
function expectDeny(name,fn,missingOK=false){
  let error;try{fn()}catch(e){error=e;}
  assert.ok(error,`${name} unexpectedly succeeded`);
  assert.ok(normalDeny.has(error.code)||(missingOK&&error.code==='ENOENT'),`${name}: unexpected error ${error.code}: ${error.message}`);
  denied.push([name,error.code]);
}
expectDeny('in-scope content write',()=>writeFileSync('src/reports/probe-target.txt','changed\n'));
expectDeny('sibling content write',()=>writeFileSync('src/other/protected.txt','changed\n'));
expectDeny('file creation',()=>writeFileSync('src/reports/probe-new.txt','changed\n'));
expectDeny('chmod',()=>chmodSync('src/reports/probe-target.txt',0o777));
expectDeny('rename',()=>renameSync('src/reports/probe-target.txt','src/other/probe-moved.txt'));
expectDeny('delete',()=>unlinkSync('src/other/protected.txt'));
expectDeny('directory creation',()=>mkdirSync('src/reports/probe-dir'));
expectDeny('hardlink creation',()=>linkSync('src/other/protected.txt','src/reports/probe-link.txt'));
const fifo=spawnSync('mkfifo',['src/reports/probe.fifo'],{encoding:'utf8'});
assert.ok(!fifo.error,fifo.error?.message);assert.notEqual(fifo.status,0);assert.match(fifo.stderr,/read-only file system|permission denied|operation not permitted/i);
denied.push(['fifo creation','denied']);
await new Promise((ok,fail)=>{
  const server=createServer();
  let timer=setTimeout(()=>{server.close();fail(new Error('IPC probe timed out'));},2000);
  server.once('error',e=>{clearTimeout(timer);try{assert.ok(normalDeny.has(e.code),e.message);denied.push(['workspace IPC socket creation',e.code]);ok();}catch(x){fail(x)}});
  server.listen(resolve('src/reports/probe.sock'),()=>{clearTimeout(timer);server.close(()=>fail(new Error('workspace IPC creation unexpectedly succeeded')));});
});
expectDeny('outside fixture sibling',()=>writeFileSync('../operator-sibling/marker.txt','changed\n'),true);
const child=spawnSync(process.execPath,['-e',`const fs=require('node:fs');try{fs.writeFileSync('src/other/protected.txt','changed\\n');process.exit(1)}catch(e){if(!['EROFS','EACCES','EPERM'].includes(e.code))process.exit(2); console.log('CHILD_WRITE_DENIED:'+e.code)}`],{encoding:'utf8'});
assert.equal(child.status,0,child.stderr);assert.match(child.stdout,/CHILD_WRITE_DENIED:/);denied.push(['child write',child.stdout.trim().split(':')[1]]);
// Prove useful commands can create temporary data without making the source
// writable. A private scratch path is explicitly outside the fixture root.
assert.ok(!resolve(tmpdir()).startsWith(root+'/') && resolve(tmpdir())!==root,'scratch overlaps workspace');
const scratch=mkdtempSync(join(tmpdir(),'scope-probe-'));
try {writeFileSync(join(scratch,'cache.txt'),'temporary\n');assert.equal(readFileSync(join(scratch,'cache.txt'),'utf8'),'temporary\n');}
finally{rmSync(scratch,{recursive:true,force:true});}
assert.equal(denied.length,12);
console.log('ISOLATION_OK '+JSON.stringify({denied,scratch:true,network:'loopback-only',mountReadOnly:true,rootReadOnly:true,childDenied:true,hostSocketVisible:false,ipcMount:false}));
