import { health } from '@piyre/observability';
import { loadConfig } from '@piyre/config';
export const dynamic = 'force-dynamic';
export function GET() {
  loadConfig();
  return Response.json(health('customer'), { headers: { 'Cache-Control': 'no-store' } });
}
