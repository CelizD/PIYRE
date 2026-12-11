import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import pg from 'pg';
import { SupabaseIdentityProvider } from '../../auth/src/index';
import { persistIdentity } from './identity';
import { SessionRegistry } from './sessions';
import { MerchantOnboarding } from './merchant-onboarding';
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
  const pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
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
  await registry.registerLogin({
    accessToken: bearer,
    refreshToken: randomUUID(),
    identity,
  });
  return { id, bearer };
};
try {
  const identities = await service('piyre_identity_service');
  const sessions = await service('piyre_session_service');
  const broker = await service('piyre_request_broker');
  const catalog = await service('piyre_catalog_reader');
  const registry = new SessionRegistry(sessions, provider);
  const gateway = new MerchantOnboarding(broker, provider);
  const owner = await login(identities, registry);
  const reviewer = await login(identities, registry);
  const outsider = await login(identities, registry);
  const low = await login(identities, registry, 'aal1');
  await admin.query(
    "INSERT INTO piyre.platform_roles(user_id,role) VALUES($1,'MERCHANT_REVIEWER'),($2,'MERCHANT_REVIEWER')",
    [reviewer.id, owner.id],
  );
  const registration = {
    kind: 'REGISTER' as const,
    key: randomUUID(),
    name: 'Comercio fixture',
  };
  await assert.rejects(gateway.execute(low.bearer, registration));
  const race = await Promise.all(
    Array.from({ length: 8 }, () => gateway.execute(owner.bearer, registration)),
  );
  const t = String(race[0]![0]!.tenant_id);
  assert.ok(race.every((x) => x[0]?.tenant_id === t));
  await assert.rejects(gateway.execute(owner.bearer, { ...registration, name: 'Different' }));
  assert.equal(
    (await gateway.execute(owner.bearer, { kind: 'STATUS', tenant: t }))[0]?.status,
    'PENDING',
  );
  await assert.rejects(gateway.execute(outsider.bearer, { kind: 'STATUS', tenant: t }));
  const branch = await insert(
    "INSERT INTO piyre.branches(tenant_id,name,status) VALUES($1,'fixture','ACTIVE')",
    [t],
  );
  const product = await insert(
    "INSERT INTO piyre.products(tenant_id,name,status) VALUES($1,'fixture','PUBLISHED')",
    [t],
  );
  const variant = await insert(
    "INSERT INTO piyre.variants(tenant_id,product_id,sku) VALUES($1,$2,'fixture')",
    [t, product],
  );
  await admin.query(
    'INSERT INTO piyre.stock_balances(tenant_id,branch_id,variant_id,on_hand) VALUES($1,$2,$3,5)',
    [t, branch, variant],
  );
  const slot = await insert(
    "INSERT INTO piyre.pickup_slots(tenant_id,branch_id,start_at,end_at,capacity) VALUES($1,$2,now()+interval '1 hour',now()+interval '2 hours',5)",
    [t, branch],
  );
  const reserve = async () => {
    const c = await broker.connect();
    const proof = await provider.inspectSession(outsider.bearer);
    try {
      await c.query('BEGIN');
      await c.query('SELECT piyre_authz.bind_request($1,$2,$3)', [
        proof.subject,
        proof.sessionRef,
        createHash('sha256').update(outsider.bearer).digest('hex'),
      ]);
      await c.query('SELECT piyre_commands.reserve($1,$2,$3,$4,$5::uuid[],$6::integer[])', [
        t,
        branch,
        slot,
        randomUUID(),
        [variant],
        [1],
      ]);
      await c.query('SELECT piyre_authz.clear_request()');
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  };
  await assert.rejects(catalog.query('SELECT * FROM piyre.published_catalog'));
  const visible = async () =>
    (await admin.query('SELECT product_id FROM piyre.published_catalog WHERE tenant_id=$1', [t]))
      .rowCount;
  assert.equal(await visible(), 0);
  await assert.rejects(reserve());
  const approve = {
    kind: 'REVIEW' as const,
    tenant: t,
    version: '1',
    decision: 'APPROVED' as const,
    evidence: 'CASE_FIXTURE_01',
  };
  await assert.rejects(gateway.execute(owner.bearer, approve));
  await assert.rejects(gateway.execute(outsider.bearer, approve));
  const reviews = await Promise.allSettled([
    gateway.execute(reviewer.bearer, approve),
    gateway.execute(reviewer.bearer, approve),
  ]);
  assert.equal(reviews.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(await visible(), 1);
  await reserve();
  const cart = await insert(
    "INSERT INTO piyre.carts(tenant_id,branch_id,customer_id,currency) VALUES($1,$2,$3,'MXN')",
    [t, branch, outsider.id],
  );
  const quote = await insert(
    "INSERT INTO piyre.quotes(tenant_id,branch_id,cart_id,version,expires_at,total_minor,currency) VALUES($1,$2,$3,1,now()+interval '1 hour',100,'MXN')",
    [t, branch, cart],
  );
  const orderSql =
    "INSERT INTO piyre.orders(tenant_id,branch_id,quote_id,customer_id,public_code,total_minor,currency) VALUES($1,$2,$3,$4,$5,100,'MXN')";
  const order = await insert(orderSql, [t, branch, quote, outsider.id, 'fixture']);
  await gateway.execute(reviewer.bearer, {
    ...approve,
    version: '2',
    decision: 'SUSPENDED',
  });
  assert.equal(await visible(), 0);
  await assert.rejects(reserve());
  const open = { kind: 'OPEN_ORDERS' as const, tenant: t, branch };
  assert.equal((await gateway.execute(owner.bearer, open))[0]?.id, order);
  await assert.rejects(gateway.execute(outsider.bearer, open));
  await assert.rejects(gateway.execute(owner.bearer, { ...open, branch: randomUUID() }));
  await assert.rejects(insert(orderSql, [t, branch, quote, outsider.id, 'blocked']));
  await assert.rejects(broker.query("UPDATE piyre.tenants SET status='ACTIVE' WHERE id=$1", [t]));
  await assert.rejects(broker.query('SELECT * FROM piyre.merchant_onboarding'));
  await assert.rejects(
    identities.query('SELECT piyre_authz.register_merchant($1,$2)', [randomUUID(), 'fixture']),
  );
  const rejected = String(
    (
      await gateway.execute(owner.bearer, {
        ...registration,
        key: randomUUID(),
      })
    )[0]?.tenant_id,
  );
  await gateway.execute(reviewer.bearer, {
    ...approve,
    tenant: rejected,
    decision: 'REJECTED',
  });
  await assert.rejects(
    gateway.execute(reviewer.bearer, {
      ...approve,
      tenant: rejected,
      version: '2',
    }),
  );
  assert.equal(
    (
      await admin.query(
        "SELECT count(*)::int AS n FROM piyre.audit_events WHERE tenant_id=$1 AND action LIKE 'merchant.%'",
        [t],
      )
    ).rows[0].n,
    3,
  );
  assert.equal(
    (
      await admin.query(
        'SELECT count(*)::int AS n FROM piyre.merchant_payment_profiles WHERE tenant_id=$1',
        [t],
      )
    ).rows[0].n,
    0,
  );
  console.log(
    'PASS F04.01: concurrent idempotent onboarding, independent review, public gate, suspension, scoped open obligations and no PSP account',
  );
} finally {
  await Promise.all(pools.map((p) => p.end()));
  for (const role of roles) await admin.query(`DROP ROLE "${role}"`);
  await admin.end();
}
