import { readiness } from '@piyre/observability';
import { loadConfig } from '@piyre/config';
export const dynamic = 'force-dynamic';
export function GET() {
  loadConfig();
  return Response.json(readiness('customer', true), { headers: { 'Cache-Control': 'no-store' } });
}
