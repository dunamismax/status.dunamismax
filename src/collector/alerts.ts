import type { Snapshot, State } from '../lib/model.js';
import type { WebhookFormat } from '../lib/config.js';
export interface Alert {
  dedup_key: string;
  target_id: string;
  target_name: string;
  severity: 'critical' | 'warning';
  state: State;
  observed_at: string;
  title: string;
  public_summary: string;
}

/** Alert candidates for a snapshot. Repository checkouts are included only when `projects` is true (STATUS_ALERT_PROJECTS). */
export function alerts(s: Snapshot, projects = false): Alert[] {
  const services = s.services.map(v => ({ kind: 'service', id: v.target.id, name: v.target.name, ...v.check }));
  const repositories = projects ? s.projects.map(v => ({ kind: 'project', id: v.target.id, name: v.target.name, ...v })) : [];
  const failing = [...services, ...repositories].filter(v => v.state !== 'operational' && v.state !== 'maintenance');
  const candidates = failing.map(v => ({
    dedup_key: `${v.kind}:${v.id}:${v.state}`,
    target_id: v.id,
    target_name: v.name,
    severity: v.state === 'down' ? 'critical' as const : 'warning' as const,
    state: v.state,
    observed_at: v.checked_at,
    title: `${v.name} is ${v.state}`,
    public_summary: `${v.name} is ${v.state}: ${v.reason}`,
  }));
  return candidates.sort((a, b) => Number(b.severity === 'critical') - Number(a.severity === 'critical') || a.target_name.localeCompare(b.target_name));
}

export function webhookPayload(a: Alert) {
  return { source: 'status.dunamismax.com', severity: a.severity, state: a.state, target_id: a.target_id, target_name: a.target_name, title: a.title, public_summary: a.public_summary, observed_at: a.observed_at };
}

/** Discord incoming-webhook shape: one message, and no mention can fire whatever a name contains. */
export function discordPayload(a: Alert) {
  const text = `**${a.title}**\n${a.public_summary}\n${a.severity} · ${a.observed_at} · status.dunamismax.com`;
  return { content: [...text].slice(0, 1900).join(''), allowed_mentions: { parse: [] as string[] } };
}

export async function notify(url: string, a: Alert, format: WebhookFormat = 'json', timeoutMs = 5000): Promise<void> {
  try {
    const r = await fetch(url, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { 'Content-Type': 'application/json', 'User-Agent': 'status.dunamismax/2 alert-webhook' }, body: JSON.stringify(format === 'discord' ? discordPayload(a) : webhookPayload(a)) });
    await r.body?.cancel();
    if (r.status < 200 || r.status > 299) throw new Error('status');
  } catch {
    throw new Error('Alert webhook delivery failed');
  } // URL may contain a secret
}

export async function heartbeat(url: string, timeoutMs = 5000): Promise<void> {
  try {
    const response = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'User-Agent': 'status.dunamismax/2 collector-heartbeat' },
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error('status');
  } catch {
    throw new Error('Collector heartbeat delivery failed');
  }
}

export async function testAlert(url: string, format: WebhookFormat = 'json'): Promise<void> {
  await notify(url, {
    dedup_key: 'test:status-delivery', target_id: 'status-delivery-test', target_name: 'Dunamis Status delivery test',
    severity: 'warning', state: 'degraded', observed_at: new Date().toISOString(),
    title: 'TEST: Dunamis Status alert delivery', public_summary: 'Delivery test only. No outage was detected.',
  }, format);
}
