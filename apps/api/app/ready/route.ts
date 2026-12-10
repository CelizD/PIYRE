import { readiness } from '@piyre/observability';
import { loadConfig } from '@piyre/config';
import { databaseReady } from '@piyre/db';
export const dynamic = 'force-dynamic';
export async function GET() {
  const ready = await databaseReady(loadConfig().databaseUrl);
  return Response.json(readiness('api', ready), {
    status: ready ? 200 : 503,
    headers: { 'Cache-Control': 'no-store' },
  });
}
