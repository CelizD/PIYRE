import type { Request as AccessRequest } from './authorization';
import {
  authenticateRequest,
  readJson,
  HttpError,
  type KeyRing,
} from '../../auth/src/http-security';
import { createHash } from 'node:crypto';

const shapes: Record<AccessRequest['permission'], readonly string[]> = {
  CUSTOMER_ORDER: ['permission', 'tenant', 'branch', 'order'],
  MERCHANT_ORDERS: ['permission', 'tenant', 'branch'],
  MERCHANT_STOCK: ['permission', 'tenant', 'branch'],
  FINANCE_READ: ['permission', 'tenant'],
  SUPPORT_SUMMARY: ['permission', 'tenant', 'branch', 'grant'],
};
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export function parseAccess(value: unknown): AccessRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400);
  const data = value as Record<string, unknown>;
  const permission = data.permission;
  if (typeof permission !== 'string' || !Object.hasOwn(shapes, permission))
    throw new HttpError(400);
  const fields = shapes[permission as AccessRequest['permission']];
  if (
    Object.keys(data).length !== fields.length ||
    fields.some(
      (k) =>
        !Object.hasOwn(data, k) ||
        (k !== 'permission' && (typeof data[k] !== 'string' || !uuid.test(data[k] as string))),
    )
  )
    throw new HttpError(400);
  return data as AccessRequest;
}
type Dependencies = {
  origin: string;
  keys: KeyRing;
  admit: (digest: string) => Promise<boolean>;
  execute: (
    bearer: string,
    scope: AccessRequest,
  ) => Promise<ReadonlyArray<Record<string, unknown>>>;
  audit: (event: Readonly<{ event: 'access'; status: number }>) => void;
};
export async function secureAccess(req: Request, deps: Dependencies): Promise<Response> {
  let status = 200;
  let body: unknown;
  try {
    const bearer = authenticateRequest(req, deps.origin, deps.keys);
    // Hash high-entropy bearer; never trust spoofable IP or arbitrary forwarded headers.
    if (!(await deps.admit(createHash('sha256').update(bearer).digest('hex'))))
      throw new HttpError(429);
    const request = parseAccess(await readJson(req));
    try {
      body = { data: await deps.execute(bearer, request) };
    } catch {
      throw new HttpError(403);
    }
  } catch (error) {
    status = error instanceof HttpError ? error.status : 503;
    body = { error: status === 503 ? 'UNAVAILABLE' : 'REQUEST_DENIED' };
  }
  // Only allowlisted static fields; no request, token, url, exception or payload.
  deps.audit({ event: 'access', status });
  return Response.json(body, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(status === 429 ? { 'Retry-After': '60' } : {}),
    },
  });
}
