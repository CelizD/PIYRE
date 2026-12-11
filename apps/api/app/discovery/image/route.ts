import {
  acquireDiscoverySlot,
  createDiscoveryPool,
  readDiscoveryImage,
  revalidatedResponse,
} from '@piyre/db';
import { loadConfig } from '@piyre/config';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  const p = new URL(request.url).searchParams;
  const ref = p.get('id');
  const headers = { 'Cache-Control': 'no-store' };
  if (
    !ref ||
    p.size !== 1 ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref)
  )
    return Response.json({ error: 'invalid_query' }, { status: 400, headers });
  const url = process.env.DISCOVERY_DATABASE_URL;
  if (!url || !/^postgres(ql)?:\/\//.test(url))
    return Response.json({ error: 'unavailable' }, { status: 503, headers });
  const release = acquireDiscoverySlot();
  if (!release)
    return Response.json(
      { error: 'busy' },
      { status: 429, headers: { 'Cache-Control': 'no-store', 'Retry-After': '1' } },
    );
  const pool = createDiscoveryPool(url);
  try {
    loadConfig();
    const png = await readDiscoveryImage(pool, ref);
    if (!png) return Response.json({ error: 'not_found' }, { status: 404, headers });
    return revalidatedResponse(png, 'image/png', request.headers.get('if-none-match'));
  } catch {
    return Response.json({ error: 'unavailable' }, { status: 503, headers });
  } finally {
    try {
      await pool.end();
    } finally {
      release();
    }
  }
}
