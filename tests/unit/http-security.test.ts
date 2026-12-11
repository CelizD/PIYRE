import { describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  newNonce,
  securityHeaders,
  sessionCookies,
  clearSessionCookies,
  securityConfig,
  authenticateRequest,
  type KeyRing,
} from '../../packages/auth/src/http-security';
import { secureAccess, parseAccess } from '../../packages/db/src/http-access';
const origin = 'https://sandbox.example.invalid';
const bearer = 'header.payload.signature';
const keys: KeyRing = { current: randomBytes(32) };
const tenant = 'b5c5ee9b-ed1b-4b67-aa52-d104a08bacdb';
const scope = { permission: 'FINANCE_READ', tenant };
const issued = sessionCookies(bearer, keys, 60).map((x) => x.split(';')[0]!);
const csrf = issued[1]!.split('=')[1]!;
function req(body = JSON.stringify(scope), override: Record<string, string> = {}) {
  return new Request(origin + '/api/access', {
    method: 'POST',
    headers: {
      origin,
      cookie: issued.join('; '),
      'x-csrf-token': csrf,
      'content-type': 'application/json',
      ...override,
    },
    body,
  });
}
function deps() {
  return {
    origin,
    keys,
    admit: vi.fn(async () => true),
    execute: vi.fn(async () => [{ ok: true }]),
    audit: vi.fn(),
  };
}
describe('F03.04 HTTP boundary', () => {
  it('nonce strict CSP, no inline/eval, headers', () => {
    const a = newNonce(),
      b = newNonce();
    expect(a).not.toBe(b);
    const h = securityHeaders(a);
    expect(h['Content-Security-Policy']).toContain("'nonce-" + a + "'");
    expect(h['Content-Security-Policy']).not.toMatch(/unsafe-inline|unsafe-eval/);
    expect(h['Content-Security-Policy']).toContain("frame-ancestors 'none'");
    expect(h['Strict-Transport-Security']).toBe('max-age=31536000');
  });
  it('secure host-only session cookie and deletion', () => {
    const c = sessionCookies(bearer, keys, 60);
    expect(c[0]).toContain('HttpOnly');
    expect(c[1]).not.toContain('HttpOnly');
    for (const x of [...c, ...clearSessionCookies()]) {
      expect(x).toContain('Secure');
      expect(x).toContain('SameSite=Strict');
      expect(x).not.toContain('Domain=');
    }
    expect(() => sessionCookies('invalid; cookie', keys, 60)).toThrow();
  });
  it('accepts valid session-bound CSRF and authorized operation', async () => {
    const d = deps();
    const r = await secureAccess(req(), d);
    expect(r.status).toBe(200);
    expect(d.execute).toHaveBeenCalledWith(bearer, scope);
    expect(d.audit).toHaveBeenCalledWith({ event: 'access', status: 200 });
  });
  it.each([
    { origin: 'https://evil.invalid' },
    { origin: 'null' },
    { 'sec-fetch-site': 'cross-site' },
    { 'x-csrf-token': 'wrong' },
    { authorization: 'Bearer injected' },
    { cookie: issued.join('; ') + '; ' + issued[0] },
    { cookie: issued.join('; ').replace(bearer, 'other.payload.signature') },
  ])('denies forged or cross-origin request %j', async (headers) => {
    const d = deps();
    expect((await secureAccess(req(undefined, headers as Record<string, string>), d)).status).toBe(
      403,
    );
    expect(d.admit).not.toHaveBeenCalled();
    expect(d.execute).not.toHaveBeenCalled();
  });
  it('rotates signing keys explicitly, removing old key invalidates old token', () => {
    const current = randomBytes(32);
    expect(authenticateRequest(req(), origin, { current, previous: keys.current })).toBe(bearer);
    expect(() => authenticateRequest(req(), origin, { current })).toThrow();
  });
  it.each([
    { ...scope, actor: 'owner' },
    { ...scope, role: 'OWNER' },
    { ...scope, tenant: '<script>alert(1)</script>' },
    { permission: '__proto__', tenant },
    [],
    null,
  ])('rejects extra fields, malformed input and XSS payload %j', (value) => {
    expect(() => parseAccess(value)).toThrow();
  });
  it('bounded body and media type, malformed JSON', async () => {
    for (const [r, status] of [
      [req('x'.repeat(4097)), 413],
      [req('{'), 400],
      [req('{}', { 'content-type': 'text/plain' }), 415],
    ] as const) {
      const d = deps();
      expect((await secureAccess(r, d)).status).toBe(status);
      expect(d.execute).not.toHaveBeenCalled();
    }
  });
  it('rate limit and fail-closed outage, redacted logs and no provider calls', async () => {
    const d = deps();
    d.admit.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('private credential'));
    expect((await secureAccess(req(), d)).status).toBe(429);
    const r = await secureAccess(req(), d);
    expect(r.status).toBe(503);
    expect(await r.text()).not.toContain('private credential');
    expect(d.execute).not.toHaveBeenCalled();
    expect(JSON.stringify(d.audit.mock.calls)).not.toContain(bearer);
  });
  it('default disabled, refuses insecure configuration, distinct secrets', () => {
    const value = {
      PIYRE_MODE: 'sandbox',
      COLLECTION_LIVE: 'false',
      PAYOUT_LIVE: 'false',
      SCHEDULED_PAYOUTS: 'false',
      PIYRE_HTTP_AUTH: 'true',
      PIYRE_HTTP_ORIGIN: origin,
      PIYRE_BROKER_DATABASE_URL:
        'postgresql://fixture:synthetic@db.example.invalid/piyre?sslmode=verify-full',
      PIYRE_CSRF_KEY: randomBytes(32).toString('hex'),
    };
    expect(() => securityConfig({})).toThrow();
    expect(securityConfig(value).origin).toBe(origin);
    expect(() =>
      securityConfig({ ...value, PIYRE_HTTP_ORIGIN: 'http://example.invalid' }),
    ).toThrow();
    expect(() =>
      securityConfig({ ...value, PIYRE_AUTH_CONTACT_PEPPER: value.PIYRE_CSRF_KEY }),
    ).toThrow();
    expect(() =>
      securityConfig({
        ...value,
        PIYRE_BROKER_DATABASE_URL: 'postgresql://fixture:synthetic@db.example.invalid/piyre',
      }),
    ).toThrow();
  });
});
