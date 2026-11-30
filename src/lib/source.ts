import type pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { and, desc, gte, lt, sql } from 'drizzle-orm';
// Only the four web-readable models; grants, not this import list, enforce it.
import { rollups, incidents, maintenanceWindows, deploymentEvents } from '../db/schema.js';
import { addDays, estDay, estDayStart, snapshot, states, timestamp, type DailyCount, type FeedEntry, type Snapshot, type Incident, type Maintenance, type Deployment, type State } from './model.js';
export interface Source { latest(): Promise<Snapshot | null>; ping(): Promise<void>; incidents(): Promise<Incident[]>; maintenance(): Promise<Maintenance[]>; feed(): Promise<FeedEntry[]>; deployments(): Promise<Deployment[]>; history(days: number, now: number): Promise<DailyCount[]> }
/**
 * One cached value: concurrent callers with the same key share a single load
 * while it is in flight, and its result is kept until the key changes. A
 * rejected load is dropped, so the next call retries; a failure is never cached.
 */
export class Shared<T> {
  private entry: { key: string; value: Promise<T> } | null = null;
  get(key: string, load: () => Promise<T>): Promise<T> {
    if (this.entry?.key === key) return this.entry.value;
    const entry = { key, value: load() };
    this.entry = entry;
    entry.value.catch(() => {
      if (this.entry === entry) this.entry = null;
    });
    return entry.value;
  }
}

/** What daily history needs from the database. */
export interface HistoryReads {
  /** Per-day, per-target state counts for EST days in [from, to). */
  counts(from: string, to: string): Promise<DailyCount[]>;
  /** An identifier that changes whenever a snapshot is stored; null with none. */
  latestRollup(): Promise<string | null>;
}

/**
 * Daily history with two caches. Finished days never change, so they are
 * aggregated once per EST day and window. Today's counts change only when the
 * collector stores a snapshot, so they are reused until a newer rollup exists
 * or the EST day changes; a page never shows older data than a fresh read.
 */
export class DailyHistory {
  private past = new Shared<DailyCount[]>();
  private today = new Shared<DailyCount[]>();
  constructor(private reads: HistoryReads) {}
  async history(days: number, now: number): Promise<DailyCount[]> {
    const today = estDay(now);
    const first = addDays(today, 1 - days);
    const tomorrow = addDays(today, 1);
    const past = this.past.get(first + '/' + today, () => this.reads.counts(first, today));
    const latest = await this.reads.latestRollup();
    const current = this.today.get(today + '/' + (latest ?? 'none'), () => this.reads.counts(today, tomorrow));
    return [...await past, ...await current];
  }
}

