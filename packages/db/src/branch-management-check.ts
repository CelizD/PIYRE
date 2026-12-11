import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import pg from 'pg';
import { SupabaseIdentityProvider } from '../../auth/src/index';
import { persistIdentity } from './identity';
import { SessionRegistry } from './sessions';
import { MerchantOnboarding } from './merchant-onboarding';
import { BranchManagement, type BranchCommand } from './branch-management';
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
  const registry = new SessionRegistry(sessions, provider);
  const merchant = new MerchantOnboarding(broker, provider);
  const gateway = new BranchManagement(broker, provider);
  const owner = await login(identities, registry);
  const reviewer = await login(identities, registry);
  const worker = await login(identities, registry);
  const outsider = await login(identities, registry);
  const low = await login(identities, registry, 'aal1');
  const t = String(
    (
      await merchant.execute(owner.bearer, {
        kind: 'REGISTER',
        key: randomUUID(),
        name: 'Branch fixture',
      })
    )[0]?.tenant_id,
  );
  const other = String(
    (
      await merchant.execute(outsider.bearer, {
        kind: 'REGISTER',
        key: randomUUID(),
        name: 'Other fixture',
      })
    )[0]?.tenant_id,
  );
  await admin.query(
    "INSERT INTO piyre.platform_roles(user_id,role) VALUES($1,'MERCHANT_REVIEWER')",
    [reviewer.id],
  );
  const approve = async (tenant: string) =>
    merchant.execute(reviewer.bearer, {
      kind: 'REVIEW',
      tenant,
      version: '1',
      decision: 'APPROVED',
      evidence: 'CASE_BRANCH_01',
    });
  await approve(t);
  await approve(other);
  const create = {
    kind: 'CREATE' as const,
    tenant: t,
    key: randomUUID(),
    name: 'Main branch',
    timezone: 'America/Tijuana',
  };
  await assert.rejects(gateway.execute(low.bearer, create));
  await assert.rejects(gateway.execute(outsider.bearer, create));
  await assert.rejects(gateway.execute(owner.bearer, { ...create, timezone: 'PST' }));
  const race = await Promise.all(
    Array.from({ length: 8 }, () => gateway.execute(owner.bearer, create)),
  );
  const b = String(race[0]![0]!.branch_id);
  assert.ok(race.every((x) => x[0]?.branch_id === b));
  const second = String(
    (
      await gateway.execute(owner.bearer, { ...create, key: randomUUID(), name: 'Second branch' })
    )[0]?.branch_id,
  );
  const otherBranch = String(
    (await gateway.execute(outsider.bearer, { ...create, tenant: other, key: randomUUID() }))[0]
      ?.branch_id,
  );
  const config: Extract<BranchCommand, { kind: 'CONFIGURE' }> = {
    kind: 'CONFIGURE',
    tenant: t,
    branch: b,
    version: '1',
    name: 'Main branch',
    timezone: 'America/Tijuana',
    status: 'ACTIVE',
    weekly: [{ day: 7, start: 60, end: 180 }],
    exceptions: { '2027-01-03': [], '2027-01-10': [{ start: 600, end: 720 }] },
    lead: 0,
    advance: 90,
    contact: 'CONTACT_FIXTURE',
  };
  const get = { kind: 'GET' as const, tenant: t, branch: b };
  await assert.rejects(
    gateway.execute(owner.bearer, {
      ...config,
      weekly: [
        { day: 7, start: 60, end: 180 },
        { day: 7, start: 90, end: 200 },
      ],
    }),
  );
  await assert.rejects(
    gateway.execute(owner.bearer, { ...config, exceptions: { '2027-02-30': [] } }),
  );
  await assert.rejects(gateway.execute(owner.bearer, { ...config, branch: otherBranch }));
  const configs = await Promise.allSettled([
    gateway.execute(owner.bearer, config),
    gateway.execute(owner.bearer, config),
  ]);
  assert.equal(configs.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal((await gateway.execute(owner.bearer, get))[0]?.version, '2');
  const open = async (stamp: string) =>
    (await admin.query('SELECT piyre_authz.branch_open_at($1,$2,$3) AS ok', [t, b, stamp])).rows[0]
      .ok;
  // Tijuana UTC-8 winter / UTC-7 summer; repeated 01:30 during fall-back.
  assert.equal(await open('2027-01-03T09:30:00Z'), false);
  assert.equal(await open('2027-01-10T18:00:00Z'), true);
  assert.equal(await open('2027-01-10T20:00:00Z'), false);
  assert.equal(await open('2027-03-14T09:30:00Z'), true);
  assert.equal(await open('2027-03-14T10:00:00Z'), false);
  assert.equal(await open('2027-11-07T08:30:00Z'), true);
  assert.equal(await open('2027-11-07T09:30:00Z'), true);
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
    [t, b, variant],
  );
  const date = (
    await admin.query(
      "SELECT stamp FROM (SELECT (date_trunc('week',now() AT TIME ZONE 'America/Tijuana')+interval '6 days 1 hour'+n*interval '1 week') AT TIME ZONE 'America/Tijuana' AS stamp FROM generate_series(1,4) n) d WHERE piyre_authz.branch_open_at($1,$2,stamp) ORDER BY stamp LIMIT 1",
      [t, b],
    )
  ).rows[0].stamp;
  const slot = async (offset: number) =>
    insert(
      "INSERT INTO piyre.pickup_slots(tenant_id,branch_id,start_at,end_at,capacity) VALUES($1,$2,$3::timestamptz+$4*interval '1 hour',$3::timestamptz+$4*interval '1 hour'+interval '30 minutes',5)",
      [t, b, date, offset],
    );
  const goodSlot = await slot(0),
    badSlot = await slot(4);
  const reserve = async (s: string) => {
    const proof = await provider.inspectSession(outsider.bearer);
    const c = await broker.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT piyre_authz.bind_request($1,$2,$3)', [
        proof.subject,
        proof.sessionRef,
        createHash('sha256').update(outsider.bearer).digest('hex'),
      ]);
      await c.query('SELECT piyre_commands.reserve($1,$2,$3,$4,$5::uuid[],$6::integer[])', [
        t,
        b,
        s,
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
  await assert.rejects(reserve(badSlot));
  await reserve(goodSlot);
  await admin.query(
    "INSERT INTO piyre.memberships(tenant_id,user_id,role) VALUES($1,$2,'MANAGER')",
    [t, worker.id],
  );
  await assert.rejects(gateway.execute(worker.bearer, get));
  const grant = {
    kind: 'STAFF' as const,
    tenant: t,
    branch: b,
    version: '2',
    user: worker.id,
    role: 'MANAGER' as const,
    enabled: true,
  };
  await assert.rejects(gateway.execute(outsider.bearer, grant));
  await gateway.execute(owner.bearer, grant);
  assert.equal((await gateway.execute(worker.bearer, get))[0]?.status, 'ACTIVE');
  await assert.rejects(gateway.execute(worker.bearer, { ...get, branch: second }));
  await assert.rejects(gateway.execute(worker.bearer, { ...config, version: '3' }));
  await gateway.execute(owner.bearer, { ...grant, version: '3', enabled: false });
  await assert.rejects(gateway.execute(worker.bearer, get));
  await gateway.execute(owner.bearer, { ...config, version: '4', status: 'SUSPENDED' });
  assert.equal(await open('2027-11-07T09:30:00Z'), false);
  await assert.rejects(reserve(goodSlot));
  await gateway.execute(owner.bearer, { ...config, version: '5', status: 'ACTIVE' });
  assert.equal(await open('2027-11-07T09:30:00Z'), true);
  await gateway.execute(owner.bearer, { ...config, version: '6', status: 'CLOSED' });
  await assert.rejects(gateway.execute(owner.bearer, { ...config, version: '7' }));
  await assert.rejects(broker.query('SELECT * FROM piyre.branch_configuration'));
  await assert.rejects(
    broker.query("UPDATE piyre.branches SET status='ACTIVE' WHERE tenant_id=$1 AND id=$2", [t, b]),
  );
  await assert.rejects(
    identities.query('SELECT piyre_authz.create_branch($1,$2,$3,$4)', [
      t,
      randomUUID(),
      'fixture',
      'America/Tijuana',
    ]),
  );
  assert.equal(
    (
      await admin.query(
        "SELECT count(*)::int AS n FROM piyre.audit_events WHERE tenant_id=$1 AND action LIKE 'branch.%'",
        [t],
      )
    ).rows[0].n,
    8,
  );
  console.log(
    'PASS F04.02: idempotent branches, CAS, IANA DST, exceptions, closures, scoped staff and private configuration',
  );
} finally {
  await Promise.all(pools.map((p) => p.end()));
  for (const role of roles) await admin.query(`DROP ROLE "${role}"`);
  await admin.end();
}
