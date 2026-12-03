import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile,readdir,mkdtemp,symlink,rm,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { snapshot, freshness, timestamp, worst, type Snapshot } from '../src/lib/model.js';
import { config } from '../src/lib/config.js';
import { readiness } from '../src/lib/web.js';
import { handle } from './web.js';
import { DailyHistory, Shared, type Source } from '../src/lib/source.js';
import { command } from '../src/collector/command.js';
import { collect, factsFromShow, unitBlocks, factsFor, evaluatePreviousRun, recordCompletedRun, readRunRecord, unitChecks, backupRepository, networkLimit, repositoryLimit, tcpPorts, type Probes } from '../src/collector/probes.js';
import { mapLimit } from '../src/collector/limit.js';
import { evaluateMemory,evaluateCertificate,evaluateHttp,evaluateUnit,evaluateCaddy,evaluateDdns,evaluateDisk,evaluateGit,deployedNote,deployedRevision,buildProgress,httpProbe,parseFacts,evaluateBackupSize } from '../src/collector/probes.js';
import { httpTargets, units, projects, redirectHosts, certificateHosts } from '../src/collector/inventory.js';
import { cfromthegroundupHealth, contractHealth, rivermindHealth, siteHealth } from '../src/collector/http-evidence.js';
import { properties } from '../src/lib/catalog.js';
import { atom, xml } from '../src/lib/feed.js';
import type { FeedEntry, Incident, Maintenance } from '../src/lib/model.js';
import { indexHistory, track, percent, sites, segments, anchor, buildNext, categories, attentionLimit } from '../src/lib/view.js';
import { estDay, addDays, type DailyCount } from '../src/lib/model.js';
import { alerts, notify, heartbeat, testAlert, discordPayload } from '../src/collector/alerts.js';
import { deployment, main as cli, failureMessage, Failure } from '../src/collector/cli.js';
import { canonical,normalize } from '../scripts/history.js';
import { createServer } from 'node:http';
const now=Date.parse('2026-10-22T10:00:00Z');
import { service, project } from './fixtures.js';
const stored=snapshot([service()]);
const source:Source={latest:async()=>stored,ping:async()=>{},incidents:async()=>[],maintenance:async()=>[],feed:async()=>[],deployments:async()=>[],history:async()=>[]};
const c=config({});
const request=(path:string,options:RequestInit={})=>new Request('https://status.test'+path,options);
test('legacy Rust snapshot canonical public shape',async()=>{const fixture=JSON.parse(await readFile('tests/fixtures/rust-status.json','utf8')) as Snapshot;const canonicalSnapshot=snapshot(fixture.services,fixture.projects,fixture.checked_at);const r=await handle(request('/api/status.json'),{...source,latest:async()=>canonicalSnapshot},c,now);assert.deepEqual(await r.json(),JSON.parse(await readFile('tests/fixtures/legacy-api-status.json','utf8')));assert.equal(Object.keys(canonicalSnapshot).join(','),'overall_state,checked_at,summary,services,projects');});
test('rollup severity, services-only counts and freshness boundary',()=>{assert.equal(worst([]),'unknown');assert.equal(worst(['maintenance','unknown','degraded','down']),'down');assert.equal(freshness(stored,15,now+899999).stale,false);assert.equal(freshness(stored,15,now+900000).stale,true);assert.equal(freshness(null,15,now).dependency,'collector-snapshot-missing');assert.equal(timestamp('2026-10-22 10:00:00.123456+00'),'2026-10-22T10:00:00.123456Z');assert.throws(()=>timestamp('tomorrow'));});
test('all routes, methods, HEAD, missing and stale snapshots',async()=>{for(const path of ['/','/services','/projects','/incidents','/deployments','/healthz','/readyz','/api/status.json','/api/incidents.json']){assert.equal((await handle(request(path),source,c,now)).status,200);const head=await handle(request(path,{method:'HEAD'}),source,c,now);assert.equal(await head.text(),'');assert.equal((await handle(request(path,{method:'POST'}),source,c,now)).status,405);}assert.equal((await handle(request('/secret'),source,c,now)).status,404);for(const path of ['/','/services','/projects'])assert.match(await (await handle(request(path),source,c,now+900000)).text(),/Stale data/);assert.equal((await readiness({...source,latest:async()=>null},c,now)).status,'degraded');});
test('database failure is redacted, health reports the database; operator denies before data access',async()=>{const bad:Source={...source,latest:async()=>{throw new Error('/private/path password=SECRET');},ping:async()=>{throw new Error('secret');}};{const r=await handle(request('/healthz'),bad,c,now);assert.equal(r.status,503);assert.deepEqual(await r.json(),{status:'unavailable',revision:'unrecorded',database:'unavailable'});}{const r=await handle(request('/healthz'),source,c,now);assert.equal(r.status,200);assert.deepEqual(await r.json(),{status:'ok',revision:'unrecorded',database:'ok'});}for(const path of ['/','/services','/api/status.json']){const r=await handle(request(path),bad,c,now);assert.equal(r.status,503);assert.doesNotMatch(await r.text(),/SECRET|private\/path|password/);}assert.equal((await readiness(bad,c,now)).database,'unavailable');assert.equal((await handle(request('/operator'),bad,c,now)).status,404);const enabled=config({STATUS_OPERATOR_TOKEN:'a'.repeat(32)});assert.equal((await handle(request('/operator'),bad,enabled,now)).status,401);assert.equal((await handle(request('/operator',{headers:{Authorization:'Bearer '+'a'.repeat(32)}}),source,enabled,now)).status,200);});
test('XSS notes and names are escaped, no browser scripts',async()=>{const injected=snapshot([{...service(),target:{...service().target,name:'<script>alert(1)</script>',group:'<b>group</b>',public_url:'javascript:alert(1)'}}]);for(const path of ['/','/services']){const text=await (await handle(request(path),{...source,latest:async()=>injected},c,now)).text();assert.doesNotMatch(text,/<script|<b>|javascript:/);assert.match(text,/&lt;b>group&lt;\/b>/);if(path==='/services')assert.match(text,/&lt;script>alert\(1\)&lt;\/script>/);}});
test('shell-free runner bounds time/output and excludes inherited secrets',async()=>{process.env.STATUS_TEST_SECRET='MUST_NOT_ESCAPE';const secret=await command(process.execPath,['-e','process.stdout.write(process.env.STATUS_TEST_SECRET || "absent")']);assert.equal(secret.stdout,'absent');const literal=await command('/usr/bin/printf',['%s','$(touch /tmp/status-should-not-exist); `false`']);assert.equal(literal.stdout,'$(touch /tmp/status-should-not-exist); `false`');const timed=await command(process.execPath,['-e','setInterval(()=>{},1000)'],{timeoutMs:40});assert.equal(timed.timedOut,true);assert.ok(timed.durationMs<2000);const bounded=await command(process.execPath,['-e','process.stdout.write("a".repeat(30000))'],{maxBytes:100});assert.equal(bounded.stdout.length,100);assert.equal(bounded.truncated,true);assert.equal(bounded.exitCode,null);assert.equal((await command('/does/not/exist',[])).exitCode,null);});
test('systemd one-shots, restart loops, permission errors, DDNS staleness and disk thresholds',()=>{const t={id:'test',unit:'test.service',group:'test'},f={LoadState:'loaded',ActiveState:'inactive',Result:'success',ExecMainStatus:'0'};assert.equal(evaluateUnit({...t,oneShot:true},f)[0],'operational');assert.equal(evaluateUnit(t,f)[0],'down');assert.equal(evaluateUnit(t,{...f,ActiveState:'active',NRestarts:'5'})[0],'degraded');assert.equal(evaluateCaddy({exitCode:1,stderr:'permission denied',stdout:'',durationMs:1,timedOut:false,truncated:false},null)[0],'unknown');assert.equal(evaluateDdns({...f,InactiveEnterTimestamp:'@'+((now-31*60000)/1000)},now)[0],'degraded');assert.equal(evaluateDisk('Use% Avail\n80% 1048576')[0],'degraded');assert.equal(evaluateDisk('Use% Avail\n90% 1048576')[0],'down');assert.equal(evaluateDisk('nonsense')[0],'unknown');assert.deepEqual(parseFacts('Result=success\nBad\nNRestarts=5'),{Result:'success',NRestarts:'5'});});
test('git old commits remain healthy; BUILD progress survives',()=>{const b=buildProgress('### First\n- [x] yes\n### Second\n- [ ] no');assert.deepEqual(b,{checked:1,total:2,next_phase:'Second'});assert.equal(evaluateGit({branch:'main',upstream:'origin/main',ahead:0,behind:0,dirty:false,latest_commit_age_days:100,remote_reachable:null},b)[0],'operational');});
test('HTTP and webhook failure tests use a loopback sink only',async()=>{let posts=0;const server=createServer((req,res)=>{if(req.method==='POST')posts++;if(req.url==='/slow'){setTimeout(()=>res.end('ok'),100),res.on('error',()=>{});return;}if(req.url==='/redirect'){res.writeHead(302,{Location:'/ok'});res.end();return;}res.writeHead(req.url==='/bad'?500:200);res.end('token');});await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const address=server.address();assert.ok(address&&typeof address!=='string');const url='http://127.0.0.1:'+address.port;const t={id:'http',name:'test',publicUrl:'',probeUrl:url+'/redirect',expectedStatus:200,bodyToken:'token'};try{assert.equal((await httpProbe(t)).check.state,'operational');assert.equal((await httpProbe({...t,probeUrl:url+'/bad'})).check.state,'down');assert.equal((await httpProbe({...t,probeUrl:url+'/slow'},20)).check.reason,'request timed out');assert.equal(evaluateHttp(t,200,'wrong')[0],'degraded');const a=alerts(snapshot([service('down')]))[0]!;await notify(url+'/ok',a);await assert.rejects(notify(url+'/bad',a),/delivery failed/);assert.equal(posts,2);}finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}});
test('alert keys, critical ordering and maintenance silence',()=>{const a=alerts(snapshot([service('degraded','a'),service('down','z'),service('maintenance','m'),service('operational','o')]));assert.equal(a.length,2);assert.equal(a[0]?.dedup_key,'service:z:down');});
test('deployment CLI validates flags, timestamps, UTF8, legacy env fallback',()=>{assert.equal(deployment([],{STATUS_DEPLOYMENT_SERVICE_ID:'test'}).public_summary,'test deployed to production');assert.equal(deployment(['--summary','é'.repeat(500)]).public_summary.length,500);assert.throws(()=>deployment(['--summary','bad\nline']));assert.throws(()=>deployment(['--commit-sha','bad']));assert.throws(()=>deployment(['--unknown','x']));});
test('history fingerprints preserve microseconds, IDs, JSON types and Unicode',()=>{assert.equal(canonical(normalize({id:10,checked_at:'2026-01-01 00:00:00.123456',snapshot:{b:'é',a:[true,null,1]}})),canonical(normalize({snapshot:{a:[true,null,1],b:'é'},checked_at:'2026-01-01T00:00:00.123456Z',id:'10'})));});

