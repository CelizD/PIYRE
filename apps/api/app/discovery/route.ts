import {
  acquireDiscoverySlot,
  createDiscoveryPool,
  discoveryParameters,
  searchDiscovery,
  revalidatedResponse,
} from '@piyre/db';
import { loadConfig } from '@piyre/config';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  let params: ReturnType<typeof discoveryParameters>;
  try {
    params = discoveryParameters(new URL(request.url));
  } catch {
    return Response.json(
      { error: 'invalid_query' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  const url = process.env.DISCOVERY_DATABASE_URL;
  if (!url || !/^postgres(ql)?:\/\//.test(url))
    return Response.json(
      { error: 'unavailable' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  const release = acquireDiscoverySlot();
  if (!release)
    return Response.json(
      { error: 'busy' },
      { status: 429, headers: { 'Cache-Control': 'no-store', 'Retry-After': '1' } },
    );
  const pool = createDiscoveryPool(url);
  try {
    loadConfig();
    const rows = await searchDiscovery(pool, params);
    return revalidatedResponse(
      JSON.stringify({ items: rows, limit: params[8], offset: params[9] }),
      'application/json; charset=utf-8',
      request.headers.get('if-none-match'),
    );
  } catch {
    return Response.json(
      { error: 'unavailable' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  } finally {
    try {
      await pool.end();
    } finally {
      release();
    }
  }
}
