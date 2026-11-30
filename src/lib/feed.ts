// The Atom feed of incidents and maintenance (/incidents.atom). Pure: it
// formats rows the web role already reads and publishes nothing beyond what
// the /incidents page shows.
import { displayTime, type FeedEntry } from './model.js';

/** XML text: the five escapes, and no character XML 1.0 forbids. */
export function xml(text: string): string {
  return text
    .replace(/[^\t\n\r -퟿-�\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const words = (state: string) => state.replace(/_/g, ' ');

/** The entry's text: the same facts as its row on /incidents. */
export function entryText(e: FeedEntry): string {
  const affected = e.affected_targets.length ? e.affected_targets.join(', ') : 'none listed';
  const times = e.kind === 'incident'
    ? `Started ${displayTime(e.starts_at)}; ${e.ends_at ? 'resolved ' + displayTime(e.ends_at) : 'not resolved'}.`
    : `From ${displayTime(e.starts_at)} to ${e.ends_at ? displayTime(e.ends_at) : 'unknown'}.`;
  const lines = [`${e.kind === 'incident' ? 'Incident' : 'Maintenance'}: ${words(e.state)}. Affected: ${affected}.`, times];
  if (e.public_notes) lines.push('', e.public_notes);
  return lines.join('\n');
}

/**
 * An Atom 1.0 document. Entry IDs are tag URIs from each row's own ID, so they
 * never change when a title or state is edited; times are UTC.
 */
export function atom(entries: FeedEntry[], origin: string, now: number): string {
  const sorted = [...entries].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at) || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
  const updated = sorted[0]?.updated_at ?? new Date(now).toISOString();
  const page = origin + '/incidents';
  const body = sorted.map(e => [
    '  <entry>',
    `    <id>tag:status.dunamismax.com,2026:${e.kind}/${xml(e.id)}</id>`,
    `    <title>${xml((e.kind === 'incident' ? 'Incident: ' : 'Maintenance: ') + e.title)}</title>`,
    `    <link rel="alternate" type="text/html" href="${xml(page)}"/>`,
    `    <published>${e.starts_at}</published>`,
    `    <updated>${e.updated_at}</updated>`,
    `    <category term="${xml(e.kind)}"/>`,
    `    <content type="text">${xml(entryText(e))}</content>`,
    '  </entry>',
  ].join('\n'));
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    '  <id>tag:status.dunamismax.com,2026:incidents</id>',
    '  <title>Dunamis Status incidents and maintenance</title>',
    `  <link rel="self" type="application/atom+xml" href="${xml(origin + '/incidents.atom')}"/>`,
    `  <link rel="alternate" type="text/html" href="${xml(page)}"/>`,
    `  <updated>${updated}</updated>`,
    '  <author><name>Dunamis Status</name></author>',
    ...body,
    '</feed>',
    '',
  ].join('\n');
}