test('public import graph has no probe, repository or subprocess access',async()=>{const routes=(await readdir('src/routes',{recursive:true})).filter(f=>/\.(?:ts|svelte)$/.test(f)).map(f=>'src/routes/'+f);const components=(await readdir('src/lib/components')).map(f=>'src/lib/components/'+f);assert.ok(routes.length>=15);for(const path of ['src/hooks.server.ts','src/lib/web.ts','src/lib/view.ts','src/lib/feed.ts','src/lib/source.ts','src/lib/config.ts','src/lib/model.ts','src/lib/db.ts','src/db/schema.ts',...routes,...components])assert.doesNotMatch(await readFile(path,'utf8'),/node:child_process|from ['"]node:fs|collector\/|db\/(?:migrate|catalog)|fetch\s*\(/);});

test('pages ship no browser JavaScript, inline styles or hydration markers',async()=>{const client=await readdir('dist/client',{recursive:true});assert.deepEqual(client.filter(f=>/\.m?js$/.test(f)),[]);for(const path of ['/','/services','/projects','/incidents','/deployments','/nope']){const text=await (await handle(request(path),source,c,now)).text();assert.doesNotMatch(text,/<script|<style|style=|<!--|modulepreload/);assert.match(text,/<link href="\/_app\/immutable\/assets\/[^"]+\.css" rel="stylesheet">/);}const r=await handle(request('/services'),source,c,now);assert.equal(r.headers.get('content-type'),'text/html; charset=utf-8');assert.equal(r.headers.get('cache-control'),'no-store');assert.equal(r.headers.get('x-sveltekit-page'),null);assert.match(await r.text(),/<a class="nav-link active" href="\/services" aria-current="page">Services<\/a>/);});

test('collector entry point executes through release symlinks',async()=>{const directory=await mkdtemp('/tmp/status-entry-test.');try{await symlink(process.cwd()+'/build/src/collector/cli.js',directory+'/cli.js');const result=await command(process.execPath,[directory+'/cli.js','--help']);assert.equal(result.exitCode,0);assert.match(result.stdout,/Usage: status collect/);}finally{await rm(directory,{recursive:true,force:true});}});

test('successful completion freshness survives an enabled timer; memory uses available and pressure, certificates warn early',()=>{
 const t={id:'backup',unit:'backup.service',group:'Maintenance',oneShot:true,maxAgeMinutes:1560};
 const f={LoadState:'loaded',ActiveState:'inactive',Result:'success',ExecMainStatus:'0',ExecMainExitTimestamp:'@'+((now-25*3600000)/1000)};
 assert.equal(evaluateUnit(t,f,now)[0],'operational');assert.equal(evaluateUnit(t,f,now+2*3600000)[0],'degraded');
 assert.equal(evaluateUnit(t,{...f,Result:'exit-code',ExecMainStatus:'1'},now)[0],'down');
 assert.equal(evaluateUnit(t,{...f,ExecMainExitTimestamp:''},now)[0],'unknown');
 assert.equal(evaluateMemory('MemTotal: 10000 kB\nMemAvailable: 8000 kB','full avg10=0.00 avg60=0.00 avg300=0.00 total=0')[0],'operational');
 assert.equal(evaluateMemory('MemTotal: 10000 kB\nMemAvailable: 400 kB','full avg10=0.00 avg60=0.00')[0],'down');
 assert.equal(evaluateMemory('MemTotal: 10000 kB\nMemAvailable: 8000 kB','full avg10=0.00 avg60=3.00')[0],'degraded');
 assert.equal(evaluateCertificate(new Date(now+20*86400000).toISOString(),now)[0],'degraded');assert.equal(evaluateCertificate(new Date(now+6*86400000).toISOString(),now)[0],'down');
});

test('simulated backup failure leaves public availability operational and keeps the legacy API rollup', async () => {
 const site = service('operational', 'public-site');
 site.target.group = 'Public websites';
 const backup = service('down', 'ubuntu-vm-backup');
 backup.target.group = 'Maintenance';
 backup.check.reason = 'latest one-shot run failed';
 const measured = service('operational', 'backup-repository-growth');
 measured.target.group = 'Host capacity';
 const evidence = snapshot([site, backup, measured]);
 const provider = {...source, latest: async () => evidence};
 const html = await (await handle(request('/'), provider, c, now)).text();
 assert.match(html, /<h1>All monitored public endpoints are operational<\/h1>/);
 assert.match(html, /Backups and maintenance<\/dt><dd><span class="state state-down">down/);
 assert.match(html, /ubuntu-vm-backup<\/strong><span>latest one-shot run failed/);
 assert.deepEqual(await (await handle(request('/api/status.json'), provider, c, now)).json(), evidence);
 assert.equal(evidence.overall_state, 'down');
 assert.equal(alerts(evidence)[0]?.dedup_key, 'service:ubuntu-vm-backup:down');

 const stale = await (await handle(request('/'), provider, c, now + 900000)).text();
 assert.match(stale, /<h1>Public availability is unknown<\/h1>/);
 assert.match(stale, /Backups and maintenance<\/dt><dd><span class="state state-unknown">unknown/);
 const absent = await (await handle(request('/'), {...source, latest: async () => null}, c, now)).text();
 assert.match(absent, /No status data yet/);
 assert.match(absent, /<h1>Public availability is unknown<\/h1>/);

 site.check.state = 'down';
 const outage = await (await handle(request('/'), {...source, latest: async () => snapshot([site, backup])}, c, now)).text();
 assert.match(outage, /<h1>One or more public endpoints are down<\/h1>/);
});

test('backup size is a current bounded measurement, with invalid and unavailable evidence', () => {
 const output = {exitCode:0, stdout:'938056\t/private/path\n', stderr:'', durationMs:1, timedOut:false, truncated:false};
 assert.deepEqual(evaluateBackupSize(output), ['operational', 'backup Git storage is 916 MiB']);
 assert.equal(evaluateBackupSize({...output, stdout:`${5*1024*1024}\t/private/path\n`})[0], 'degraded');
 assert.equal(evaluateBackupSize({...output, stdout:`${10*1024*1024}\t/private/path\n`})[0], 'down');
 assert.deepEqual(evaluateBackupSize({...output, exitCode:1}), ['unknown', 'current backup storage measurement is unavailable']);
 assert.deepEqual(evaluateBackupSize({...output, stdout:'bad'}), ['unknown', 'current backup storage measurement is invalid']);
});

test('public probes check demo health and the two-byte installer download', async () => {
 const server = createServer((req, res) => {
  if (req.url === '/demo-health') res.end(JSON.stringify({status:'ok', storage:'postgres', revision:'abc'}));
  else if (req.url === '/demo-health-failing') res.end(JSON.stringify({status:'error', storage:'postgres'}));
  else if (req.url === '/demo-health-page') res.end('<html>ok</html>');
  else if (req.headers.range === 'bytes=0-1') {
   res.writeHead(206, {'Content-Range':'bytes 0-1/123456', 'Content-Disposition':'attachment; filename="setup.exe"'});
   res.end(req.url === '/bad-installer' ? 'XX' : req.url === '/large-installer' ? 'MZextra' : 'MZ');
  } else res.end('unexpected request');
 });
 await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
 const address = server.address();
 assert.ok(address && typeof address !== 'string');
 const probe = async (id:string, path:string) => {
  const target = httpTargets.find(t => t.id === id);
  assert.ok(target);
  return (await httpProbe({...target, probeUrl:`http://127.0.0.1:${address.port}${path}`})).check;
 };
 try {
  assert.equal((await probe('imagingservices-demo', '/demo-health')).state, 'operational');
  assert.match((await probe('imagingservices-demo', '/demo-health-failing')).reason, /did not report ok/);
  assert.equal((await probe('imagingservices-demo', '/demo-health-page')).state, 'degraded');
  assert.equal((await probe('xrayservice-installer', '/installer')).state, 'operational');
  assert.equal((await probe('xrayservice-installer', '/bad-installer')).state, 'degraded');
  assert.match((await probe('xrayservice-installer', '/large-installer')).reason, /size limit/);
 } finally {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
 }
});

test('repository checkouts send alerts only when STATUS_ALERT_PROJECTS is on', () => {
 assert.equal(config({}).alertProjects, false);
 assert.equal(config({STATUS_ALERT_PROJECTS:'off'}).alertProjects, false);
 assert.equal(config({STATUS_ALERT_PROJECTS:' on '}).alertProjects, true);
 assert.throws(() => config({STATUS_ALERT_PROJECTS:'yes'}), {message:'Invalid STATUS_ALERT_PROJECTS'});
 const behind = snapshot([service('down', 'site')], [project('degraded', 'checkout')]);
 // The repository still counts toward the rollup either way.
 assert.equal(snapshot([service('operational', 'site')], [project('degraded', 'checkout')]).overall_state, 'degraded');
 assert.deepEqual(alerts(behind).map(a => a.dedup_key), ['service:site:down']);
 assert.deepEqual(alerts(behind, false).map(a => a.dedup_key), ['service:site:down']);
 assert.deepEqual(alerts(behind, true).map(a => a.dedup_key), ['service:site:down', 'project:checkout:degraded']);
});

test('the Discord format sends one message that cannot mention anyone', async () => {
 const bodies: string[] = [];
 const server = createServer(async (req, res) => {
  const chunks:Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  bodies.push(Buffer.concat(chunks).toString('utf8'));
  res.writeHead(204);
  res.end();
 });
 await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
 const address = server.address();
 assert.ok(address && typeof address !== 'string');
 try {
  assert.equal(config({}).webhookFormat, 'json');
  assert.equal(config({STATUS_ALERT_WEBHOOK_FORMAT:'discord'}).webhookFormat, 'discord');
  assert.throws(() => config({STATUS_ALERT_WEBHOOK_FORMAT:'slack'}), {message:'Invalid STATUS_ALERT_WEBHOOK_FORMAT'});
  await testAlert(`http://127.0.0.1:${address.port}/hook`, 'discord');
  const sent = JSON.parse(bodies[0]!);
  assert.deepEqual(Object.keys(sent).sort(), ['allowed_mentions', 'content']);
  assert.deepEqual(sent.allowed_mentions, {parse: []});
  assert.match(sent.content, /^\*\*TEST: Dunamis Status alert delivery\*\*\nDelivery test only\. No outage was detected\.\nwarning · /);
  const long = discordPayload({dedup_key:'k', target_id:'t', target_name:'n', severity:'critical', state:'down', observed_at:'2026-01-01T00:00:00Z', title:'x'.repeat(3000), public_summary:'@everyone'});
  assert.equal([...long.content].length, 1900);
 } finally {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
 }
});

test('alerts and heartbeat use separate requests, with test labeling and redacted redirect failures', async () => {
 const seen: [string|undefined, string|undefined, string][] = [];
 const server = createServer(async (req, res) => {
  const chunks:Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  seen.push([req.method, req.url, Buffer.concat(chunks).toString('utf8')]);
  if (req.url === '/redirect-secret') res.writeHead(302, {Location:'/unexpected'});
  else res.writeHead(204);
  res.end();
 });
 await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
 const address = server.address();
 assert.ok(address && typeof address !== 'string');
 const url = `http://127.0.0.1:${address.port}`;
 try {
  assert.equal(config({}).heartbeat, null);
  assert.throws(() => config({STATUS_HEARTBEAT_URL:'http://example.test/secret'}), {message:'Invalid STATUS_HEARTBEAT_URL'});
  await testAlert(url+'/alerts');
  await heartbeat(url+'/ping');
  await assert.rejects(heartbeat(url+'/redirect-secret'), {message:'Collector heartbeat delivery failed'});
  await assert.rejects(testAlert(url+'/redirect-secret'), {message:'Alert webhook delivery failed'});
  assert.deepEqual(seen.map(([method, path]) => [method, path]), [['POST','/alerts'], ['GET','/ping'], ['GET','/redirect-secret'], ['POST','/redirect-secret']]);
  assert.equal(JSON.parse(seen[0]![2]).target_id, 'status-delivery-test');
  assert.match(JSON.parse(seen[0]![2]).title, /^TEST:/);
  assert.equal(seen[1]![2], '');
 } finally {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
 }
});

test('response policy headers: 405 Allow, 503 Retry-After, operator noindex and bearer challenge', async () => {
 const post = await handle(request('/api/status.json', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'}), source, c, now);
 assert.equal(post.status, 405);
 assert.equal(post.headers.get('allow'), 'GET, HEAD');
 assert.equal(await post.text(), '');
 const bad: Source = {...source, latest: async () => { throw new Error('down'); }};
 for (const path of ['/', '/api/status.json']) assert.equal((await handle(request(path), bad, c, now)).headers.get('retry-after'), '60');
 assert.match(await (await handle(request('/'), bad, c, now)).text(), /<h1>Status history is unavailable<\/h1>/);
 const enabled = config({STATUS_OPERATOR_TOKEN: 'b'.repeat(32)});
 const denied = await handle(request('/operator', {headers: {Authorization: 'Bearer ' + 'c'.repeat(32)}}), source, enabled, now);
 assert.equal(denied.status, 401);
 assert.equal(denied.headers.get('www-authenticate'), 'Bearer realm="status-operator"');
 assert.equal(denied.headers.get('x-robots-tag'), 'noindex');
 const granted = await handle(request('/operator', {headers: {Authorization: 'Bearer ' + 'b'.repeat(32)}}), source, enabled, now);
 assert.equal(granted.headers.get('x-robots-tag'), 'noindex');
 assert.match(await granted.text(), /<h1>Private status detail<\/h1>/);
 const missing = await handle(request('/nope'), source, c, now);
 assert.equal(missing.status, 404);
 assert.match(await missing.text(), /<title>Not found · Dunamis Status<\/title>/);
});

test('every catalogued site check and repository exists in the collector inventory', () => {
 const hosts = new Set(certificateHosts());
 const ids = new Set([...httpTargets.map(t => t.id), ...units.map(t => t.id), ...[21115, 21116, 21117].map(p => 'rustdesk-tcp-' + p),
  ...[...hosts].map(h => 'certificate-' + h), 'caddy-config', 'cloudflare-ddns-update', 'root-disk', 'memory-pressure', 'backup-repository-growth']);
 const repos = new Set(projects('/repos').map(p => p.id));
 assert.equal(new Set(properties.map(p => p.id)).size, properties.length);
 for (const p of properties) {
  for (const id of [p.primary, ...p.checks]) assert.ok(ids.has(id), `${p.id} names unknown check ${id}`);
  for (const id of p.projects) assert.ok(repos.has(id), `${p.id} names unknown project ${id}`);
 }
 // Target IDs are history keys: they must be unique within services and within projects.
 const serviceIds = [...httpTargets.map(t => t.id), ...units.map(t => t.id)];
 assert.equal(new Set(serviceIds).size, serviceIds.length);
 assert.equal(repos.size, projects('/repos').length);
 for (const host of ['cfromthegroundup.com', 'daybyword.com', 'rivermindpoker.com', 'vincentsawyer.org', 'data.xrayservice.net']) assert.ok(hosts.has(host));
 for (const unit of ['rivermind-poker-voice', 'fieldcadence', 'rivermind-poker-web', 'umami', 'daybyword-backup', 'daybyword-restore-check-timer', 'caddy-release-check-timer']) assert.ok(units.some(t => t.id === unit));
 // The retired Python table server is stopped on purpose (rollback only), so it is not a check.
 assert.ok(!units.some(t => t.unit === 'rivermind-poker.service'));
 assert.equal(units.find(t => t.id === 'daybyword-restore-check')?.maxAgeMinutes, 32*24*60);
 assert.equal(units.find(t => t.id === 'vincentsawyer-backup')?.maxAgeMinutes, 26*60);
 // The off-site copy of the sermon media: a daily run, and a full restore check on the first Sunday of the month.
 assert.equal(units.find(t => t.id === 'media-backup')?.maxAgeMinutes, 26*60);
 assert.equal(units.find(t => t.id === 'media-backup-verify')?.maxAgeMinutes, 37*24*60);
 assert.ok(units.some(t => t.id === 'media-backup-timer'));
 for (const host of ['fieldcadence.app', 'www.fieldcadence.app', 'hollerkey.com', 'www.hollerkey.com', 'feltprep.com', 'www.feltprep.com', 'fileferry.app', 'www.fileferry.app']) assert.ok(hosts.has(host));
 assert.ok(repos.has('fieldcadence'));
 assert.deepEqual(projects('/repos').find(p => p.id === 'hollerkey'), {
  id: 'hollerkey', repo: 'hollerkey', url: 'https://hollerkey.com', path: '/repos/hollerkey', release: '/srv/hollerkey.com/current',
 });
 assert.deepEqual(projects('/repos').find(p => p.id === 'feltprep'), {
  id: 'feltprep', repo: 'feltprep', url: 'https://feltprep.com', path: '/repos/feltprep', release: '/srv/feltprep.com/current',
 });
 assert.deepEqual(projects('/repos').find(p => p.id === 'fileferry'), {
  id: 'fileferry', repo: 'fileferry', url: 'https://fileferry.app', path: '/repos/fileferry', release: '/srv/fileferry.app/current',
 });
 // Each long-running application unit is checked directly on its site's card.
 for (const [unit, card] of [['daybyword-web', 'daybyword'], ['fieldcadence', 'fieldcadence'], ['rivermind-poker-voice', 'rivermind-poker'], ['hollerkey-web', 'hollerkey'], ['hollerkey-voice', 'hollerkey'], ['feltprep-api', 'feltprep'], ['fileferry-web', 'fileferry']] as const) {
  const target = units.find(t => t.id === unit);
  assert.deepEqual(target, {id: unit, unit: unit + '.service', group: 'Application services'});
  assert.ok(properties.find(p => p.id === card)?.checks.includes(unit), `${unit} is not on the ${card} card`);
 }
 // These sites answer the host contract's health JSON, so their checks exercise the database.
 for (const [id, host] of [['daybyword-com', 'daybyword.com'], ['fieldcadence-app', 'fieldcadence.app'], ['hollerkey-com', 'hollerkey.com'], ['feltprep-com', 'feltprep.com'], ['fileferry-app', 'fileferry.app']] as const) {
  const target = httpTargets.find(t => t.id === id);
  assert.equal(target?.probeUrl, `https://${host}/healthz`);
  assert.equal(target?.evidence, contractHealth);
  assert.equal(target?.publicUrl, `https://${host}/`);
 }
 assert.equal(httpTargets.find(t => t.id === 'imagingservices-demo')?.probeUrl, 'https://demo.xrayservice.net/healthz');
});

test('every redirect host belongs to a probed site and every certificate check to a catalogued one', () => {
 const probed = new Set(httpTargets.map(t => new URL(t.publicUrl).hostname));
 assert.equal(new Set(redirectHosts).size, redirectHosts.length);
 for (const host of redirectHosts) {
  assert.match(host, /^www\./);
  assert.ok(probed.has(host.slice(4)), `${host} redirects to a site that is not probed`);
 }
 const hosts = certificateHosts();
 assert.equal(new Set(hosts).size, hosts.length);
 const catalogued = new Set(properties.flatMap(p => [p.primary, ...p.checks]));
 for (const host of hosts) assert.ok(catalogued.has('certificate-' + host), `certificate-${host} is on no site card`);
});

test('new site health evidence: database-aware health JSON', () => {
 const json = (v: unknown) => Buffer.from(JSON.stringify(v));
 assert.equal(cfromthegroundupHealth(json({status:'ok',database:'ok'}), new Headers(), now)[0], 'operational');
 assert.match(cfromthegroundupHealth(json({status:'ok',database:'down'}), new Headers(), now)[1], /database/);
 assert.equal(cfromthegroundupHealth(Buffer.from('<html>'), new Headers(), now)[0], 'degraded');
});

test('git: the working checkout and the deployed release are reported separately', async () => {
 const current = {branch:'main',upstream:'origin/main',ahead:0,behind:0,dirty:false,latest_commit_age_days:1,remote_reachable:null};
 const revision = 'ce225172b67e4cc5312311f106c6d3b127885cf1';
 // A checkout left behind by a deploy from origin/main: still a warning about the checkout, with the release named beside it.
 assert.deepEqual(evaluateGit({...current, behind:26}, null, {revision, upstreamPast:0}),
  ['degraded', 'working checkout is 26 behind upstream; deployed release ce22517 is the upstream tip']);
 assert.equal(evaluateGit({...current, ahead:2, behind:3}, null)[1], 'working checkout is 2 ahead and 3 behind upstream');
 assert.equal(evaluateGit({...current, ahead:1, dirty:true}, null)[1], 'working checkout has uncommitted changes; working checkout is 1 ahead of upstream');
 // The release note is information: it never changes the state.
 assert.deepEqual(evaluateGit(current, {checked:3,total:4,next_phase:'x'}, {revision, upstreamPast:2}),
  ['operational', 'working checkout is current; BUILD progress 3/4; upstream is 2 past deployed release ce22517']);
 assert.equal(evaluateGit(current, null, {revision, upstreamPast:null})[0], 'operational');
 assert.equal(deployedNote({revision, upstreamPast:null}), 'deployed release ce22517 is not in the recorded upstream history');
 assert.equal(evaluateGit(current, null)[1], 'working checkout is current; BUILD progress unavailable');
 // Only a full commit ID in a small REVISION file counts; anything else is no evidence.
 const dir = await mkdtemp(join(tmpdir(), 'status-release-'));
 try {
  assert.equal(await deployedRevision(dir), null);
  await writeFile(join(dir, 'REVISION'), revision + '\n');
  assert.equal(await deployedRevision(dir), revision);
  await writeFile(join(dir, 'REVISION'), 'ce22517\n');
  assert.equal(await deployedRevision(dir), null);
  await writeFile(join(dir, 'REVISION'), 'x'.repeat(4096));
  assert.equal(await deployedRevision(dir), null);
 } finally { await rm(dir, {recursive:true, force:true}); }
 // Every release path belongs to a deployed site's repository and names its `current` link.
 for (const p of projects('/repos')) if (p.release) assert.match(p.release, /^\/srv\/[a-z./-]+\/current$/);
 assert.deepEqual(projects('/repos').filter(p => !p.release).map(p => p.id).sort(),
  ['mtg-card-bot', 'ubuntu-vm-backup']);
});

test('RiverMind Poker health: the contract JSON with its database, not a bare ok', () => {
 const json = (v: unknown) => Buffer.from(JSON.stringify(v));
 const live = {status:'ok',revision:'7116e1d43d8654da509ff8c7cc4f4e7c5e5ec6f0',database:'ok'};
 assert.deepEqual(rivermindHealth(json(live), new Headers(), now), ['operational', 'RiverMind Poker web server and database health responses are OK']);
 assert.match(rivermindHealth(json({...live, database:'error'}), new Headers(), now)[1], /database/);
 assert.equal(rivermindHealth(json({...live, database:'error'}), new Headers(), now)[0], 'degraded');
 assert.equal(rivermindHealth(json({status:'starting'}), new Headers(), now)[0], 'degraded');
 // The body it sent before the contract, and anything that is not the health JSON, are not evidence of health.
 for (const body of ['ok\n', '<html>', '', '[]']) assert.equal(rivermindHealth(Buffer.from(body), new Headers(), now)[0], 'degraded');
 assert.equal(httpTargets.find(t => t.id === 'rivermindpoker-com')?.evidence, rivermindHealth);
 assert.equal(httpTargets.find(t => t.id === 'rivermindpoker-com')?.probeUrl, 'https://rivermindpoker.com/healthz');
});

test('daily history: EST days, worst state per day, empty days and rounded-down uptime', () => {
 assert.equal(estDay(Date.parse('2026-11-21T04:59:59Z')), '2026-11-20');
 assert.equal(estDay(Date.parse('2026-11-21T05:00:00Z')), '2026-11-21');
 assert.equal(addDays('2026-03-01', -1), '2026-02-28');
 assert.equal(percent(1), '100%');
 assert.equal(percent(9999/10000), '99.99%');
 assert.equal(percent(287/288), '99.65%');
 const rows: DailyCount[] = [
  {day:'2026-11-20', target_id:'a', state:'operational', samples:287}, {day:'2026-11-20', target_id:'a', state:'degraded', samples:1},
  {day:'2026-11-19', target_id:'a', state:'operational', samples:288}, {day:'2026-11-20', target_id:'b', state:'down', samples:2}
 ];
 const h = indexHistory(rows, '2026-11-20', 3)!;
 const a = track(h, ['a']);
 assert.deepEqual(a.days.map(d => d.state), ['none', 'operational', 'degraded']);
 assert.equal(a.days[2]?.label, 'Nov 20, 2026: 287 of 288 checks operational (1 degraded)');
 assert.equal(a.days[0]?.label, 'Nov 18, 2026: no checks recorded');
 assert.equal(a.uptime, '99.82%');
 assert.match(a.summary, /over 2 recorded days$/);
 assert.equal(track(h, ['a', 'b']).days[2]?.state, 'down');
 assert.equal(track(h, ['missing']).uptime, 'No data');
 assert.equal(indexHistory(null, '2026-11-20'), null);
 assert.deepEqual(segments(1, 3).filter(Boolean).length, 3);
 assert.deepEqual(segments(0, 0).filter(Boolean).length, 0);
 assert.equal(anchor('Network & access'), 'network-access');
 assert.equal(buildNext({checked:0, total:1, next_phase:null}), 'Open steps outside a numbered phase');
 assert.equal(buildNext({checked:2, total:2, next_phase:null}), 'Every step is checked');
 assert.equal(buildNext({checked:1, total:2, next_phase:'2.1 Next'}), 'Next: 2.1 Next');
});

test('overview shows sites with history bars; a history failure never fails the page', async () => {
 const site = service('operational', 'rivermindpoker-com'); site.target.name = 'RiverMind Poker'; site.target.group = 'Public websites';
 const game = service('down', 'rivermindpoker-api'); game.target.name = 'RiverMind Poker table server'; game.target.group = 'Public websites'; game.check.reason = 'connection refused';
 const evidence = snapshot([site, game]);
 const today = estDay(now);
 const rows: DailyCount[] = [{day: today, target_id: 'rivermindpoker-com', state: 'operational', samples: 12}];
 const provider: Source = {...source, latest: async () => evidence, history: async () => rows};
 const html = await (await handle(request('/'), provider, c, now)).text();
 const card = html.match(/<article class="site-card is-down" id="rivermind-poker">[\s\S]*?<\/article>/)?.[0] ?? '';
 assert.match(card, /RiverMind Poker table server<span class="sr-only">: down, connection refused/);
 assert.match(card, /<li class="day day-operational" title="[A-Z][a-z]{2} \d+, \d{4}: 12 of 12 checks operational"><\/li>/);
 assert.equal((card.match(/class="day /g) ?? []).length, 90);
 assert.match(html, /<meta http-equiv="refresh" content="300"\/?>/);
 const sitesView = sites(evidence);
 assert.equal(sitesView.find(p => p.id === 'daybyword')?.state, 'unknown');
 const broken = await handle(request('/'), {...provider, history: async () => { throw new Error('/private/path'); }}, c, now);
 assert.equal(broken.status, 200);
 const text = await broken.text();
 assert.match(text, /Daily history is unavailable right now/);
 assert.doesNotMatch(text, /private\/path/);
 const services = await (await handle(request('/services'), provider, c, now)).text();
 assert.match(services, /<section class="section service-group" id="public-websites"/);
 assert.match(services, /<td class="numeric">100%<\/td>/);
 assert.doesNotMatch(await (await handle(request('/incidents'), provider, c, now)).text(), /http-equiv="refresh"/);
});

test('overview counts the attention items it does not list, and certificates follow public websites', async () => {
 const failing = Array.from({length: attentionLimit + 2}, (_, i) => service(i === attentionLimit + 1 ? 'down' : 'degraded', 'check-' + i));
 const html = await (await handle(request('/'), {...source, latest: async () => snapshot(failing)}, c, now)).text();
 const panel = html.match(/<section class="overview-panel attention-panel"[\s\S]*?<\/section>/)?.[0] ?? '';
 assert.equal((panel.match(/<li>/g) ?? []).length, attentionLimit);
 // The most severe state is listed first, so truncation never hides an outage behind warnings.
 assert.match(panel, /<li><span class="state state-down">down<\/span><strong>check-7<\/strong>/);
 assert.match(panel, /Plus 2 more checks not shown here; every check is listed under <a href="\/services">all services<\/a>\./);
 const one = await (await handle(request('/'), {...source, latest: async () => snapshot(failing.slice(0, attentionLimit + 1))}, c, now)).text();
 assert.match(one, /Plus 1 more check not shown here/);
 const exact = await (await handle(request('/'), {...source, latest: async () => snapshot(failing.slice(0, attentionLimit))}, c, now)).text();
 assert.doesNotMatch(exact, /not shown here/);
 const grouped = (group: string, id: string) => { const s = service('operational', id); s.target.group = group; return s; };
 const names = categories(snapshot([grouped('Host capacity', 'a'), grouped('Public certificates', 'b'), grouped('Maintenance', 'c'), grouped('Public websites', 'd'), grouped('Unlisted', 'e')])).map(g => g.name);
 assert.deepEqual(names, ['Public websites', 'Public certificates', 'Maintenance', 'Host capacity', 'Unlisted']);
});

test('the external probe covers every catalogued public site', async () => {
 const script = await readFile('scripts/external-probe.py', 'utf8');
 const probed = [...(script.match(/^SITES = \(([\s\S]*?)^\)/m)?.[1] ?? '').matchAll(/"([^"]+)"/g)].map(m => m[1]);
 const catalogued = properties.flatMap(p => p.url ? [new URL(p.url).hostname] : []);
 assert.deepEqual([...probed].sort(), [...catalogued].sort());
});

test('history shares in-flight reads, keeps today until a new snapshot or day, and never caches a failure', async () => {
 const calls = {past: 0, today: 0, latest: 0};
 let latest = '10';
 let failPast = false;
 let release: () => void = () => {};
 let gate = Promise.resolve();
 const reads = {
  counts: async (from: string, to: string) => {
   const finished = addDays(from, 1) !== to;
   if (finished) calls.past++; else calls.today++;
   await gate;
   if (finished && failPast) throw new Error('database unavailable');
   return [{day: from, target_id: finished ? 'past' : 'today:' + latest, state: 'operational' as const, samples: 1}];
  },
  latestRollup: async () => { calls.latest++; return latest; },
 };
 const history = new DailyHistory(reads);
 // Concurrent loads after a restart issue one finished-days query and one today query.
 gate = new Promise<void>(resolve => { release = resolve; });
 const together = [history.history(90, now), history.history(90, now), history.history(90, now)];
 await new Promise(resolve => setImmediate(resolve));
 release();
 const results = await Promise.all(together);
 assert.deepEqual(calls, {past: 1, today: 1, latest: 3});
 assert.deepEqual(results[1], results[0]);
 // No new snapshot: today is reused.
 await history.history(90, now);
 assert.deepEqual([calls.past, calls.today], [1, 1]);
 // A new snapshot refreshes today only; a new EST day refreshes both.
 latest = '11';
 assert.equal((await history.history(90, now)).at(-1)?.target_id, 'today:11');
 assert.deepEqual([calls.past, calls.today], [1, 2]);
 await history.history(90, now + 86400000);
 assert.deepEqual([calls.past, calls.today], [2, 3]);
 // A failed finished-days query is retried by the next call, not cached.
 failPast = true;
 await assert.rejects(history.history(90, now + 2 * 86400000), /unavailable/);
 failPast = false;
 assert.equal((await history.history(90, now + 2 * 86400000))[0]?.target_id, 'past');
 assert.equal(calls.past, 4);
 // The cache primitive on its own: one load per key, a rejection is dropped.
 const shared = new Shared<number>();
 let loads = 0;
 assert.deepEqual(await Promise.all([shared.get('a', async () => ++loads), shared.get('a', async () => ++loads)]), [1, 1]);
 await assert.rejects(shared.get('b', async () => { loads++; throw new Error('no'); }));
 assert.equal(await shared.get('b', async () => ++loads), 3);
});

test('mapLimit keeps input order and never exceeds its limit', async () => {
 let inFlight = 0, most = 0;
 const delays = [30, 5, 20, 1, 15, 2, 25, 3, 10];
 const out = await mapLimit(delays, 3, async ms => {
  inFlight++;
  most = Math.max(most, inFlight);
  await new Promise(resolve => setTimeout(resolve, ms));
  inFlight--;
  return ms * 2;
 });
 assert.deepEqual(out, delays.map(ms => ms * 2));
 assert.equal(most, 3);
 assert.deepEqual(await mapLimit([], 4, async () => 1), []);
 await assert.rejects(mapLimit([1], 0, async v => v), /positive integer/);
});

test('a run in which every network probe times out finishes inside its bound', async () => {
 // Each fake probe takes `slow` ms, standing in for its five-second deadline.
 const slow = 40;
 let inFlight = 0, most = 0, networkCalls = 0;
 const wait = async <T>(value: T): Promise<T> => {
  inFlight++;
  networkCalls++;
  most = Math.max(most, inFlight);
  await new Promise(resolve => setTimeout(resolve, slow));
  inFlight--;
  return value;
 };
 const down = (id: string) => service('down', id);
 let repoInFlight = 0, repoMost = 0;
 const probes: Probes = {
  http: t => wait(down(t.id)),
  tcp: port => wait(down('rustdesk-tcp-' + port)),
  certificate: host => wait(down('certificate-' + host)),
  host: async () => ({units: units.map(t => service('operational', t.id)), infrastructure: [service('operational', 'root-disk')], backupSize: service('operational', 'backup-repository-growth')}),
  git: async t => {
   repoInFlight++;
   repoMost = Math.max(repoMost, repoInFlight);
   await new Promise(resolve => setTimeout(resolve, slow));
   repoInFlight--;
   return project('operational', t.id);
  },
 };
 const started = performance.now();
 const s = await collect('/repos', '/tmp', probes);
 const elapsed = performance.now() - started;
 const count = httpTargets.length + tcpPorts.length + certificateHosts().length;
 assert.equal(networkCalls, count);
 assert.equal(most, networkLimit);
 assert.equal(repoMost, repositoryLimit);
 // In order these would take count * slow; the lanes take about ceil(count / limit) * slow.
 const bound = (Math.ceil(count / networkLimit) + 2) * slow;
 assert.ok(elapsed < bound, `took ${Math.round(elapsed)} ms, bound ${bound} ms`);
 assert.ok(bound < count * slow / 2);
 assert.equal(s.services.length, count + units.length + 2);
 assert.equal(s.projects.length, projects('/repos').length);
 assert.equal(s.overall_state, 'down');
});

test('batched systemctl show: blocks by Id or alias, a missing unit, failed or truncated output', () => {
 const ok = {exitCode: 0, stderr: '', durationMs: 4, timedOut: false, truncated: false};
 const stdout = 'Id=ssh.socket\nNames=ssh.socket\nLoadState=loaded\nActiveState=active\n\nId=real.service\nNames=real.service alias.service\nLoadState=loaded\nActiveState=failed\nResult=exit-code\n\nId=nonexistent.service\nNames=nonexistent.service\nLoadState=not-found\nActiveState=inactive\nExecMainExitTimestamp=\n';
 assert.equal(unitBlocks(stdout).length, 3);
 assert.equal(factsFor(unitBlocks(stdout), 'alias.service')?.Id, 'real.service');
 const facts = factsFromShow({...ok, stdout}, ['ssh.socket', 'alias.service', 'nonexistent.service', 'absent.service']);
 assert.equal(facts.get('ssh.socket')?.ActiveState, 'active');
 assert.equal(facts.get('alias.service')?.ActiveState, 'failed');
 assert.equal(facts.get('nonexistent.service')?.LoadState, 'not-found');
 assert.equal(facts.has('absent.service'), false);
 // The same facts give the same evaluation as one call per unit did.
 assert.deepEqual(evaluateUnit({id: 'r', unit: 'real.service', group: 'g'}, facts.get('alias.service')!), ['down', 'unit failed']);
 assert.deepEqual(evaluateUnit({id: 'n', unit: 'nonexistent.service', group: 'g'}, facts.get('nonexistent.service')!), ['unknown', 'unit is not loaded']);
 for (const bad of [{...ok, stdout, exitCode: 1}, {...ok, stdout, exitCode: null, truncated: true}, {...ok, stdout, exitCode: null, timedOut: true}]) assert.equal(factsFromShow(bad, ['ssh.socket']).size, 0);
});

test('collector-run reads the previous completed run, never the one in progress', async () => {
 const t = Date.parse('2026-11-30T12:00:00Z');
 const seconds = (ms: number) => String(Math.floor(ms / 1000));
 assert.deepEqual(evaluatePreviousRun(seconds(t - 4 * 60000), 15, t), ['operational', 'previous run completed 4 minutes ago']);
 assert.deepEqual(evaluatePreviousRun(seconds(t - 60000) + '\n', 15, t), ['operational', 'previous run completed 1 minute ago']);
 assert.deepEqual(evaluatePreviousRun(seconds(t - 20 * 60000), 15, t), ['degraded', 'previous run completed 20 minutes ago; a run is overdue']);
 assert.deepEqual(evaluatePreviousRun(null, 15, t), ['unknown', 'no completed collector run is recorded yet']);
 for (const bad of ['', 'yesterday', '12345', seconds(t) + 'x']) assert.deepEqual(evaluatePreviousRun(bad, 15, t), ['unknown', 'the completed run record is unreadable']);
 assert.equal(evaluatePreviousRun(seconds(t + 3600000), 15, t)[0], 'unknown');
 const home = await mkdtemp(join(tmpdir(), 'status-run-record-'));
 try {
  const target = units.find(u => u.id === 'collector-run')!;
  assert.equal(target.previousRun, true);
  assert.equal((await unitChecks([target], home))[0]?.check.state, 'unknown');
  await recordCompletedRun(home);
  assert.match((await readRunRecord(home)) ?? '', /^\d{10}\n$/);
  const [check] = await unitChecks([target], home);
  assert.equal(check?.check.state, 'operational');
  assert.equal(check?.target.id, 'collector-run');
  assert.equal(check?.target.name, 'status-dunamismax-collector.service');
  assert.equal(check?.target.group, 'Application services');
  assert.match(check?.check.reason ?? '', /^previous run completed 0 minutes ago$/);
 } finally {
  await rm(home, {recursive: true, force: true});
 }
});

test('the backup repository is measured under the configured repository root', () => {
 assert.equal(backupRepository('/srv/repos'), '/srv/repos/ubuntu-vm-backup/.git');
 assert.equal(backupRepository(config({}).repoRoot), '/home/sawyer/github/ubuntu-vm-backup/.git');
});

test('no site passes on a bare HTTP 200: each has health evidence or a body token', () => {
 for (const t of httpTargets) assert.ok(t.evidence || t.bodyToken, `${t.id} accepts any 200`);
 const target = (id: string) => httpTargets.find(t => t.id === id)!;
 for (const [id, host] of [['dunamismax-com', 'dunamismax.com'], ['graceandfootnotes-com', 'graceandfootnotes.com'], ['status-dunamismax-com', 'status.dunamismax.com']] as const) {
  assert.equal(target(id).evidence, contractHealth);
  assert.equal(target(id).probeUrl, `https://${host}/healthz`);
  assert.equal(target(id).publicUrl, `https://${host}`);
 }
 assert.equal(target('xrayservice-net').evidence, siteHealth);
 assert.equal(target('xrayservice-net').probeUrl, 'https://xrayservice.net/healthz');
 const json = (v: unknown) => Buffer.from(JSON.stringify(v));
 assert.deepEqual(siteHealth(json({status: 'ok', revision: '361be1a'}), new Headers(), now), ['operational', 'site health response is OK']);
 assert.equal(siteHealth(json({status: 'down'}), new Headers(), now)[0], 'degraded');
 assert.equal(siteHealth(Buffer.from('<!doctype html><title>Other site</title>'), new Headers(), now)[0], 'degraded');
 assert.equal(contractHealth(json({status: 'ok', revision: '361be1a'}), new Headers(), now)[0], 'degraded');
});

test('the HTTP probe follows four redirects and fails the fifth', async () => {
 // /hop/N redirects to /hop/N-1; /hop/0 answers.
 const server = createServer((req, res) => {
  const n = Number(req.url?.match(/^\/hop\/(\d+)$/)?.[1]);
  if (n > 0) res.writeHead(302, {Location: `/hop/${n - 1}`});
  res.end(n > 0 ? '' : 'token');
 });
 await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
 const address = server.address();
 assert.ok(address && typeof address !== 'string');
 const t = {id: 'hops', name: 'hops', publicUrl: '', probeUrl: '', expectedStatus: 200, bodyToken: 'token'};
 try {
  const four = await httpProbe({...t, probeUrl: `http://127.0.0.1:${address.port}/hop/4`});
  assert.equal(four.check.state, 'operational');
  const five = await httpProbe({...t, probeUrl: `http://127.0.0.1:${address.port}/hop/5`});
  assert.deepEqual([five.check.state, five.check.reason], ['down', 'too many redirects']);
 } finally {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
 }
});

test('a failed command logs which kind of failure it was, in fixed words', async () => {
 const kinds = ['configuration', 'database', 'already-running', 'probe', 'delivery'] as const;
 const messages = kinds.map(kind => failureMessage(new Failure(kind)));
 assert.equal(new Set(messages).size, kinds.length);
 for (const [i, kind] of kinds.entries()) assert.match(messages[i]!, new RegExp('^Status command failed: ' + kind.replace('-', ' ')));
 assert.equal(failureMessage(new Error('/private/path password=SECRET')), 'Status command failed; verify configuration, database access, and probe availability.');
 const saved = {...process.env};
 const home = await mkdtemp(join(tmpdir(), 'status-cli-'));
 const server = createServer((_req, res) => { res.writeHead(500); res.end(); });
 await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
 const address = server.address();
 assert.ok(address && typeof address !== 'string');
 const kind = async (args: string[], env: Record<string, string>) => {
  for (const key of Object.keys(process.env)) if (/^(PG|STATUS_)/.test(key)) delete process.env[key];
  Object.assign(process.env, {STATE_DIRECTORY: home}, env);
  try {
   await cli(args);
   return 'none';
  } catch (error) {
   assert.ok(error instanceof Failure, 'every failure is classified');
   assert.doesNotMatch(failureMessage(error), /127\.0\.0\.1|SECRET|\/tmp/);
   return error.kind;
  }
 };
 try {
  assert.equal(await kind(['bogus'], {}), 'configuration');
  assert.equal(await kind(['collect', '--loud'], {}), 'configuration');
  assert.equal(await kind(['collect'], {STATUS_ALERT_PROJECTS: 'maybe'}), 'configuration');
  assert.equal(await kind(['collect'], {}), 'configuration');
  assert.equal(await kind(['record-deployment', '--commit-sha', 'bad'], {PGDATABASE: 'x', PGUSER: 'y'}), 'configuration');
  assert.equal(await kind(['test-delivery', 'alert'], {}), 'configuration');
  assert.equal(await kind(['collect'], {PGHOST: '127.0.0.1', PGPORT: '1', PGDATABASE: 'x', PGUSER: 'y'}), 'database');
  assert.equal(await kind(['test-delivery', 'alert'], {STATUS_ALERT_WEBHOOK_URL: `http://127.0.0.1:${address.port}/SECRET`}), 'delivery');
 } finally {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await rm(home, {recursive: true, force: true});
 }
});

test('every page has exactly one h1, and the incidents API reads both models together', async () => {
 const enabled = config({STATUS_OPERATOR_TOKEN: 'a'.repeat(32)});
 const auth = {headers: {Authorization: 'Bearer ' + 'a'.repeat(32)}};
 for (const path of ['/', '/services', '/projects', '/incidents', '/deployments', '/operator', '/nope']) {
  const text = await (await handle(request(path, path === '/operator' ? auth : {}), source, enabled, now)).text();
  assert.equal(text.match(/<h1[\s>]/g)?.length, 1, `${path} has one h1`);
 }
 const incidents = await (await handle(request('/incidents'), source, c, now)).text();
 assert.match(incidents, /<h2>Maintenance<\/h2>/);
 let inFlight = 0, most = 0;
 const slow = async <T>(value: T): Promise<T> => {
  inFlight++;
  most = Math.max(most, inFlight);
  await new Promise(resolve => setTimeout(resolve, 10));
  inFlight--;
  return value;
 };
 const r = await handle(request('/api/incidents.json'), {...source, incidents: () => slow([]), maintenance: () => slow([])}, c, now);
 assert.deepEqual(await r.json(), {incidents: [], maintenance: []});
 assert.equal(most, 2);
});

test('.env.example names every setting config() reads', async () => {
 const source = await readFile('src/lib/config.ts', 'utf8');
 const example = await readFile('.env.example', 'utf8');
 const settings = new Set(source.match(/STATUS_[A-Z_]+/g));
 assert.ok(settings.size >= 11);
 for (const name of settings) assert.match(example, new RegExp('^#? ?' + name + '=', 'm'), `${name} is missing from .env.example`);
});

test('the overview announces open incidents and current or upcoming maintenance, and survives their failure', async () => {
 const at = (ms: number) => new Date(now + ms).toISOString();
 const day = 86400000;
 const incident = (title: string, state: string): Incident => ({title, state, affected_targets: ['dunamismax-com'], started_at: at(-3600000), resolved_at: state === 'resolved' ? at(-60000) : null, public_notes: ''});
 const window = (title: string, state: string, start: number, end: number): Maintenance => ({title, state, affected_targets: [], starts_at: at(start), ends_at: at(end), public_notes: ''});
 const incidents = [incident('Open & <investigating>', 'investigating'), incident('Watching', 'monitoring'), incident('Fixed', 'resolved')];
 const maintenance = [
  window('Now running', 'in_progress', -3600000, 3600000),
  window('Soon', 'scheduled', 2 * day, 2 * day + 3600000),
  window('Started but still scheduled', 'scheduled', -60000, 3600000),
  window('Next month', 'scheduled', 10 * day, 10 * day + 3600000),
  window('Already over', 'scheduled', -2 * day, -day),
  window('Done', 'complete', -3600000, -60000),
  window('Dropped', 'canceled', day, day + 3600000),
 ];
 const html = await (await handle(request('/'), {...source, incidents: async () => incidents, maintenance: async () => maintenance}, c, now)).text();
 for (const shown of ['Open &amp; &lt;investigating>', 'Watching', 'Now running', 'Soon', 'Started but still scheduled']) assert.match(html, new RegExp(`<strong>${shown}</strong>`));
 for (const hidden of ['Fixed', 'Next month', 'Already over', 'Done', 'Dropped']) assert.doesNotMatch(html, new RegExp(`<strong>${hidden}</strong>`));
 assert.match(html, /Incident · investigating/);
 assert.match(html, /Maintenance · in progress/);
 assert.ok(html.indexOf('notice-panel') < html.indexOf('attention-panel'), 'notices come before the attention panel');
 // None to show: no panel. A failed read: the overview still renders and says so.
 const quiet = await (await handle(request('/'), source, c, now)).text();
 assert.doesNotMatch(quiet, /notice-panel|notices-missing/);
 const broken = await handle(request('/'), {...source, incidents: async () => { throw new Error('secret'); }}, c, now);
 assert.equal(broken.status, 200);
 const text = await broken.text();
 assert.match(text, /Incident and maintenance records are unavailable right now/);
 assert.doesNotMatch(text, /secret/);
});

test('every id on a page is unique and every chip on a site card links to a row or card that exists', async () => {
 const ids = new Set(properties.flatMap(p => [p.primary, ...p.checks]));
 const everything = snapshot([...ids].map(id => {
  const v = service('operational', id);
  v.target.group = httpTargets.some(t => t.id === id) ? 'Public websites' : 'Tests';
  return v;
 }), properties.flatMap(p => p.projects).map(id => project('operational', id)));
 const provider = {...source, latest: async () => everything};
 const page = async (path: string) => (await handle(request(path), provider, c, now)).text();
 const pages: Record<string, string> = {'/': await page('/'), '/services': await page('/services'), '/projects': await page('/projects')};
 const idsOn: Record<string, string[]> = {};
 for (const [path, html] of Object.entries(pages)) {
  idsOn[path] = [...html.matchAll(/ id="([^"]+)"/g)].map(m => m[1]!);
  assert.equal(new Set(idsOn[path]).size, idsOn[path].length, `${path} repeats an id`);
 }
 const links = [...pages['/']!.matchAll(/<a class="chip[^"]*" href="([^"#]+)#([^"]+)"/g)].map(m => [m[1]!, m[2]!] as const);
 assert.ok(links.length >= ids.size - properties.length, 'every catalogued check and repository has a chip link');
 for (const [path, fragment] of links) assert.ok(idsOn[path]?.includes(fragment), `${path}#${fragment} does not resolve`);
 // The reason is in the link text for screen readers, and the row it links to shows it to everyone.
 assert.match(pages['/']!, /<a class="chip" href="\/services#check-[^"]+" title="public safe reason">.*<span class="sr-only">: operational, public safe reason<\/span><\/a>/);
});

test('history below 100% lists its days as text under the bar', async () => {
 const today = estDay(now);
 const rows = [
  {day: today, target_id: 'dunamismax-com', state: 'operational' as const, samples: 280},
  {day: today, target_id: 'dunamismax-com', state: 'degraded' as const, samples: 8},
  {day: addDays(today, -3), target_id: 'dunamismax-com', state: 'down' as const, samples: 2},
  {day: addDays(today, -3), target_id: 'dunamismax-com', state: 'operational' as const, samples: 286},
  {day: today, target_id: 'status-dunamismax-com', state: 'operational' as const, samples: 288},
 ];
 const site = service('operational', 'dunamismax-com');
 site.target.group = 'Public websites';
 const clean = service('operational', 'status-dunamismax-com');
 clean.target.group = 'Public websites';
 const html = await (await handle(request('/'), {...source, latest: async () => snapshot([site, clean]), history: async () => rows}, c, now)).text();
 const card = (id: string) => html.slice(html.indexOf(`id="${id}"`), html.indexOf('</article>', html.indexOf(`id="${id}"`)));
 const flagged = card('dunamismax-com');
 assert.match(flagged, /<details class="history-details"><summary>2 days not fully operational<\/summary>/);
 const listed = [...flagged.matchAll(/<li><span class="dot dot-(\w+)" aria-hidden="true"><\/span>([^<]+)<\/li>/g)].map(m => [m[1], m[2]]);
 assert.deepEqual(listed.map(([state]) => state), ['degraded', 'down']);
 assert.match(listed[0]![1]!, /: 280 of 288 checks operational \(8 degraded\)$/);
 assert.match(flagged, /<ol class="history-days" aria-hidden="true">/);
 assert.doesNotMatch(card('status-dunamismax-com'), /history-details/);
});

test('incidents.atom: stable IDs, UTC times, escaped text, the method gate and a redacted 503', async () => {
 const entries: FeedEntry[] = [
  {kind: 'incident', id: '9007199254740993', title: 'Ünïcode <b>&</b> "quoted"', state: 'investigating', affected_targets: ['a', 'b'], starts_at: '2026-11-29T10:00:00.123456Z', ends_at: null, public_notes: 'line 1\nline 2\u0001', updated_at: '2026-11-29T11:00:00Z'},
  {kind: 'maintenance', id: '4', title: 'Window', state: 'in_progress', affected_targets: [], starts_at: '2026-11-30T01:00:00Z', ends_at: '2026-11-30T02:00:00Z', public_notes: '', updated_at: '2026-11-30T00:30:00Z'},
 ];
 const r = await handle(request('/incidents.atom'), {...source, feed: async () => entries}, c, now);
 assert.equal(r.status, 200);
 assert.equal(r.headers.get('content-type'), 'application/atom+xml; charset=utf-8');
 assert.equal(r.headers.get('cache-control'), 'no-store');
 const body = await r.text();
 assert.equal(body, atom(entries, 'https://status.test', now));
 assert.match(body, /^<\?xml version="1.0" encoding="utf-8"\?>\n<feed xmlns="http:\/\/www.w3.org\/2005\/Atom">/);
 assert.match(body, /<updated>2026-11-30T00:30:00Z<\/updated>\n  <author>/);
 assert.match(body, /<id>tag:status.dunamismax.com,2026:incident\/9007199254740993<\/id>/);
 assert.match(body, /<id>tag:status.dunamismax.com,2026:maintenance\/4<\/id>/);
 assert.match(body, /<title>Incident: Ünïcode &lt;b&gt;&amp;&lt;\/b&gt; &quot;quoted&quot;<\/title>/);
 assert.match(body, /<published>2026-11-29T10:00:00.123456Z<\/published>/);
 assert.match(body, /Incident: investigating. Affected: a, b.\nStarted 2026-11-29 05:00:00 EST; not resolved.\n\nline 1\nline 2<\/content>/);
 assert.match(body, /Maintenance: in progress. Affected: none listed.\nFrom 2026-11-29 20:00:00 EST to 2026-11-29 21:00:00 EST.<\/content>/);
 assert.ok(body.indexOf('maintenance/4') < body.indexOf('incident/9007199254740993'), 'newest update first');
 assert.doesNotMatch(body, /\u0001/);
 assert.equal(xml(`<&>"'`), '&lt;&amp;&gt;&quot;&apos;');
 const empty = await (await handle(request('/incidents.atom'), source, c, now)).text();
 assert.match(empty, new RegExp(`<updated>${new Date(now).toISOString()}</updated>`));
 assert.doesNotMatch(empty, /<entry>/);
 assert.equal(await (await handle(request('/incidents.atom', {method: 'HEAD'}), source, c, now)).text(), '');
 const post = await handle(request('/incidents.atom', {method: 'POST'}), source, c, now);
 assert.equal(post.status, 405);
 assert.equal(post.headers.get('allow'), 'GET, HEAD');
 const failed = await handle(request('/incidents.atom'), {...source, feed: async () => { throw new Error('/private password=SECRET'); }}, c, now);
 assert.equal(failed.status, 503);
 assert.equal(failed.headers.get('retry-after'), '60');
 assert.equal(await failed.text(), 'status data unavailable\n');
});
