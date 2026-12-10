import { health } from '@piyre/observability';
import { loadConfig } from '@piyre/config';
export const dynamic = 'force-dynamic';
export function GET() {
  loadConfig();
  return Response.json(health('merchant'), { headers: { 'Cache-Control': 'no-store' } });
}
