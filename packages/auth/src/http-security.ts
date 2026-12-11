import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE = '__Host-piyre-session';
export const CSRF_COOKIE = '__Host-piyre-csrf';
export class HttpError extends Error {
  constructor(readonly status: number) {
    super('REQUEST_DENIED');
  }
}
export function securityHeaders(nonce: string, development = false): Record<string, string> {
  if (!/^[A-Za-z0-9+/=]{20,64}$/.test(nonce)) throw new Error('Invalid nonce');
  return {
    'Content-Security-Policy': [
      "default-src 'none'",
      "script-src 'self' 'nonce-" +
        nonce +
        "' 'strict-dynamic'" +
        (development ? " 'unsafe-eval'" : ''),
      "style-src 'self' 'nonce-" + nonce + "'",
      "img-src 'self' data:",
      "font-src 'self'",
      "connect-src 'self'" + (development ? ' ws://127.0.0.1:* ws://localhost:*' : ''),
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'Strict-Transport-Security': 'max-age=31536000',
    'Cache-Control': 'no-store',
  };
}
export function newNonce(): string {
  return randomBytes(24).toString('base64');
}

export type KeyRing = Readonly<{ current: Uint8Array; previous?: Uint8Array }>;
export function securityConfig(env: Record<string, string | undefined>) {
  if (
    env.PIYRE_MODE !== 'sandbox' ||
    env.COLLECTION_LIVE !== 'false' ||
    env.PAYOUT_LIVE !== 'false' ||
    env.SCHEDULED_PAYOUTS !== 'false' ||
    env.PIYRE_HTTP_AUTH !== 'true'
  )
    throw new HttpError(503);
  try {
    const origin = new URL(env.PIYRE_HTTP_ORIGIN ?? '');
    const db = new URL(env.PIYRE_BROKER_DATABASE_URL ?? '');
    const key = env.PIYRE_CSRF_KEY ?? '';
    const previous = env.PIYRE_CSRF_PREVIOUS_KEY;
    if (
      origin.protocol !== 'https:' ||
      origin.origin !== env.PIYRE_HTTP_ORIGIN ||
      origin.username ||
      origin.password ||
      !['postgres:', 'postgresql:'].includes(db.protocol) ||
      !db.username ||
      !db.password ||
      db.searchParams.get('sslmode') !== 'verify-full' ||
      db.searchParams.size !== 1 ||
      db.hash ||
      !/^[a-f0-9]{64}$/.test(key) ||
      /^([a-f0-9])\1+$/.test(key) ||
      (previous !== undefined &&
        (!/^[a-f0-9]{64}$/.test(previous) ||
          previous === key ||
          /^([a-f0-9])\1+$/.test(previous))) ||
      key === env.PIYRE_AUTH_CONTACT_PEPPER ||
      (previous !== undefined && previous === env.PIYRE_AUTH_CONTACT_PEPPER) ||
      env.PIYRE_BROKER_DATABASE_URL === env.DATABASE_URL
    )
      throw new Error();
    const keys: KeyRing = {
      current: Buffer.from(key, 'hex'),
      ...(previous ? { previous: Buffer.from(previous, 'hex') } : {}),
    };
    return { origin: origin.origin, databaseUrl: db.href, keys };
  } catch {
    throw new HttpError(503);
  }
}
function mac(key: Uint8Array, bearer: string, nonce: string): string {
  return createHmac('sha256', key)
    .update(JSON.stringify(['csrf:v1', bearer, nonce]))
    .digest('hex');
}
function equal(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
function bearerValid(value: string): boolean {
  return value.length <= 3800 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value);
}
/** Only call after successful server-side login/rotation. No route exposes issuance yet. */
export function sessionCookies(bearer: string, keys: KeyRing, seconds: number): string[] {
  if (!bearerValid(bearer) || !Number.isInteger(seconds) || seconds < 1 || seconds > 300)
    throw new HttpError(400);
  const nonce = randomBytes(24).toString('hex');
  const token = nonce + '.' + mac(keys.current, bearer, nonce);
  const base = '; Path=/; Secure; SameSite=Strict; Max-Age=' + seconds;
  return [SESSION_COOKIE + '=' + bearer + base + '; HttpOnly', CSRF_COOKIE + '=' + token + base];
}
export function clearSessionCookies(): string[] {
  const base = '=; Path=/; Secure; SameSite=Strict; Max-Age=0';
  return [SESSION_COOKIE + base + '; HttpOnly', CSRF_COOKIE + base];
}
function cookies(header: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!header || header.length > 8192) throw new HttpError(401);
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const name = part.slice(0, i).trim();
    if (name !== SESSION_COOKIE && name !== CSRF_COOKIE) continue;
    if (map.has(name)) throw new HttpError(403);
    map.set(name, part.slice(i + 1).trim());
  }
  return map;
}
export function authenticateRequest(req: Request, origin: string, keys: KeyRing): string {
  if (req.method !== 'POST') throw new HttpError(405);
  if (
    req.headers.get('origin') !== origin ||
    req.headers.get('sec-fetch-site') === 'cross-site' ||
    req.headers.has('authorization')
  )
    throw new HttpError(403);
  const jar = cookies(req.headers.get('cookie'));
  const bearer = jar.get(SESSION_COOKIE);
  if (!bearer || !bearerValid(bearer)) throw new HttpError(401);
  const token = jar.get(CSRF_COOKIE);
  const header = req.headers.get('x-csrf-token');
  if (!token || !header || !/^[a-f0-9]{48}\.[a-f0-9]{64}$/.test(token) || !equal(token, header))
    throw new HttpError(403);
  const [nonce, signature] = token.split('.') as [string, string];
  if (
    !equal(signature, mac(keys.current, bearer, nonce)) &&
    (!keys.previous || !equal(signature, mac(keys.previous, bearer, nonce)))
  )
    throw new HttpError(403);
  return bearer;
}
export async function readJson(req: Request): Promise<unknown> {
  if (req.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    throw new HttpError(415);
  const length = req.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > 4096)) throw new HttpError(413);
  const reader = req.body?.getReader();
  if (!reader) throw new HttpError(400);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4096) {
        await reader.cancel();
        throw new HttpError(413);
      }
      chunks.push(value);
    }
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
    ) as unknown;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400);
  } finally {
    reader.releaseLock();
  }
}
