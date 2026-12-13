import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import pg from 'pg';
import { mkdir, writeFile } from 'node:fs/promises';
import { SupabaseIdentityProvider } from '../../auth/src/index';
import { persistIdentity } from './identity';
import { SessionRegistry } from './sessions';
import { FinancialOnboarding, FakePspOnboarding } from './financial-onboarding';
import { BranchManagement, type BranchCommand } from './branch-management';
import { CatalogManagement, type CatalogMutation } from './catalog-management';
import { FinancialAuthorization } from './financial-authorization';
import { verifyDiscoveryReader } from './discovery';
import { GET as discover } from '../../../apps/api/app/discovery/route';
import { GET as image } from '../../../apps/api/app/discovery/image/route';
import { MerchantOnboarding } from './merchant-onboarding';
import { sandboxDatabaseUrl } from './migrations';

const target = sandboxDatabaseUrl();
const admin = new pg.Pool({ connectionString: target });
const pools: pg.Pool[] = [];
const roles: string[] = [];
const urls = new Map<string, string>();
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
  urls.set(group, url.toString());
  return pool;
}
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
const login = async (
  identityPool: pg.Pool,
  registry: SessionRegistry,
  aal = 'aal2',
  uid = randomUUID(),
) => {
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
  return { id, bearer, uid };
};
const insert = async (sql: string, params: unknown[]) =>
  String((await admin.query(sql + ' RETURNING id', params)).rows[0]!.id);
const ref = async (table: 'tenants' | 'branches' | 'media_assets', id: string) =>
  String(
    (await admin.query(`SELECT public_ref FROM piyre.${table} WHERE id=$1`, [id])).rows[0]!
      .public_ref,
  );
