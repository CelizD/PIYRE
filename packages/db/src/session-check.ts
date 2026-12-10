import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { SupabaseIdentityProvider } from '../../auth/src/index';
import { SessionRegistry } from './sessions';
import { persistIdentity } from './identity';
import { sandboxDatabaseUrl } from './migrations';

const pool = new pg.Pool({ connectionString: sandboxDatabaseUrl() });
const uid = randomUUID();
const issuer = 'https://fixture.supabase.co/auth/v1';
const user = {
  id: uid,
  aud: 'authenticated',
  is_anonymous: false,
  email: 'session@example.invalid',
  email_confirmed_at: '2026-01-01T00:00:00Z',
};
const tokens = new Map<string, string>();
let rotations = 0;
let failLogout = false;
const jwt = (sessionId: string, aal = 'aal1') => {
  const now = Math.floor(Date.now() / 1000);
  return (
    'eyJhbGciOiJFUzI1NiJ9.' +
    Buffer.from(
      JSON.stringify({
        iss: issuer,
        sub: uid,
        aud: 'authenticated',
        role: 'authenticated',
        is_anonymous: false,
        session_id: sessionId,
        aal,
        iat: now,
        exp: now + 300,
        jti: randomUUID(),
      }),
    ).toString('base64url') +
    '.fixture'
  );
};
const transport: typeof fetch = async (input, init) => {
  const url = String(input);
  if (url.endsWith('/user')) return Response.json(user);
  if (url.includes('grant_type=refresh_token')) {
    rotations++;
    const old = JSON.parse(String(init?.body)).refresh_token as string;
    const sid = tokens.get(old);
    if (!sid) return Response.json({}, { status: 400 });
    const refreshToken = randomUUID();
    tokens.set(refreshToken, sid);
    return Response.json({ access_token: jwt(sid), refresh_token: refreshToken });
  }
  if (url.includes('logout?')) return new Response(null, { status: failLogout ? 503 : 204 });
  return Response.json({}, { status: 400 });
};
const provider = new SupabaseIdentityProvider(
  'https://fixture.supabase.co',
  'sb_publishable_fixture',
  new Uint8Array(32).fill(5),
  transport,
);
const registry = new SessionRegistry(pool, provider);
const login = async (aal = 'aal1') => {
  const sid = randomUUID();
  const accessToken = jwt(sid, aal);
  const refreshToken = randomUUID();
  tokens.set(refreshToken, sid);
  const identity = await provider.authenticate(accessToken);
  await persistIdentity(pool, identity);
  const session = { accessToken, refreshToken, identity };
  await registry.registerLogin(session);
  return session;
};
try {
  const a = await login();
  const b = await login('aal2');
  await assert.rejects(registry.authorize(a.accessToken, true));
  await registry.authorize(b.accessToken, true);
  await assert.rejects(registry.revoke(a.accessToken, 'global', true));
  const attempts = await Promise.allSettled(
    Array.from({ length: 12 }, () => registry.refresh(a.accessToken, a.refreshToken)),
  );
  const winners = attempts.filter((x) => x.status === 'fulfilled');
  assert.equal(winners.length, 1);
  assert.equal(rotations, 1);
  const rotated = winners[0]!.value;
  await assert.rejects(registry.authorize(a.accessToken, false));
  await registry.authorize(rotated.accessToken, false);
  await assert.rejects(registry.registerLogin(a));
  failLogout = true;
  await assert.rejects(registry.revoke(b.accessToken, 'global', true));
  await assert.rejects(registry.authorize(b.accessToken, true));
  await assert.rejects(registry.authorize(rotated.accessToken, false));
  await assert.rejects(registry.registerLogin(b));
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM piyre.auth_security_events WHERE kind='RECOVERY_REVOKED'",
      )
    ).rows[0].n,
    1,
  );
  const c = await login();
  await assert.rejects(registry.refresh(c.accessToken, 'wrong'));
  await registry.authorize(c.accessToken, false);
  // Simulate process loss after durable reservation: no stale access or refresh.
  await pool.query('UPDATE piyre.auth_sessions SET rotating=true WHERE access_digest=$1', [
    (await import('../../auth/src/session')).tokenDigest(c.accessToken),
  ]);
  await assert.rejects(registry.authorize(c.accessToken, false));
  await assert.rejects(registry.refresh(c.accessToken, c.refreshToken));
  console.log(
    'PASS F03.02: concurrent refresh 1/12, AAL2, global recovery, provider failure, replay, durable reservation',
  );
} finally {
  await pool.end();
}
