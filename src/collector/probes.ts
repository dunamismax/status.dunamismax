import { createConnection } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import { command, type CommandResult } from './command.js';
import { snapshot, type Service, type Project, type GitStatus, type BuildProgress } from '../lib/model.js';
import { httpTargets, units, projects, certificateHosts, type HttpTarget, type UnitTarget, type ProjectTarget } from './inventory.js';
import type { Evaluation } from './http-evidence.js';
import { mapLimit } from './limit.js';
const result = (id: string, name: string, group: string, kind: string, e: Evaluation, at: string, ms: number | null, version: string): Service => ({ target: { id, name, group, public_url: '', probe_url: '', expected_status: 0 }, check: { target_id: id, check_kind: kind, state: e[0], checked_at: at, latency_ms: ms, reason: e[1], probe_version: version } });
export function failureReason(error: unknown): string {
  const msg = (error instanceof Error ? error.message + ' ' + String(error.cause) : String(error)).toLowerCase();
  return /getaddrinfo|enotfound|eai_again|name resolution/.test(msg) ? 'DNS lookup failed' : /ssl|tls|certificate|cert_|crypto/.test(msg) ? 'TLS handshake failed' : /timeout|timed out|aborted/.test(msg) ? 'request timed out' : /refused|econnrefused/.test(msg) ? 'connection refused' : /redirect/.test(msg) ? 'too many redirects' : 'HTTP probe request failed';
}

export function evaluateHttp(t: HttpTarget, status: number, body: string | null): Evaluation {
  if (status !== t.expectedStatus) return [status >= 500 ? 'down' : 'degraded', `expected HTTP ${t.expectedStatus}, got HTTP ${status}`];
  if (t.bodyToken && !(body ?? '').includes(t.bodyToken)) return ['degraded', 'expected response token was missing'];
  return ['operational', `HTTP ${status}`];
}

async function readProbeBody(stream: ReadableStream<Uint8Array>, limit: number): Promise<Buffer | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.length;
      if (size > limit) return null;
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
}

export async function httpProbe(t: HttpTarget, timeoutMs = 5000): Promise<Service> {
  const at = new Date().toISOString(), start = performance.now();
  let e: Evaluation;
  try {
    let url = t.probeUrl;
    const signal = AbortSignal.timeout(timeoutMs);
    const headers = new Headers({ 'User-Agent': 'status.dunamismax/2 public-http-probe', Accept: '*/*', 'Cache-Control': 'no-cache' });
    if (t.range) headers.set('Range', t.range);
    for (let hop = 0;;hop++) {
      const response = await fetch(url, { redirect: 'manual', signal, headers });
      if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.get('location')) {
        await response.body?.cancel();
        if (hop >= 4) throw new Error('redirect limit');
        const next = new URL(response.headers.get('location')!, url);
        if (!['http:', 'https:'].includes(next.protocol)) throw new Error('redirect protocol');
        url = next.href;
        continue;
      }
      if (response.status === t.expectedStatus && (t.bodyToken || t.evidence)) {
        const body = response.body ? await readProbeBody(response.body, t.range ? 2 : 262144) : Buffer.alloc(0);
        e = body === null ? ['degraded', 'response exceeded the probe size limit']
          : t.evidence ? t.evidence(body, response.headers, Date.now())
            : evaluateHttp(t, response.status, body.toString('utf8'));
      } else {
        await response.body?.cancel();
        e = evaluateHttp(t, response.status, null);
      }
      break;
    }
  } catch (error) {
    e = ['down', failureReason(error)];
  }
  const s = result(t.id, t.name, 'Public websites', 'http', e, at, e[1] === 'request timed out' ? null : Math.round(performance.now() - start), t.evidence || t.bodyToken ? 'public-http-v3' : 'public-http-v2');
  s.target.public_url = t.publicUrl;
  s.target.probe_url = t.probeUrl;
  s.target.expected_status = t.expectedStatus;
  return s;
}

