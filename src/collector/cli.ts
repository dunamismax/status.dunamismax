import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { mkdir, lstat } from 'node:fs/promises';
import { database } from '../lib/db.js';
import { config } from '../lib/config.js';
import { timestamp, type Deployment } from '../lib/model.js';
import { collect, recordCompletedRun } from './probes.js';
import { recordSnapshot, recordDeployment, sendAlerts, prune } from './writer.js';
import { heartbeat, notify, testAlert } from './alerts.js';
/** Where a failed command went wrong, so the journal says where to look. */
export type FailureKind = 'configuration' | 'database' | 'already-running' | 'probe' | 'delivery';
export class Failure extends Error {
  constructor(readonly kind: FailureKind) {
    super(kind);
  }
}

/** Runs one stage; any error from it becomes that stage's failure, and no library message survives. */
async function stage<T>(kind: FailureKind, work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw new Failure(kind);
  }
}

// Fixed strings only: never a library's error message, a URL, an environment value or a path.
const hints: Record<FailureKind, string> = {
  'configuration': 'configuration (check the arguments and the settings files)',
  'database': 'database (check PostgreSQL and the role settings)',
  'already-running': 'already running (another collector run holds the lock)',
  'probe': 'probe (the collection pass itself failed)',
  'delivery': 'delivery (an alert or delivery test was not accepted)',
};

/** The journal line for a failed command. */
export function failureMessage(error: unknown): string {
  if (error instanceof Failure) return 'Status command failed: ' + hints[error.kind] + '.';
  return 'Status command failed; verify configuration, database access, and probe availability.';
}

export function deployment(args: string[], env: NodeJS.ProcessEnv = process.env): Deployment {
  const options: Record<string, string> = {};
  const keys = ['service-id', 'repo-name', 'commit-sha', 'environment', 'deployed-at', 'summary'];
  for (let i = 0;i < args.length;i++) {
    const arg = args[i]!;
    const m = arg.match(/^--([a-z-]+)(?:=(.*))?$/);
    if (!m || !keys.includes(m[1]!)) throw new Error('Invalid deployment option');
    const value = m[2] ?? args[++i];
    if (value === undefined || value.startsWith('--')) throw new Error('Missing deployment option value');
    options[m[1]!] = value;
  }
  const get = (key: string, variable: string) => options[key]?.trim() || env['STATUS_DEPLOYMENT_' + variable]?.trim() || null;
  const service_id = get('service-id', 'SERVICE_ID'), repo_name = get('repo-name', 'REPO_NAME'), commit_sha = get('commit-sha', 'COMMIT_SHA'), environment = get('environment', 'ENVIRONMENT') ?? 'production';
  for (const v of [service_id, repo_name, environment])
    if (v && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v)) throw new Error('Invalid deployment identifier');
  if (commit_sha && !/^[a-f\d]{7,64}$/i.test(commit_sha)) throw new Error('Invalid deployment commit');
  const public_summary = get('summary', 'PUBLIC_SUMMARY') ?? `${service_id ?? repo_name ?? 'service'} deployed to ${environment}`;
  if ([...public_summary].length > 500 || /[\x00-\x1f\x7f]/.test(public_summary)) throw new Error('Invalid deployment summary');
  return { service_id, repo_name, commit_sha, environment, deployed_at: timestamp(get('deployed-at', 'DEPLOYED_AT') ?? new Date().toISOString()), public_summary };
}

export async function main(args: string[]) {
  const mode = args[0];
  if (args.includes('--help')) {
    console.log('Usage: status collect [--dry-run|--no-notify] | record-deployment [--service-id ID --repo-name NAME --commit-sha SHA --environment NAME --deployed-at RFC3339 --summary TEXT] | test-delivery alert|heartbeat');
    return;
  }
  const c = await stage('configuration', () => {
    if (process.env.STATUS_ENV_FILE) process.loadEnvFile(process.env.STATUS_ENV_FILE);
    return config();
  });
  if (mode === 'test-delivery') {
    const url = await stage('configuration', () => {
      if (args.length !== 2) throw new Error('Expected one delivery test');
      const destination = args[1] === 'alert' ? c.webhook : args[1] === 'heartbeat' ? c.heartbeat : null;
      if (!destination) throw new Error('Test destination is unavailable');
      return destination;
    });
    await stage('delivery', () => args[1] === 'alert' ? testAlert(url, c.webhookFormat) : heartbeat(url));
    console.log(`${args[1]} test endpoint accepted the request`);
    return;
  }
  const home = await stage('configuration', async () => {
    if (mode !== 'collect' && mode !== 'record-deployment') throw new Error('Invalid command');
    if (mode === 'collect' && args.slice(1).some(v => !['--dry-run', '--no-notify'].includes(v))) throw new Error('Invalid collect option');
    return mode === 'collect' ? await childHome() : null;
  });
  if (mode === 'collect' && args.includes('--dry-run')) {
    const s = await stage('probe', () => collect(c.repoRoot, home!));
    console.log(JSON.stringify(s));
    return;
  }
  const record = await stage('configuration', () => {
    if (!process.env.PGDATABASE || !process.env.PGUSER) throw new Error('Database is required');
    return mode === 'record-deployment' ? deployment(args.slice(1)) : null;
  });
  const pool = database();
  const db = await stage('database', () => pool.connect()).catch(async (error) => {
    await pool.end();
    throw error;
  });
  try {
    if (record) {
      await stage('database', () => recordDeployment(db, record));
      console.log('recorded deployment');
      return;
    }
    const { rows } = await stage('database', () => db.query<{
      locked: boolean;
    }>('SELECT pg_try_advisory_lock(193701,1) AS locked'));
    if (!rows[0]?.locked) throw new Failure('already-running');
    try {
      const s = await stage('probe', () => collect(c.repoRoot, home!));
      await stage('database', () => recordSnapshot(db, s));
      const pruned = await stage('database', () => prune(db, c.retention));
      const quiet = args.includes('--no-notify');
      let heartbeatStatus = quiet ? 'skipped' : 'not-configured';
      if (!quiet && c.heartbeat) {
        try {
          await heartbeat(c.heartbeat);
          heartbeatStatus = 'sent';
        } catch {
          console.error('Collector heartbeat delivery failed');
          heartbeatStatus = 'failed';
        }
      }
      // A rejected webhook is a delivery failure; anything else in the alert pass is the database's.
      const deliver = (url: string, a: Parameters<typeof notify>[1]) => stage('delivery', () => notify(url, a, c.webhookFormat));
      const sent = quiet ? 0 : await stage('database', () => sendAlerts(db, s, c, deliver));
      // Only a run that finished everything counts as completed for the next run's collector-run check.
      await stage('configuration', () => recordCompletedRun(home!));
      console.log(`stored snapshot: overall=${s.overall_state} services=${s.services.length} projects=${s.projects.length} alerts_sent=${sent} heartbeat=${heartbeatStatus} pruned_check_runs=${pruned}`);
    } finally {
      await db.query('SELECT pg_advisory_unlock(193701,1)').catch(() => undefined);
    }
  } finally {
    db.release();
    await pool.end();
  }
}

async function childHome() {
  const home = process.env.STATE_DIRECTORY || `/tmp/status-collector-${process.getuid?.() ?? 'local'}`;
  await mkdir(home, { mode: 0o700, recursive: true });
  const s = await lstat(home);
  if (s.isSymbolicLink() || !s.isDirectory() || s.uid !== process.getuid?.() || (s.mode & 0o077) !== 0)
    throw new Error('Collector home must be private');
  return home;
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(failureMessage(error));
    process.exitCode = 1;
  });