export class PostgresSource implements Source {
  private db: NodePgDatabase;
  private daily: DailyHistory;
  constructor(pool: pg.Pool) {
    this.db = drizzle({ client: pool });
    this.daily = new DailyHistory({ counts: (from, to) => this.counts(from, to), latestRollup: () => this.latestRollup() });
  }
  history(days: number, now: number): Promise<DailyCount[]> {
    return this.daily.history(days, now);
  }
  /** The newest rollup's ID: identity IDs only grow, so any stored snapshot changes it. */
  private async latestRollup(): Promise<string | null> {
    const rows = await this.db.select({ id: sql<string | null>`max(${rollups.id})::text` }).from(rollups);
    return rows[0]?.id ?? null;
  }
  /** Per-day, per-target state counts for EST days in [from, to). */
  private async counts(from: string, to: string): Promise<DailyCount[]> {
    if (from >= to) return [];
    const day = sql`to_char((${rollups.checked_at} AT TIME ZONE 'UTC') - interval '5 hours', 'YYYY-MM-DD')`;
    const service = sql`jsonb_array_elements(${rollups.snapshot}->'services')`;
    const rows = await this.db.select({ day: sql<string>`${day}`, target_id: sql<string>`s.value->'target'->>'id'`, state: sql<string>`s.value->'check'->>'state'`, samples: sql<number>`count(*)::int` })
      .from(rollups).crossJoinLateral(sql`${service} AS s(value)`)
      .where(and(gte(rollups.checked_at, estDayStart(from)), lt(rollups.checked_at, estDayStart(to))))
      .groupBy(sql`1`, sql`2`, sql`3`);
    return rows.filter((r): r is DailyCount => typeof r.target_id === 'string' && (states as readonly string[]).includes(r.state)).map(r => ({ ...r, state: r.state as State, samples: Number(r.samples) }));
  }
  async ping() { await this.db.execute(sql`SELECT 1`); }
  async latest(): Promise<Snapshot | null> {
    const rows = await this.db.select({ snapshot: rollups.snapshot }).from(rollups).orderBy(desc(rollups.checked_at), desc(rollups.id)).limit(1);
    const s=rows[0]?.snapshot; return s ? snapshot(s.services, s.projects, s.checked_at) : null;
  }
  async incidents(): Promise<Incident[]> {
    const t = incidents;
    const rows = await this.db.select({ title: t.title, affected_targets: t.affected_targets, state: t.state, started_at: t.started_at, resolved_at: t.resolved_at, public_notes: t.public_notes }).from(t).orderBy(desc(t.started_at), desc(t.id)).limit(25);
    return rows.map(r=>({...r, started_at:timestamp(r.started_at), resolved_at:r.resolved_at ? timestamp(r.resolved_at):null}));
  }
  async maintenance(): Promise<Maintenance[]> {
    const t = maintenanceWindows;
    const rows = await this.db.select({ title: t.title, affected_targets: t.affected_targets, state: t.state, starts_at: t.starts_at, ends_at: t.ends_at, public_notes: t.public_notes }).from(t).where(gte(t.ends_at, sql`now()-interval '30 days'`)).orderBy(desc(t.starts_at), desc(t.id)).limit(25);
    return rows.map(r=>({...r,starts_at:timestamp(r.starts_at),ends_at:timestamp(r.ends_at)}));
  }
  /** The same rows as incidents() and maintenance(), with their IDs and last update, for the Atom feed. */
  async feed(): Promise<FeedEntry[]> {
    const i = incidents, m = maintenanceWindows;
    const [open, windows] = await Promise.all([
      this.db.select({ id: sql<string>`${i.id}::text`, title: i.title, affected_targets: i.affected_targets, state: i.state, starts_at: i.started_at, ends_at: i.resolved_at, public_notes: i.public_notes, updated_at: i.updated_at }).from(i).orderBy(desc(i.started_at), desc(i.id)).limit(25),
      this.db.select({ id: sql<string>`${m.id}::text`, title: m.title, affected_targets: m.affected_targets, state: m.state, starts_at: m.starts_at, ends_at: m.ends_at, public_notes: m.public_notes, updated_at: m.updated_at }).from(m).where(gte(m.ends_at, sql`now()-interval '30 days'`)).orderBy(desc(m.starts_at), desc(m.id)).limit(25),
    ]);
    const entry = (kind: FeedEntry['kind']) => (r: (typeof open)[number]): FeedEntry => ({ kind, ...r, starts_at: timestamp(r.starts_at), ends_at: r.ends_at ? timestamp(r.ends_at) : null, updated_at: timestamp(r.updated_at) });
    return [...open.map(entry('incident')), ...windows.map(entry('maintenance'))];
  }
  async deployments(): Promise<Deployment[]> {
    const t = deploymentEvents;
    const rows = await this.db.select({ service_id: t.service_id, repo_name: t.repo_name, commit_sha: t.commit_sha, environment: t.environment, deployed_at: t.deployed_at, public_summary: t.public_summary }).from(t).orderBy(desc(t.deployed_at), desc(t.id)).limit(50);
    return rows.map(r=>({...r,deployed_at:timestamp(r.deployed_at)}));
  }
}