export type Facts = Record<string, string>;
export function parseFacts(s: string): Facts {
  return Object.fromEntries(s.split(/\r?\n/).filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
}

export function systemTime(s: string | undefined): number | null {
  if (!s || ['n/a', '0'].includes(s)) return null;
  const t = /^@\d+$/.test(s) ? Number(s.slice(1)) * 1000 : Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

export function execFailed(s: string | undefined): boolean {
  const m = s?.match(/code=([^ ;}]+)\s*;\s*status=(\d+)/);
  return !!m && (['killed', 'dumped'].includes(m[1]!) || (m[1] === 'exited' && Number(m[2]) !== 0));
}

export function evaluateUnit(t: UnitTarget, f: Facts, now = Date.now()): Evaluation {
  if (f.LoadState !== 'loaded') return ['unknown', 'unit is not loaded'];
  const active = f.ActiveState, res = f.Result || 'success', code = Number(f.ExecMainStatus || 0);
  if (!t.oneShot) {
    if (active === 'active')
      return res === 'success' && Number(f.NRestarts || 0) < 5 ? ['operational', 'unit is active'] : ['degraded', 'unit is active but restart or result evidence needs attention'];
    if (['reloading', 'activating', 'deactivating'].includes(active ?? '')) return ['degraded', 'unit is transitioning'];
    return active === 'failed' ? ['down', 'unit failed'] : active === 'inactive' ? ['down', 'unit is inactive'] : ['unknown', 'unit state is unknown'];
  }
  if (['active', 'activating'].includes(active ?? '')) return ['operational', 'one-shot is running'];
  if (res === 'success' && code === 0) {
    if (t.maxAgeMinutes) {
      const last = systemTime(f.ExecMainExitTimestamp);
      if (last === null || last > now) return ['unknown', 'successful completion time is unavailable or invalid'];
      if (now - last > t.maxAgeMinutes * 60000) return ['degraded', 'successful completion is overdue'];
    }
    return ['operational', 'latest one-shot run succeeded'];
  }
  return active === 'failed' || code > 0 || ['exit-code', 'signal', 'timeout'].includes(res) ? ['down', 'latest one-shot run failed'] : ['unknown', 'latest one-shot result is unknown'];
}

export async function show(unit: string, props: string[], home: string): Promise<[
  Facts | null,
  CommandResult
]> {
  const r = await command('/usr/bin/systemctl', ['show', unit, '--timestamp=unix', ...props.map(p => '--property=' + p)], { home });
  return [r.exitCode === 0 ? parseFacts(r.stdout) : null, r];
}

const unitProperties = ['Id', 'Names', 'LoadState', 'ActiveState', 'SubState', 'Result', 'ExecMainStatus', 'NRestarts', 'ExecMainExitTimestamp'];
/** `systemctl show` for several units prints one block per unit, separated by a blank line. */
export function unitBlocks(stdout: string): Facts[] {
  const blocks = stdout.split(/\r?\n[ \t]*\r?\n/).map(parseFacts);
  return blocks.filter(f => f.Id !== undefined);
}

/** The block for a unit, matched by its `Id` or one of its `Names` (aliases), never by position. */
export function factsFor(blocks: Facts[], unit: string): Facts | null {
  const match = blocks.find(f => f.Id === unit || (f.Names ?? '').split(/\s+/).includes(unit));
  return match ?? null;
}

/**
 * Every unit's facts from one `systemctl show` call, through the bounded runner.
 * A failed, timed-out or truncated call is unavailable evidence for every unit
 * in it; a unit with no matching block is unavailable on its own.
 */
export async function unitFacts(names: string[], home: string): Promise<[
  Map<string, Facts>,
  CommandResult | null
]> {
  if (!names.length) return [new Map(), null];
  const props = unitProperties.map(p => '--property=' + p);
  const r = await command('/usr/bin/systemctl', ['show', ...names, '--timestamp=unix', ...props], { home });
  return [factsFromShow(r, names), r];
}

/** Facts per unit from one batched `systemctl show`; nothing at all unless it exited cleanly and whole. */
export function factsFromShow(r: CommandResult, names: string[]): Map<string, Facts> {
  const facts = new Map<string, Facts>();
  if (r.exitCode !== 0 || r.truncated || r.timedOut) return facts;
  const blocks = unitBlocks(r.stdout);
  for (const name of names) {
    const f = factsFor(blocks, name);
    if (f) facts.set(name, f);
  }
  return facts;
}

/** Where a completed collector run records its time, in the collector's own state directory. */
export const runRecordFile = 'last-completed-run';
/** Records a completed run: unix seconds, written atomically. Dry runs never call this. */
export async function recordCompletedRun(home: string, now = Date.now()): Promise<void> {
  const file = home + '/' + runRecordFile;
  const seconds = String(Math.floor(now / 1000));
  await writeFile(file + '.tmp', seconds + '\n', { mode: 0o600 });
  await rename(file + '.tmp', file);
}

export async function readRunRecord(home: string): Promise<string | null> {
  const file = home + '/' + runRecordFile;
  try {
    if ((await stat(file)).size > 64) return '';
    return await readFile(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * `collector-run` reports the previous completed run, never the one in progress:
 * while a scheduled run executes its own unit is always activating.
 */
export function evaluatePreviousRun(record: string | null, maxAgeMinutes: number, now = Date.now()): Evaluation {
  if (record === null) return ['unknown', 'no completed collector run is recorded yet'];
  const value = record.trim();
  if (!/^\d{10}$/.test(value)) return ['unknown', 'the completed run record is unreadable'];
  const at = Number(value) * 1000;
  if (at > now + 60000) return ['unknown', 'the completed run record is in the future'];
  const minutes = Math.floor(Math.max(0, now - at) / 60000);
  const observed = `previous run completed ${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  if (now - at > maxAgeMinutes * 60000) return ['degraded', observed + '; a run is overdue'];
  return ['operational', observed];
}

/** Unit checks: one batched `systemctl show`, plus the collector's own previous-run record. */
export async function unitChecks(targets: UnitTarget[], home: string): Promise<Service[]> {
  const at = new Date().toISOString();
  const batched = targets.filter(t => !t.previousRun);
  const [facts, r] = await unitFacts(batched.map(t => t.unit), home);
  const services: Service[] = [];
  for (const t of targets) {
    if (t.previousRun) {
      const e = evaluatePreviousRun(await readRunRecord(home), t.maxAgeMinutes ?? 15);
      services.push(result(t.id, t.unit, t.group, 'collector', e, new Date().toISOString(), null, 'collector-run-v1'));
      continue;
    }
    const f = facts.get(t.unit);
    const e: Evaluation = f ? evaluateUnit(t, await completedFacts(t.unit, f)) : ['unknown', 'systemd state unavailable'];
    services.push(result(t.id, t.unit, t.group, 'systemd', e, at, r?.durationMs ?? null, 'systemd-v1'));
  }
  return services;
}

export function evaluateCaddy(r: CommandResult, f: Facts | null): Evaluation {
  if (r.exitCode === null) return ['unknown', 'Caddyfile check unavailable'];
  if (r.exitCode !== 0)
    return /permission denied/i.test(r.stderr) ? ['unknown', 'Caddyfile could not be read'] : ['degraded', 'Caddyfile failed to parse; the running config is unchanged until reload'];
  if (!f) return ['unknown', 'caddy reload evidence unavailable'];
  if (f.ActiveState === 'failed') return ['down', 'caddy service failed'];
  if (f.ActiveState === 'active' && execFailed(f.ExecReload))
    return ['degraded', 'latest caddy reload failed; the previous config is still serving'];
  if (f.ActiveState === 'active' && (f.Result || 'success') === 'success')
    return systemTime(f.ActiveEnterTimestamp) !== null ? ['operational', 'Caddyfile parses and caddy is active'] : ['degraded', 'Caddyfile parses but reload recency is unavailable'];
  return ['unknown', 'caddy service state is unknown'];
}

export function evaluateDdns(f: Facts, now = Date.now()): Evaluation {
  if (f.LoadState !== 'loaded') return ['unknown', 'Cloudflare DDNS unit is not loaded'];
  if (['active', 'activating'].includes(f.ActiveState ?? '')) return ['operational', 'Cloudflare DDNS update is running'];
  const res = f.Result || 'success', code = Number(f.ExecMainStatus || 0), last = systemTime(f.ExecMainExitTimestamp ?? f.InactiveEnterTimestamp);
  if (res === 'success' && code === 0) {
    if (last === null) return ['degraded', 'Cloudflare DDNS success time is unavailable'];
    const minutes = Math.floor(Math.max(0, now - last) / 60000);
    return minutes > 30 ? ['degraded', `latest Cloudflare DDNS run succeeded ${minutes} minutes ago`] : ['operational', 'latest Cloudflare DDNS run succeeded'];
  }
  return f.ActiveState === 'failed' || code > 0 || ['exit-code', 'signal', 'timeout'].includes(res) ? ['down', 'latest Cloudflare DDNS run failed'] : ['unknown', 'latest Cloudflare DDNS result is unknown'];
}

export function tcpProbe(port: number, timeoutMs = 3000): Promise<Service> {
  const at = new Date().toISOString(), start = performance.now();
  return new Promise(resolve => {
    let done = false;
    const s = createConnection({ host: '127.0.0.1', port });
    const finish = (e: Evaluation) => {
      if (done) return;
      done = true;
      s.destroy();
      resolve(result('rustdesk-tcp-' + port, port === 21115 ? 'RustDesk hbbs NAT test (TCP 21115)' : port === 21116 ? 'RustDesk hbbs rendezvous (TCP 21116)' : 'RustDesk hbbr relay (TCP 21117)', 'Remote access', 'tcp', e, at, Math.round(performance.now() - start), 'tcp-v1'));
    };
    s.setTimeout(timeoutMs, () => finish(['down', `TCP ${port} connection timed out`]));
    s.on('connect', () => finish(['operational', `TCP ${port} accepts connections`]));
    s.on('error', (e: NodeJS.ErrnoException) => finish(['down', `TCP ${port} ${e.code === 'ECONNREFUSED' ? 'refused the connection' : 'connection failed'}`]));
  });
}

export function evaluateDisk(s: string): Evaluation {
  const m = s.trim().split(/\r?\n/)[1]?.match(/^\s*(\d{1,3})%\s+(\d+)\s*$/);
  if (!m) return ['unknown', 'root filesystem usage could not be parsed'];
  const usage = Number(m[1]), k = Number(m[2]);
  const space = k >= 1048576 ? Math.round(k / 1048576) + 'G' : k >= 1024 ? Math.round(k / 1024) + 'M' : k + 'K';
  return [usage >= 90 ? 'down' : usage >= 80 ? 'degraded' : 'operational', `root filesystem is ${usage}% full; ${space} available`];
}

export function buildProgress(s: string): BuildProgress | null {
  let checked = 0, total = 0, phase: string | null = null, next: string | null = null, open = false;
  for (const raw of s.split(/\r?\n/)) {
    const l = raw.trim();
    if (l.startsWith('### ')) {
      if (open && next === null) next = phase;
      phase = l.slice(4);
      open = false;
    } else if (/^- \[[xX]\]/.test(l)) {
      checked++;
      total++;
    } else if (l.startsWith('- [ ]')) {
      total++;
      open = true;
    }
  }
  if (open && next === null) next = phase;
  return total ? { checked, total, next_phase: next } : null;
}

/** The commit a site is serving, and how far the checkout's recorded upstream is past it (null: not in that history). */
export interface Deployed {
  revision: string;
  upstreamPast: number | null;
}

export function deployedNote(d: Deployed): string {
  const release = 'deployed release ' + d.revision.slice(0, 7);
  return d.upstreamPast === null ? release + ' is not in the recorded upstream history' : d.upstreamPast === 0 ? release + ' is the upstream tip' : `upstream is ${d.upstreamPast} past ${release}`;
}

// Two separate facts. The state follows the working checkout on the host, which a
// deploy from origin/main can leave behind without anything being wrong; the note
// about the deployed release is information and never changes the state.
export function evaluateGit(g: GitStatus, b: BuildProgress | null, d: Deployed | null = null): Evaluation {
  if (g.branch === null) return ['unknown', 'git branch could not be read'];
  const reasons: string[] = [];
  if (g.dirty) reasons.push('working checkout has uncommitted changes');
  const ahead = g.ahead ?? 0, behind = g.behind ?? 0;
  if (ahead && behind) reasons.push(`working checkout is ${ahead} ahead and ${behind} behind upstream`);
  else if (ahead) reasons.push(`working checkout is ${ahead} ahead of upstream`);
  else if (behind) reasons.push(`working checkout is ${behind} behind upstream`);
  if (g.upstream === null) reasons.push('upstream branch is not configured');
  const notes = [...(d ? [deployedNote(d)] : []), ...((g.latest_commit_age_days ?? 0) > 30 ? [`latest commit is ${g.latest_commit_age_days} days old`] : [])];
  return reasons.length ? ['degraded', [...reasons, ...notes].join('; ')] : ['operational', ['working checkout is current', b ? `BUILD progress ${b.checked}/${b.total}` : 'BUILD progress unavailable', ...notes].join('; ')];
}

/** A release's REVISION file: a full commit ID, or nothing usable. */
export async function deployedRevision(release: string): Promise<string | null> {
  try {
    const file = release + '/REVISION';
    if ((await stat(file)).size > 128) return null;
    const revision = (await readFile(file, 'utf8')).trim();
    return /^[0-9a-f]{40}$/.test(revision) ? revision : null;
  } catch {
    return null;
  }
}

async function gitProbe(t: ProjectTarget, home: string): Promise<Project> {
  const at = new Date().toISOString();
  const g: GitStatus = { branch: null, upstream: null, ahead: null, behind: null, dirty: null, latest_commit_age_days: null, remote_reachable: null };
  let b: BuildProgress | null = null, e: Evaluation = ['unknown', 'repository checkout was not found'];
  // A git call that reaches its deadline ends the probe: the rest would only wait too, and the result is unknown.
  let timedOut = false;
  const git = async (args: string[]) => {
    if (timedOut) return null;
    const r = await command('/usr/bin/git', ['-c', 'safe.directory=' + t.path, '-C', t.path, ...args], { home });
    if (r.timedOut) timedOut = true;
    return r.exitCode === 0 ? r.stdout.trim() : null;
  };
  try {
    await stat(t.path + '/.git');
    g.branch = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
    g.upstream = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    if (g.upstream) {
      const counts = (await git(['rev-list', '--left-right', '--count', '@{u}...HEAD']))?.match(/^(\d+)\s+(\d+)$/);
      if (counts) {
        g.ahead = Number(counts[2]);
        g.behind = Number(counts[1]);
      }
    }
    const dirty = await git(['status', '--porcelain=v1']);
    g.dirty = dirty === null ? null : dirty !== '';
    const age = Date.parse((await git(['log', '-1', '--format=%cI'])) ?? '');
    g.latest_commit_age_days = Number.isFinite(age) ? Math.floor(Math.max(0, Date.now() - age) / 86400000) : null;
    try {
      const file = await stat(t.path + '/BUILD.md');
      if (file.size <= 1048576) b = buildProgress(await readFile(t.path + '/BUILD.md', 'utf8'));
    } catch { }
    let d: Deployed | null = null;
    const revision = t.release ? await deployedRevision(t.release) : null;
    if (revision) {
      const past = g.upstream && await git(['merge-base', '--is-ancestor', revision, '@{u}']) !== null ? await git(['rev-list', '--count', revision + '..@{u}']) : null;
      d = { revision, upstreamPast: past !== null && /^\d+$/.test(past) ? Number(past) : null };
    }
    e = evaluateGit(g, b, d);
  } catch { }
  if (timedOut) e = ['unknown', 'a git command timed out'];
  return { target: { id: t.id, name: t.repo, repo_name: t.repo, public_url: t.url }, state: e[0], checked_at: at, reason: e[1], git: g, build: b, probe_version: 'git-project-v2' };
}

/** The probes `collect()` runs; tests replace them to simulate an outage without waiting it out. */
export interface Probes {
  http(t: HttpTarget): Promise<Service>;
  tcp(port: number): Promise<Service>;
  certificate(host: string): Promise<Service>;
  host(repoRoot: string, home: string): Promise<HostChecks>;
  git(t: ProjectTarget, home: string): Promise<Project>;
}

export interface HostChecks {
  units: Service[];
  infrastructure: Service[];
  backupSize: Service;
}

/** Network probes in flight at once (HTTP, TCP and certificates), and repositories. */
export const networkLimit = 8;
export const repositoryLimit = 4;
export const tcpPorts = [21115, 21116, 21117];
/** Local host evidence, in order: units, Caddy, DDNS, disk, memory and the backup repository's size. */
async function hostChecks(repoRoot: string, home: string): Promise<HostChecks> {
  const unitServices = await unitChecks(units, home);
  const infrastructure: Service[] = [];
  let at = new Date().toISOString();
  const adapt = await command('/usr/local/lib/caddy/caddy', ['adapt', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile'], { home, discardStdout: true });
  const [caddy, showResult] = adapt.exitCode === 0 ? await show('caddy.service', ['ActiveState', 'Result', 'ActiveEnterTimestamp', 'ExecReload'], home) : [null, null];
  infrastructure.push(result('caddy-config', 'Caddy configuration', 'Host infrastructure', 'caddy', evaluateCaddy(adapt, caddy), at, adapt.durationMs + (showResult?.durationMs ?? 0), 'caddy-v2'));
  at = new Date().toISOString();
  const [ddns, d] = await show('cloudflare-ddns.service', ['LoadState', 'ActiveState', 'Result', 'ExecMainStatus', 'ExecMainExitTimestamp'], home);
  infrastructure.push(result('cloudflare-ddns-update', 'Cloudflare DDNS', 'Host infrastructure', 'cloudflare-ddns', ddns ? evaluateDdns(await completedFacts('cloudflare-ddns.service', ddns)) : ['unknown', 'Cloudflare DDNS status unavailable'], at, d.durationMs, 'cloudflare-ddns-v2'));
  at = new Date().toISOString();
  const disk = await command('/usr/bin/df', ['--output=pcent,avail', '/'], { home });
  infrastructure.push(result('root-disk', 'Root filesystem', 'Host capacity', 'disk', disk.exitCode === 0 ? evaluateDisk(disk.stdout) : ['unknown', 'root filesystem usage unavailable'], at, disk.durationMs, 'disk-v1'));
  infrastructure.push(await memoryProbe());
  const size = await command('/usr/bin/du', ['-skx', '--', backupRepository(repoRoot)], { home });
  const backupSize = result('backup-repository-growth', 'Backup repository size', 'Host capacity', 'capacity', evaluateBackupSize(size), new Date().toISOString(), null, 'growth-v2');
  return { units: unitServices, infrastructure, backupSize };
}

/** The backup repository's Git storage, under the configured repository root. */
export const backupRepository = (repoRoot: string): string => repoRoot + '/ubuntu-vm-backup/.git';
const defaultProbes: Probes = {
  http: t => httpProbe(t),
  tcp: port => tcpProbe(port),
  certificate: host => certificateProbe(host),
  host: hostChecks,
  git: gitProbe,
};

/**
 * One collector pass. Three lanes run side by side: network probes (at most
 * `networkLimit` in flight), local host evidence in order, and repositories (at
 * most `repositoryLimit` in flight, each repository's git calls in order). Each
 * probe keeps its own deadline and measures its own latency. Services are
 * assembled in the sequential collector's order before `snapshot()` sorts them.
 */
export async function collect(repoRoot: string, home: string, probes: Probes = defaultProbes) {
  const hosts = certificateHosts();
  const network: (() => Promise<Service>)[] = [
    ...httpTargets.map(t => () => probes.http(t)),
    ...tcpPorts.map(port => () => probes.tcp(port)),
    ...hosts.map(host => () => probes.certificate(host)),
  ];
  const [networkResults, host, projectResults] = await Promise.all([
    mapLimit(network, networkLimit, run => run()),
    probes.host(repoRoot, home),
    mapLimit(projects(repoRoot), repositoryLimit, t => probes.git(t, home)),
  ]);
  const http = networkResults.slice(0, httpTargets.length);
  const tcp = networkResults.slice(httpTargets.length, httpTargets.length + tcpPorts.length);
  const certificates = networkResults.slice(httpTargets.length + tcpPorts.length);
  const services = [...http, ...host.units, ...tcp, ...host.infrastructure, ...certificates, host.backupSize];
  return snapshot(services, projectResults);
}

export function evaluateBackupSize(size: CommandResult): Evaluation {
  if (size.exitCode !== 0) return ['unknown', 'current backup storage measurement is unavailable'];
  const kib = Number(size.stdout.trimEnd().match(/^(\d+)\t[^\r\n]+$/)?.[1]);
  if (!Number.isSafeInteger(kib) || kib <= 0) return ['unknown', 'current backup storage measurement is invalid'];
  return [kib >= 10 * 1024 * 1024 ? 'down' : kib >= 5 * 1024 * 1024 ? 'degraded' : 'operational', `backup Git storage is ${Math.round(kib / 1024)} MiB`];
}

export function evaluateMemory(meminfo: string, pressure: string): Evaluation {
  const total = Number(meminfo.match(/^MemTotal:\s+(\d+)/m)?.[1]), available = Number(meminfo.match(/^MemAvailable:\s+(\d+)/m)?.[1]);
  const stall = Number(pressure.match(/^full .*avg60=([\d.]+)/m)?.[1]);
  if (!total || !Number.isFinite(available) || !Number.isFinite(stall)) return ['unknown', 'memory pressure evidence unavailable'];
  const percent = available / total * 100;
  return [percent < 5 || stall >= 10 ? 'down' : percent < 10 || stall >= 2 ? 'degraded' : 'operational', `available memory ${Math.round(percent)}%; full-stall average ${stall.toFixed(2)}%`];
}

async function memoryProbe(): Promise<Service> {
  let e: Evaluation;
  try {
    e = evaluateMemory(await readFile('/proc/meminfo', 'utf8'), await readFile('/proc/pressure/memory', 'utf8'));
  } catch {
    e = ['unknown', 'memory pressure evidence unavailable'];
  }
  return result('memory-pressure', 'Memory pressure', 'Host capacity', 'memory', e, new Date().toISOString(), null, 'memory-v1');
}

export function evaluateCertificate(validTo: string, now = Date.now()): Evaluation {
  const days = Math.floor((Date.parse(validTo) - now) / 86400000);
  return Number.isFinite(days) ? [days < 7 ? 'down' : days < 21 ? 'degraded' : 'operational', `certificate expires in ${days} days`] : ['unknown', 'certificate expiry unavailable'];
}

export function certificateProbe(host: string): Promise<Service> {
  const at = new Date().toISOString();
  return new Promise(resolve => {
    let done = false;
    const socket = tlsConnect({ host, port: 443, servername: host, rejectUnauthorized: true });
    const finish = (e: Evaluation) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result('certificate-' + host, host + ' certificate', 'Public certificates', 'tls', e, at, null, 'tls-v1'));
    };
    const timer = setTimeout(() => finish(['down', 'certificate check timed out']), 5000);
    socket.once('secureConnect', () => finish(evaluateCertificate(socket.getPeerCertificate().valid_to)));
    socket.once('error', () => finish(['down', 'certificate validation failed']));
  });
}

async function completedFacts(unit: string, f: Facts): Promise<Facts> {
  try {
    const value = (await readFile('/var/lib/ops-success/' + unit, 'utf8')).trim();
    if (/^\d{10}$/.test(value)) return { ...f, ExecMainExitTimestamp: '@' + value };
  } catch { }
  return f;
}
