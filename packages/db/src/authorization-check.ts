import { sessionCookies } from '../../auth/src/http-security';
import { secureAccess } from './http-access';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { SupabaseIdentityProvider } from '../../auth/src/index';
import { persistIdentity } from './identity';
import { SessionRegistry } from './sessions';
import { AuthorizationGateway } from './authorization';
import { sandboxDatabaseUrl } from './migrations';

const target = sandboxDatabaseUrl();
const admin = new pg.Pool({ connectionString: target });
const pools: pg.Pool[] = [];
const roles: string[] = [];
const suffix = randomBytes(6).toString('hex');
async function service(group: string) {
  const role = group + '_' + suffix;
  const password = randomBytes(24).toString('hex');
  await admin.query(
    `CREATE ROLE "${role}" LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
  );
  roles.push(role);
  await admin.query(`GRANT ${group} TO "${role}"`);
  const url = new URL(target);
  url.username = role;
  url.password = password;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 1 });
  pools.push(pool);
  return pool;
}
const insert = async (sql: string, values: unknown[] = []) =>
  (await admin.query<{ id: string }>(sql + ' RETURNING id', values)).rows[0]!.id;
const users = new Map<string, string>();
const transport: typeof fetch = async (_input, init) => {
  const header = new Headers(init?.headers).get('Authorization') ?? '';
  const uid = users.get(header.slice(7));
  if (!uid) return Response.json({}, { status: 401 });
  return Response.json({
    id: uid,
    aud: 'authenticated',
    is_anonymous: false,
    email: 'fixture@example.invalid',
    email_confirmed_at: '2026-01-01T00:00:00Z',
  });
};
const provider = new SupabaseIdentityProvider(
  'https://fixture.supabase.co',
  'sb_publishable_fixture',
  new Uint8Array(32).fill(5),
  transport,
);
const login = async (identityPool: pg.Pool, registry: SessionRegistry, aal = 'aal2') => {
  const uid = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const bearer =
    'eyJhbGciOiJFUzI1NiJ9.' +
    Buffer.from(
      JSON.stringify({
        iss: 'https://fixture.supabase.co/auth/v1',
        sub: uid,
        aud: 'authenticated',
        role: 'authenticated',
        session_id: randomUUID(),
        is_anonymous: false,
        aal,
        iat: now,
        exp: now + 300,
      }),
    ).toString('base64url') +
    '.fixture';
  users.set(bearer, uid);
  const identity = await provider.authenticate(bearer);
  const id = await persistIdentity(identityPool, identity);
  await registry.registerLogin({ accessToken: bearer, refreshToken: randomUUID(), identity });
  return { id, bearer };
};
try {
  const identities = await service('piyre_identity_service');
  const sessions = await service('piyre_session_service');
  const broker = await service('piyre_request_broker');
  const registry = new SessionRegistry(sessions, provider);
  const gateway = new AuthorizationGateway(broker, provider);
  const owner = await login(identities, registry);
  const manager = await login(identities, registry);
  const buyer = await login(identities, registry, 'aal1');
  const low = await login(identities, registry, 'aal1');
  const support = await login(identities, registry);
  const reviewer = await login(identities, registry);
  const t = await insert("INSERT INTO piyre.tenants(name,status) VALUES('RBAC A','ACTIVE')");
  const other = await insert("INSERT INTO piyre.tenants(name,status) VALUES('RBAC B','ACTIVE')");
  const branch = await insert(
    "INSERT INTO piyre.branches(tenant_id,name,status) VALUES($1,'A1','ACTIVE')",
    [t],
  );
  const second = await insert(
    "INSERT INTO piyre.branches(tenant_id,name,status) VALUES($1,'A2','ACTIVE')",
    [t],
  );
  const cross = await insert(
    "INSERT INTO piyre.branches(tenant_id,name,status) VALUES($1,'B1','ACTIVE')",
    [other],
  );
  for (const [u, role] of [
    [owner.id, 'OWNER'],
    [manager.id, 'MANAGER'],
    [low.id, 'OWNER'],
  ]) {
    await admin.query('INSERT INTO piyre.memberships(tenant_id,user_id,role) VALUES($1,$2,$3)', [
      t,
      u,
      role,
    ]);
  }
  await admin.query(
    "INSERT INTO piyre.branch_grants(tenant_id,branch_id,user_id,role) VALUES($1,$2,$3,'MANAGER')",
    [t, branch, manager.id],
  );
  const cart = await insert(
    "INSERT INTO piyre.carts(tenant_id,branch_id,customer_id,currency) VALUES($1,$2,$3,'MXN')",
    [t, branch, buyer.id],
  );
  const quote = await insert(
    "INSERT INTO piyre.quotes(tenant_id,branch_id,cart_id,version,expires_at,total_minor,currency) VALUES($1,$2,$3,1,now()+interval '1 hour',100,'MXN')",
    [t, branch, cart],
  );
  const order = await insert(
    "INSERT INTO piyre.orders(tenant_id,branch_id,quote_id,customer_id,public_code,total_minor,currency) VALUES($1,$2,$3,$4,'R1',100,'MXN')",
    [t, branch, quote, buyer.id],
  );
  const list = { permission: 'MERCHANT_ORDERS' as const, tenant: t, branch };
  assert.equal((await gateway.execute(owner.bearer, list)).length, 1);
  assert.equal((await gateway.execute(manager.bearer, list)).length, 1);
  await assert.rejects(gateway.execute(manager.bearer, { ...list, branch: second }));
  await assert.rejects(gateway.execute(owner.bearer, { ...list, tenant: other, branch: cross }));
  await assert.rejects(gateway.execute(low.bearer, list));
  await assert.rejects(gateway.execute(buyer.bearer, list));
  assert.equal(
    (
      await gateway.execute(buyer.bearer, {
        permission: 'CUSTOMER_ORDER',
        tenant: t,
        branch,
        order,
      })
    ).length,
    1,
  );
  await assert.rejects(
    gateway.execute(manager.bearer, { permission: 'CUSTOMER_ORDER', tenant: t, branch, order }),
  );
  await assert.rejects(gateway.execute(manager.bearer, { permission: 'FINANCE_READ', tenant: t }));
  assert.equal(
    (await broker.query('SELECT id FROM piyre.orders WHERE id=$1', [order])).rowCount,
    0,
  );
  await broker.query("SELECT set_config('piyre.actor_id',$1,false)", [owner.id]);
  assert.equal(
    (await broker.query('SELECT id FROM piyre.orders WHERE id=$1', [order])).rowCount,
    0,
  );
  await assert.rejects(broker.query('SELECT * FROM piyre.auth_sessions'));
  await assert.rejects(broker.query('SELECT * FROM piyre_authz.request_context'));
  await assert.rejects(
    broker.query("UPDATE piyre.memberships SET role='OWNER' WHERE user_id=$1", [manager.id]),
  );
  await assert.rejects(identities.query("UPDATE piyre.users SET status='SUSPENDED'"));
  await assert.rejects(identities.query('SELECT * FROM piyre.auth_sessions'));
  await assert.rejects(sessions.query('SELECT * FROM piyre.memberships'));
  await assert.rejects(sessions.query("UPDATE piyre.users SET status='ACTIVE'"));
  await admin.query(
    "INSERT INTO piyre.platform_roles(user_id,role) VALUES($1,'SUPPORT'),($2,'SECURITY_REVIEWER')",
    [support.id, reviewer.id],
  );
  const grant = await insert(
    "INSERT INTO piyre.support_access(user_id,approved_by,tenant_id,branch_id,reason_ref,expires_at) VALUES($1,$2,$3,$4,'CASE_TEST_01',clock_timestamp()+interval '30 minutes')",
    [support.id, reviewer.id, t, branch],
  );
  const keys = { current: randomBytes(32) };
  const issued = sessionCookies(owner.bearer, keys, 60).map((x) => x.split(';')[0]!);
  const token = issued[1]!.split('=')[1]!;
  const mk = (scope: unknown) =>
    new Request('https://sandbox.example.invalid/api/access', {
      method: 'POST',
      headers: {
        origin: 'https://sandbox.example.invalid',
        cookie: issued.join('; '),
        'x-csrf-token': token,
        'content-type': 'application/json',
      },
      body: JSON.stringify(scope),
    });
  const admit = async (digest: string) =>
    (await broker.query('SELECT piyre_authz.admit_http($1) AS allowed', [digest])).rows[0]
      ?.allowed === true;
  const deps = {
    origin: 'https://sandbox.example.invalid',
    keys,
    admit,
    execute: (bearer: string, scope: Parameters<typeof gateway.execute>[1]) =>
      gateway.execute(bearer, scope),
    audit: () => {},
  };
  assert.equal((await secureAccess(mk(list), deps)).status, 200);
  assert.equal(
    (await secureAccess(mk({ ...list, tenant: other, branch: cross }), deps)).status,
    403,
  );
  await assert.rejects(identities.query("SELECT piyre_authz.admit_http(repeat('a',64))"));
  await assert.rejects(broker.query('SELECT * FROM piyre.http_rate_windows'));
  const digest = randomBytes(32).toString('hex');
  const concurrent = await Promise.all(Array.from({ length: 35 }, () => admit(digest)));
  assert.ok(concurrent.filter(Boolean).length >= 30);
  const windows = await admin.query('SELECT hits FROM piyre.http_rate_windows WHERE bucket=$1', [
    digest,
  ]);
  assert.ok(windows.rows.every((row) => row.hits <= 31));
  if (windows.rowCount === 1) assert.equal(concurrent.filter(Boolean).length, 30);
  console.log('PASS F03.04 HTTP to RLS, shared rate limit and private buckets');
  const summary = { permission: 'SUPPORT_SUMMARY' as const, tenant: t, branch, grant };
  assert.equal((await gateway.execute(support.bearer, summary)).length, 1);
  await assert.rejects(gateway.execute(support.bearer, list));
  await assert.rejects(gateway.execute(support.bearer, { ...summary, branch: second }));
  await assert.rejects(gateway.execute(owner.bearer, summary));
  await admin.query('UPDATE piyre.support_access SET revoked_at=clock_timestamp() WHERE id=$1', [
    grant,
  ]);
  await assert.rejects(gateway.execute(support.bearer, summary));
  assert.equal(
    (await admin.query('SELECT id FROM piyre.support_access_events WHERE grant_id=$1', [grant]))
      .rowCount,
    1,
  );
  await admin.query(
    "UPDATE piyre.memberships SET status='REVOKED' WHERE tenant_id=$1 AND user_id=$2",
    [t, manager.id],
  );
  await assert.rejects(gateway.execute(manager.bearer, list));
  await admin.query(
    'UPDATE piyre.auth_sessions SET revoked_at=clock_timestamp() WHERE user_id=$1',
    [owner.id],
  );
  await assert.rejects(gateway.execute(owner.bearer, list));
  assert.equal((await admin.query('SELECT * FROM piyre_authz.request_context')).rowCount, 0);
  console.log(
    'PASS F03.03: restricted identity/session/broker real logins; IdP binding, AAL2, RLS scope, repeat pool, support approval/revoke, privilege escalation denied',
  );
} finally {
  await Promise.all(pools.map((p) => p.end()));
  for (const role of roles) await admin.query(`DROP ROLE "${role}"`);
  await admin.end();
}