const checks: string[] = [];
try {
  const identities = await service('piyre_identity_service');
  const sessions = await service('piyre_session_service');
  const broker = await service('piyre_request_broker');
  const fake = await service('piyre_fake_psp_service');
  const reader = await service('piyre_catalog_reader');
  const registry = new SessionRegistry(sessions, provider);
  const merchant = new MerchantOnboarding(broker, provider);
  const branches = new BranchManagement(broker, provider);
  const catalog = new CatalogManagement(broker, provider);
  const finance = new FinancialOnboarding(broker, provider);
  const financialAuth = new FinancialAuthorization(broker, provider);
  const psp = new FakePspOnboarding(fake);
  const owner = await login(identities, registry);
  const reviewer = await login(identities, registry);
  const consumer = await login(identities, registry, 'aal1');
  const outsider = await login(identities, registry);
  const staff = await login(identities, registry);
  await admin.query(
    "INSERT INTO piyre.platform_roles(user_id,role) VALUES($1,'MERCHANT_REVIEWER')",
    [reviewer.id],
  );
  const register = async (bearer: string, name: string) =>
    String(
      (await merchant.execute(bearer, { kind: 'REGISTER', key: randomUUID(), name }))[0]!.tenant_id,
    );
  const t = await register(owner.bearer, 'F04 E2E merchant ' + suffix);
  const other = await register(outsider.bearer, 'F04 E2E other ' + suffix);
  const tRef = await ref('tenants', t);
  const otherRef = await ref('tenants', other);
  process.env.DISCOVERY_DATABASE_URL = urls.get('piyre_catalog_reader')!;
  const get = async (merchantRef = tRef, search = '', etag?: string) =>
    discover(
      new Request('http://localhost/discovery?merchant=' + merchantRef + search, {
        headers: etag ? { 'If-None-Match': etag } : {},
      }),
    );
  const items = async (response: Response) => {
    assert.equal(response.status, 200);
    return (await response.json()).items as Record<string, unknown>[];
  };
  assert.deepEqual(await items(await get()), []);
  const create = {
    kind: 'CREATE' as const,
    tenant: t,
    key: randomUUID(),
    name: 'Sucursal Centro',
    timezone: 'America/Tijuana',
  };
  await assert.rejects(branches.execute(owner.bearer, create));
  const review = {
    kind: 'REVIEW' as const,
    tenant: t,
    version: '1',
    decision: 'APPROVED' as const,
    evidence: 'CLOSURE_FIXTURE',
  };
  await assert.rejects(merchant.execute(owner.bearer, review));
  await merchant.execute(reviewer.bearer, review);
  await merchant.execute(reviewer.bearer, { ...review, tenant: other });
  const b = String((await branches.execute(owner.bearer, create))[0]!.branch_id);
  const second = String(
    (
      await branches.execute(owner.bearer, { ...create, key: randomUUID(), name: 'Sucursal Norte' })
    )[0]!.branch_id,
  );
  const otherB = String(
    (await branches.execute(outsider.bearer, { ...create, tenant: other, key: randomUUID() }))[0]!
      .branch_id,
  );
  const configure: Extract<BranchCommand, { kind: 'CONFIGURE' }> = {
    kind: 'CONFIGURE',
    tenant: t,
    branch: b,
    version: '1',
    name: 'Sucursal Centro',
    timezone: 'America/Tijuana',
    status: 'ACTIVE',
    weekly: Array.from({ length: 7 }, (_, i) => ({ day: i + 1, start: 0, end: 1440 })),
    exceptions: {},
    lead: 0,
    advance: 7,
    contact: 'PRIVATE_CONTACT_FIXTURE',
  };
  await branches.execute(owner.bearer, configure);
  await branches.execute(owner.bearer, { ...configure, branch: second, name: 'Sucursal Norte' });
  await branches.execute(outsider.bearer, { ...configure, tenant: other, branch: otherB });
  await admin.query(
    "INSERT INTO piyre.memberships(tenant_id,user_id,role) VALUES($1,$2,'PREPARER')",
    [t, staff.id],
  );
  await branches.execute(owner.bearer, {
    kind: 'STAFF',
    tenant: t,
    branch: b,
    version: '2',
    user: staff.id,
    role: 'PREPARER',
    enabled: true,
  });
  assert.equal(
    (await branches.execute(staff.bearer, { kind: 'GET', tenant: t, branch: b }))[0]!.version,
    '3',
  );
  await assert.rejects(branches.execute(staff.bearer, { kind: 'GET', tenant: t, branch: second }));
  await assert.rejects(branches.execute(staff.bearer, { ...configure, version: '3' }));
  await assert.rejects(branches.execute(owner.bearer, { ...configure, branch: otherB }));
  checks.push(
    'F04.01/02 independent approval, unpublished draft, two merchants, branch-only staff',
  );
  let version = '0';
  const mutate = async (cmd: CatalogMutation) => {
    version = String(
      (await catalog.execute(owner.bearer, t, { ...cmd, key: randomUUID(), version }))[0]!.version,
    );
  };
  const category = randomUUID(),
    product = randomUUID(),
    variant = randomUUID(),
    media = randomUUID();
  const draft = {
    op: 'PRODUCT' as const,
    body: {
      id: product,
      category,
      name: 'Cafe E2E',
      description: 'Fixture synthetic',
      status: 'DRAFT' as const,
    },
  };
  const offer = {
    op: 'OFFER' as const,
    body: { id: variant, branch: b, amount: '10000', enabled: true },
  };
  await mutate({
    op: 'CATEGORY',
    body: { id: category, parent: null, name: 'Bebidas', archived: false },
  });
  await mutate(draft);
  await mutate({
    op: 'VARIANT',
    body: {
      id: variant,
      product,
      name: 'Mediano',
      sku: 'E2E_CAFE',
      barcode: null,
      status: 'ACTIVE',
    },
  });
  await mutate(offer);
  await mutate({ op: 'MEDIA', body: { id: media, product, published: false } });
  await assert.rejects(
    catalog.execute(outsider.bearer, t, { ...offer, key: randomUUID(), version }),
  );
  await assert.rejects(mutate({ ...offer, body: { ...offer.body, branch: otherB } }));
  await assert.rejects(catalog.execute(staff.bearer, t, { ...offer, key: randomUUID(), version }));
  const bind = async <T>(bearer: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> => {
    const proof = await provider.inspectSession(bearer);
    const c = await broker.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT piyre_authz.bind_request($1,$2,$3)', [
        proof.subject,
        proof.sessionRef,
        createHash('sha256').update(bearer).digest('hex'),
      ]);
      const result = await fn(c);
      await c.query('SELECT piyre_authz.clear_request()');
      await c.query('COMMIT');
      return result;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  };
  await bind(owner.bearer, (c) =>
    c.query('SELECT piyre_authz.store_catalog_pixels($1,$2,1,1,$3)', [
      t,
      media,
      Buffer.from([1, 2, 3]),
    ]),
  );
  const mediaRef = await ref('media_assets', media);
  const getImage = () => image(new Request('http://localhost/discovery/image?id=' + mediaRef));
  assert.equal((await getImage()).status, 404);
  assert.deepEqual(await items(await get()), []);
  await admin.query(
    'INSERT INTO piyre.stock_balances(tenant_id,branch_id,variant_id,on_hand) VALUES($1,$2,$3,5)',
    [t, b, variant],
  );
  await mutate({ ...draft, body: { ...draft.body, status: 'PUBLISHED' } });
  await mutate({ op: 'MEDIA', body: { id: media, product, published: true } });
  const visible = await get(tRef, '&q=cafe&available=true');
  const etag = visible.headers.get('etag')!;
  const rows = await items(visible);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.amount_minor, '10000');
  assert.equal(rows[0]!.available, true);
  assert.equal(rows[0]!.image_ref, mediaRef);
  for (const privateValue of [t, b, product, variant, 'PRIVATE_CONTACT_FIXTURE', 'E2E_CAFE'])
    assert.ok(!JSON.stringify(rows).includes(privateValue));
  assert.deepEqual(await items(await get(otherRef)), []);
  assert.deepEqual(await items(await get(t)), []);
  assert.equal((await get(tRef, '&q=cafe&available=true', etag)).status, 304);
  assert.equal((await getImage()).status, 200);
  const slot = await insert(
    "INSERT INTO piyre.pickup_slots(tenant_id,branch_id,start_at,end_at,capacity) VALUES($1,$2,now()+interval '1 hour',now()+interval '90 minutes',5)",
    [t, b],
  );
  const reserve = () =>
    bind(consumer.bearer, (c) =>
      c.query('SELECT piyre_commands.reserve($1,$2,$3,$4,$5::uuid[],$6::integer[])', [
        t,
        b,
        slot,
        randomUUID(),
        [variant],
        [1],
      ]),
    );
  await reserve();
  const cart = await insert(
    "INSERT INTO piyre.carts(tenant_id,branch_id,customer_id,currency) VALUES($1,$2,$3,'MXN')",
    [t, b, consumer.id],
  );
  const quote = await insert(
    "INSERT INTO piyre.quotes(tenant_id,branch_id,cart_id,version,expires_at,total_minor,currency) VALUES($1,$2,$3,1,now()+interval '1 hour',10000,'MXN')",
    [t, b, cart],
  );
  const order = await insert(
    "INSERT INTO piyre.orders(tenant_id,branch_id,quote_id,customer_id,public_code,total_minor,currency) VALUES($1,$2,$3,$4,'E2E_FIXTURE',10000,'MXN')",
    [t, b, quote, consumer.id],
  );
  await admin.query(
    'INSERT INTO piyre.order_lines(tenant_id,branch_id,order_id,snapshot,qty,amount_minor) VALUES($1,$2,$3,$4,1,10000)',
    [t, b, order, JSON.stringify({ name: 'Cafe E2E', amount: '10000' })],
  );
  await mutate({ ...offer, body: { ...offer.body, amount: '12000' } });
  const repriced = await get(tRef, '&q=cafe&available=true', etag);
  assert.equal((await items(repriced))[0]!.amount_minor, '12000');
  assert.equal(
    (
      await admin.query(
        'SELECT amount_minor FROM piyre.order_lines WHERE tenant_id=$1 AND order_id=$2',
        [t, order],
      )
    ).rows[0]!.amount_minor,
    '10000',
  );
  await branches.execute(owner.bearer, { ...configure, version: '3', status: 'SUSPENDED' });
  assert.deepEqual(await items(await get()), []);
  await assert.rejects(reserve());
  await branches.execute(owner.bearer, { ...configure, version: '4' });
  assert.equal((await items(await get())).length, 1);
  checks.push(
    'F04.03/04 public HTTP handlers, draft, opaque IDs, private media, ETag, price snapshot, branch closure and reopen',
  );
  // Separate least-privilege database role, including a deliberately misconfigured mixed login.
  await verifyDiscoveryReader(reader);
  const mixedRole = 'piyre_catalog_reader_' + suffix;
  await admin.query(`GRANT piyre_fake_psp_service TO "${mixedRole}"`);
  await assert.rejects(verifyDiscoveryReader(reader));
  assert.equal((await get()).status, 503);
  await admin.query(`REVOKE piyre_fake_psp_service FROM "${mixedRole}"`);
  await verifyDiscoveryReader(reader);
  const roleGroups = [
    'piyre_identity_service',
    'piyre_session_service',
    'piyre_request_broker',
    'piyre_catalog_reader',
    'piyre_fake_psp_service',
    'piyre_actor',
  ];
  const protectedFunctions = [
    ['piyre_authz.register_merchant(uuid,text)', 'piyre_request_broker'],
    ['piyre_authz.review_merchant(uuid,bigint,text,text)', 'piyre_request_broker'],
    ['piyre_authz.create_branch(uuid,uuid,text,text)', 'piyre_request_broker'],
    [
      'piyre_authz.configure_branch(uuid,uuid,bigint,text,text,text,jsonb,jsonb,integer,integer,text)',
      'piyre_request_broker',
    ],
    ['piyre_authz.set_branch_staff(uuid,uuid,bigint,uuid,text,boolean)', 'piyre_request_broker'],
    ['piyre_authz.catalog_mutate(uuid,uuid,bigint,text,jsonb)', 'piyre_request_broker'],
    ['piyre_authz.catalog_read(uuid)', 'piyre_request_broker'],
    ['piyre_authz.store_catalog_pixels(uuid,uuid,integer,integer,bytea)', 'piyre_request_broker'],
    ['piyre_authz.complete_fake_onboarding(uuid,uuid,uuid,text)', 'piyre_fake_psp_service'],
    ['piyre_authz.begin_financial_onboarding(uuid,uuid,bigint,text)', 'piyre_request_broker'],
    ['piyre_authz.authorize_destination_onboarding(uuid,uuid,uuid,bigint)', 'piyre_request_broker'],
    ['piyre_authz.financial_onboarding_status(uuid)', 'piyre_request_broker'],
  ] as const;
  for (const [signature, allowed] of protectedFunctions) {
    for (const role of roleGroups)
      assert.equal(
        (
          await admin.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS ok", [
            role,
            signature,
          ])
        ).rows[0]!.ok,
        role === allowed,
        signature + ' ' + role,
      );
    assert.equal(
      (
        await admin.query(
          "SELECT EXISTS(SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE p.oid=$1::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE') AS ok",
          [signature],
        )
      ).rows[0]!.ok,
      false,
      signature,
    );
  }
  for (const restricted of [reader, broker, fake, identities, sessions])
    for (const table of [
      'merchant_onboarding',
      'branch_configuration',
      'catalog_versions',
      'catalog_image_pixels',
      'financial_onboarding_cases',
    ]) {
      if (restricted === broker && table === 'catalog_versions') {
        // Historical OWNER SELECT through inherited piyre_actor, filtered by RLS.
        assert.equal((await broker.query('SELECT * FROM piyre.catalog_versions')).rowCount, 0);
        const scoped = (bearer: string) =>
          bind(bearer, (c) =>
            c.query('SELECT tenant_id FROM piyre.catalog_versions WHERE tenant_id=$1', [t]),
          );
        assert.ok((await scoped(owner.bearer)).rows.length > 0);
        assert.equal((await scoped(outsider.bearer)).rowCount, 0);
      } else {
        await assert.rejects(restricted.query(`SELECT * FROM piyre.${table} LIMIT 1`), table);
      }
    }
  checks.push(
    'F04 ACL: 12 protected commands, 6 roles, public EXECUTE denied, 24 private table denials plus catalog_versions RLS with/without context, mixed reader rejected',
  );
  const acct = {
    kind: 'BEGIN' as const,
    tenant: t,
    key: randomUUID(),
    version: '0',
    operation: 'ACCOUNT' as const,
  };
  const p = String((await finance.execute(owner.bearer, acct))[0]!.profile_id);
  await psp.complete(t, acct.key, randomUUID(), 'VERIFIED');
  await assert.rejects(finance.execute(outsider.bearer, { kind: 'STATUS', tenant: t }));
  const dest = {
    kind: 'BEGIN' as const,
    tenant: t,
    key: randomUUID(),
    version: '1',
    operation: 'DESTINATION' as const,
  };
  await finance.execute(owner.bearer, dest);
  const authorize = {
    kind: 'AUTHORIZE' as const,
    tenant: t,
    profile: p,
    key: dest.key,
    version: '2',
  };
  await assert.rejects(finance.execute(owner.bearer, authorize));
  const stamp = async (resource: string, rev: string, purpose: 'DESTINATION' | 'REQUEST') => {
    const fresh = await login(identities, registry, 'aal2', owner.uid);
    const proof = await provider.inspectSession(fresh.bearer);
    await sessions.query('SELECT piyre_authz.record_financial_stepup($1,$2,$3,$4,$5,$6,$7)', [
      proof.sessionRef,
      createHash('sha256').update(fresh.bearer).digest('hex'),
      t,
      p,
      resource,
      rev,
      purpose,
    ]);
    return fresh.bearer;
  };
  const destBearer = await stamp(dest.key, '2', 'DESTINATION');
  const dv = String((await finance.execute(destBearer, authorize))[0]!.destination_version);
  await psp.complete(t, dest.key, randomUUID(), 'VERIFIED');
  const eligible = async () =>
    (await admin.query('SELECT piyre_authz.finance_destination($1,$2,$2,$3,1) AS ok', [t, p, dv]))
      .rows[0]!.ok;
  assert.equal(await eligible(), false);
  await admin.query(
    "UPDATE piyre.payout_destinations SET verified_at=now()-interval '25 hours',activation_at=now()-interval '1 hour' WHERE tenant_id=$1 AND profile_id=$2 AND version=$3",
    [t, p, dv],
  );
  assert.equal(await eligible(), true);
  // Separate historical collected order: the open order is an operational obligation, not the source of available funds.
  const collectedCart = await insert(
    "INSERT INTO piyre.carts(tenant_id,branch_id,customer_id,currency) VALUES($1,$2,$3,'MXN')",
    [t, b, consumer.id],
  );
  const collectedQuote = await insert(
    "INSERT INTO piyre.quotes(tenant_id,branch_id,cart_id,version,expires_at,total_minor,currency) VALUES($1,$2,$3,1,now()+interval '1 hour',10000,'MXN')",
    [t, b, collectedCart],
  );
  const collected = await insert(
    "INSERT INTO piyre.orders(tenant_id,branch_id,quote_id,customer_id,public_code,total_minor,currency,state) VALUES($1,$2,$3,$4,'COLLECTED_FIXTURE',10000,'MXN','COLLECTED')",
    [t, b, collectedQuote, consumer.id],
  );
  const blockedCart = await insert(
    "INSERT INTO piyre.carts(tenant_id,branch_id,customer_id,currency) VALUES($1,$2,$3,'MXN')",
    [t, b, consumer.id],
  );
  const blockedQuote = await insert(
    "INSERT INTO piyre.quotes(tenant_id,branch_id,cart_id,version,expires_at,total_minor,currency) VALUES($1,$2,$3,1,now()+interval '1 hour',12000,'MXN')",
    [t, b, blockedCart],
  );
  // Test-only opening journal, lot and projection in one transaction. Not a real capture or a production write path.
  const seed = await admin.connect();
  try {
    await seed.query('BEGIN');
    const e = (
      await seed.query(
        "SELECT piyre_commands.financial_post($1,$2,'f04-fixture','PSP_CONTROL','AVAILABLE',10000) AS id",
        [t, p],
      )
    ).rows[0]!.id;
    await seed.query(
      'UPDATE piyre.balance_projection SET available_minor=10000,ledger_cursor=$3,version=version+1 WHERE tenant_id=$1 AND profile_id=$2',
      [t, p, e],
    );
    await seed.query(
      "INSERT INTO piyre.fund_lots(tenant_id,profile_id,currency,branch_id,order_id,capture_ref,net_minor,remainder_minor,captured_at,available_at,mandatory_payout_by,policy_version) VALUES($1,$2,'MXN',$3,$4,'f04-fixture',10000,10000,now()-interval '1 hour',now(),now()+interval '1 day',1)",
      [t, p, b, collected],
    );
    await seed.query(
      "INSERT INTO piyre.provider_balance_snapshots(tenant_id,profile_id,currency,source_type,pending_minor,available_minor,captured_at,provider_cursor,integrity_hash) VALUES($1,$2,'MXN','FAKE',0,10000,now(),'f04-fixture',repeat('a',64))",
      [t, p],
    );
    await seed.query('COMMIT');
  } catch (e) {
    await seed.query('ROLLBACK');
    throw e;
  } finally {
    seed.release();
  }
  const payout = async () => {
    const id = randomUUID(),
      hash = createHash('sha256').update(id).digest('hex');
    await admin.query(
      "INSERT INTO piyre.payout_requests(tenant_id,profile_id,currency,id,destination_id,destination_version,policy_version,amount_minor,fee_minor,debit_minor,net_minor,mode,status,idempotency_key,request_hash,requested_by,authorized_at,due_at) VALUES($1,$2,'MXN',$3,$2,$4,1,3000,0,3000,3000,'MANUAL','REQUESTED',$3::uuid::text,$5,$6,now(),now()+interval '1 day')",
      [t, p, id, dv, hash, owner.id],
    );
    return { id, hash };
  };
  const open = await payout();
  const pending = await payout();
  const req = {
    tenant: t,
    profile: p,
    resource: open.id,
    version: '1',
    purpose: 'REQUEST' as const,
  };
  await assert.rejects(financialAuth.execute(owner.bearer, req, open.hash));
  await financialAuth.execute(await stamp(open.id, '1', 'REQUEST'), req, open.hash);
  const status = async () =>
    (await finance.execute(owner.bearer, { kind: 'STATUS', tenant: t }))[0]!.status as Record<
      string,
      unknown
    >;
  const balance = await status();
  assert.equal(balance.available, '7000');
  assert.equal(balance.reserved, '3000');
  assert.equal(balance.collectionLive, false);
  assert.equal(balance.payoutLive, false);
  const state = async () =>
    (
      await admin.query(
        'SELECT (SELECT row_to_json(x) FROM piyre.balance_projection x WHERE tenant_id=$1 AND profile_id=$2) AS balance,(SELECT jsonb_agg(to_jsonb(x) ORDER BY id) FROM piyre.payout_requests x WHERE tenant_id=$1) AS payouts,(SELECT jsonb_agg(to_jsonb(x) ORDER BY id) FROM piyre.fund_lots x WHERE tenant_id=$1) AS lots,(SELECT count(*)::int FROM piyre.journal_entries WHERE tenant_id=$1) AS journal,(SELECT count(*)::int FROM piyre.outbox WHERE tenant_id=$1) AS outbox,(SELECT count(*)::int FROM piyre.payout_attempts WHERE tenant_id=$1) AS attempts',
        [t, p],
      )
    ).rows[0]!;
  const before = await state();
  assert.equal(before.attempts, 0);
  assert.equal(before.journal, 2);
  // Suspension is applied via the approved reviewer, never by privileged fixture mutation.
  await merchant.execute(reviewer.bearer, { ...review, version: '2', decision: 'SUSPENDED' });
  assert.deepEqual(await items(await get()), []);
  assert.equal((await getImage()).status, 404);
  await assert.rejects(reserve());
  await assert.rejects(mutate(offer));
  await assert.rejects(finance.execute(owner.bearer, { ...acct, key: randomUUID(), version: '2' }));
  assert.equal(await eligible(), false);
  await assert.rejects(
    admin.query('SELECT piyre_commands.reserve_payout($1,$2,$3,1,$4)', [
      t,
      p,
      pending.id,
      pending.hash,
    ]),
  );
  const obligations = { kind: 'OPEN_ORDERS' as const, tenant: t, branch: b };
  assert.deepEqual(
    (await merchant.execute(owner.bearer, obligations)).map((row) => row.id),
    [order],
  );
  await assert.rejects(
    insert(
      "INSERT INTO piyre.orders(tenant_id,branch_id,quote_id,customer_id,public_code,total_minor,currency) VALUES($1,$2,$3,$4,'BLOCKED_FIXTURE',12000,'MXN')",
      [t, b, blockedQuote],
    ),
  );
  await assert.rejects(finance.execute(staff.bearer, { kind: 'STATUS', tenant: t }));
  await assert.rejects(finance.execute(reviewer.bearer, { kind: 'STATUS', tenant: t }));
  await assert.rejects(merchant.execute(outsider.bearer, obligations));
  await assert.rejects(merchant.execute(staff.bearer, obligations));
  assert.equal((await status()).available, '7000');
  assert.equal((await status()).reserved, '3000');
  assert.deepEqual(await state(), before);
  assert.equal(
    (
      await admin.query(
        'SELECT (p.available_minor,p.held_minor,p.payout_reserved_minor,p.debt_minor,p.pending_minor)=(r.available_minor,r.held_minor,r.payout_reserved_minor,r.debt_minor,r.pending_minor) AS matched FROM piyre.balance_projection p JOIN piyre.balance_rebuild r USING(tenant_id,profile_id,currency) WHERE p.tenant_id=$1',
        [t],
      )
    ).rows[0]!.matched,
    true,
  );
  checks.push(
    'AT-025/026/039 sandbox: verified destination and cooldown, intent MFA, 10000 cents seeded, 3000 reserved, 7000 available, suspension preserves journal/lot/outbox/requests, no dispatch',
  );
  await mkdir('artifacts/f04', { recursive: true });
  await writeFile(
    'artifacts/f04/closure.json',
    JSON.stringify(
      {
        sha: process.env.GITHUB_SHA ?? 'local',
        mode: 'sandbox',
        checks,
        dispatches: 0,
        contractualResolution: 'pending',
        accessibility: 'portal shell only; F10 UI pending',
      },
      null,
      2,
    ) + '\n',
  );
  console.log('PASS F04.06:', checks.join(' | '));
} finally {
  delete process.env.DISCOVERY_DATABASE_URL;
  await Promise.all(pools.map((p) => p.end()));
  for (const role of roles) await admin.query(`DROP ROLE "${role}"`);
  await admin.end();
}
