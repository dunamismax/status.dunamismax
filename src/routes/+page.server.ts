import { error } from '@sveltejs/kit';
import { estDay } from '#lib/model.js';
import { current, history, records } from '#lib/web.js';
import { indexHistory, notices, overview } from '#lib/view.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  const status = locals.status;
  const latest = await current(status).catch(() => error(503, 'Status history is unavailable'));
  // History and the incident records are supplementary: their failure never fails the overview.
  const [rows, stored] = await Promise.all([history(status), records(status)]);
  const h = indexHistory(rows, estDay(status.now));
  return {
    title: 'Dunamis Status', refresh: true, notice: latest.notice,
    overview: overview(latest.snapshot, latest.freshness, h),
    notices: stored && notices(stored.incidents, stored.maintenance, status.now),
  };
};
