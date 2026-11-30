import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals }) => {
  const { source } = locals.status;
  try {
    // Read together, as the /incidents page does; the response is unchanged.
    const [incidents, maintenance] = await Promise.all([source.incidents(), source.maintenance()]);
    return Response.json({ incidents, maintenance });
  }
  catch { return Response.json({ error: 'status data unavailable' }, { status: 503 }); }
};
