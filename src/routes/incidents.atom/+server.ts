import { atom } from '#lib/feed.js';
import type { RequestHandler } from './$types';

/** Incidents and maintenance as Atom: the rows /incidents shows, or a redacted 503. */
export const GET: RequestHandler = async ({ locals, url }) => {
  const { source, now } = locals.status;
  try {
    const entries = await source.feed();
    return new Response(atom(entries, url.origin, now), { headers: { 'Content-Type': 'application/atom+xml; charset=utf-8' } });
  } catch {
    return new Response('status data unavailable\n', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
};
