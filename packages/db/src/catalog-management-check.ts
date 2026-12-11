import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import pg from 'pg';
import { SupabaseIdentityProvider } from '../../auth/src/index';
import { persistIdentity } from './identity';
import { SessionRegistry } from './sessions';
import { MerchantOnboarding } from './merchant-onboarding';
import { BranchManagement } from './branch-management';
import { CatalogManagement, type CatalogMutation } from './catalog-management';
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
  const b = String((await gateway.execute(owner.bearer, create))[0]?.branch_id);
  const otherBranch = String(
    (await gateway.execute(outsider.bearer, { ...create, tenant: other, key: randomUUID() }))[0]
      ?.branch_id,
  );
  await gateway.execute(owner.bearer, {
    kind: 'CONFIGURE',
    tenant: t,
    branch: b,
    version: '1',
    name: 'Main branch',
    timezone: 'America/Tijuana',
    status: 'ACTIVE',
    weekly: Array.from({ length: 7 }, (_, i) => ({ day: i + 1, start: 0, end: 1440 })),
    exceptions: {},
    lead: 0,
    advance: 7,
    contact: null,
  });
  const catalog = new CatalogManagement(broker, provider);
  let version = '0';
  const mutate = async (cmd: CatalogMutation) => {
    const result = await catalog.execute(owner.bearer, t, { ...cmd, key: randomUUID(), version });
    version = String(result[0]?.version);
  };
  const category = randomUUID(),
    sub = randomUUID(),
    product = randomUUID(),
    variant = randomUUID(),
    modifier = randomUUID(),
    media = randomUUID();
  const first = {
    op: 'CATEGORY' as const,
    body: { id: category, parent: null, name: 'Bebidas', archived: false },
    key: randomUUID(),
    version,
  };
  await assert.rejects(catalog.execute(low.bearer, t, first));
  await assert.rejects(catalog.execute(worker.bearer, t, first));
  await assert.rejects(catalog.execute(outsider.bearer, t, first));
  const replay = await Promise.all(
    Array.from({ length: 8 }, () => catalog.execute(owner.bearer, t, first)),
  );
  assert.ok(replay.every((x) => x[0]?.version === '1'));
  version = '1';
  await assert.rejects(
    catalog.execute(owner.bearer, t, { ...first, body: { ...first.body, name: 'Changed' } }),
  );
  await mutate({
    op: 'CATEGORY',
    body: { id: sub, parent: category, name: 'Cafe', archived: false },
  });
  const draft = {
    op: 'PRODUCT' as const,
    body: {
      id: product,
      category: sub,
      name: 'Cafe',
      description: 'Texto',
      status: 'DRAFT' as const,
    },
  };
  await mutate(draft);
  const publish = { ...draft, body: { ...draft.body, status: 'PUBLISHED' as const } };
  await assert.rejects(mutate(publish));
  const v = {
    op: 'VARIANT' as const,
    body: {
      id: variant,
      product,
      name: 'Grande',
      sku: 'CAFE_G',
      barcode: '12345678',
      status: 'ACTIVE' as const,
    },
  };
  await mutate(v);
  await assert.rejects(mutate({ ...v, body: { ...v.body, id: randomUUID() } }));
  const mod = {
    op: 'MODIFIER' as const,
    body: { id: modifier, product, name: 'Leche', amount: '250', maxQty: 2, archived: false },
  };
  await assert.rejects(mutate({ ...mod, body: { ...mod.body, amount: '2.50' } }));
  await assert.rejects(mutate({ ...mod, body: { ...mod.body, maxQty: 0 } }));
  await mutate(mod);
  await mutate({ op: 'MEDIA', body: { id: media, product, published: false } });
  const storeImage = async (bearer: string, tenant: string, pixels: Buffer) => {
    const proof = await provider.inspectSession(bearer);
    const c = await broker.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT piyre_authz.bind_request($1,$2,$3)', [
        proof.subject,
        proof.sessionRef,
        createHash('sha256').update(bearer).digest('hex'),
      ]);
      await c.query('SELECT piyre_authz.store_catalog_pixels($1,$2,1,1,$3)', [
        tenant,
        media,
        pixels,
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
  await assert.rejects(storeImage(outsider.bearer, t, Buffer.from([1, 2, 3])));
  await assert.rejects(storeImage(owner.bearer, t, Buffer.from([1, 2])));
  await storeImage(owner.bearer, t, Buffer.from([1, 2, 3]));
  await storeImage(owner.bearer, t, Buffer.from([1, 2, 3]));
  await assert.rejects(storeImage(owner.bearer, t, Buffer.from([4, 5, 6])));
  const offer = {
    op: 'OFFER' as const,
    body: { id: variant, branch: b, amount: '5000', enabled: true },
  };
  await assert.rejects(mutate({ ...offer, body: { ...offer.body, branch: otherBranch } }));
  await assert.rejects(mutate({ ...offer, body: { ...offer.body, amount: '-1' } }));
  await mutate(offer);
  const reader = await service('piyre_catalog_reader');
  const merchantRef = (await admin.query('SELECT public_ref FROM piyre.tenants WHERE id=$1', [t]))
    .rows[0].public_ref;
  const publicCount = async () =>
    Number(
      (
        await reader.query(
          "SELECT count(*) FROM piyre.discover('',$1,null,null,null,null,false,'name',50,0)",
          [merchantRef],
        )
      ).rows[0].count,
    );
  assert.equal(await publicCount(), 0);
  await mutate(publish);
  assert.equal(await publicCount(), 1);
  const priceBefore = await admin.query(
    'SELECT amount_minor FROM piyre.prices WHERE tenant_id=$1 AND variant_id=$2',
    [t, variant],
  );
  assert.equal(priceBefore.rows[0].amount_minor, '5000');
  const insert = async (sql: string, params: unknown[]) =>
    String((await admin.query(sql + ' RETURNING id', params)).rows[0].id);
  const cart = await insert(
    "INSERT INTO piyre.carts(tenant_id,branch_id,customer_id,currency) VALUES($1,$2,$3,'MXN')",
    [t, b, outsider.id],
  );
  const quote = await insert(
    "INSERT INTO piyre.quotes(tenant_id,branch_id,cart_id,version,expires_at,total_minor,currency) VALUES($1,$2,$3,1,now()+interval '5 minutes',5000,'MXN')",
    [t, b, cart],
  );
  await admin.query(
    'INSERT INTO piyre.quote_lines(tenant_id,branch_id,quote_id,snapshot,qty,amount_minor) VALUES($1,$2,$3,$4,1,5000)',
    [t, b, quote, JSON.stringify({ name: 'Cafe', amount: '5000' })],
  );
  const order = await insert(
    "INSERT INTO piyre.orders(tenant_id,branch_id,quote_id,customer_id,public_code,total_minor,currency) VALUES($1,$2,$3,$4,'CATALOG-FIXTURE',5000,'MXN')",
    [t, b, quote, outsider.id],
  );
  await admin.query(
    'INSERT INTO piyre.order_lines(tenant_id,branch_id,order_id,snapshot,qty,amount_minor) VALUES($1,$2,$3,$4,1,5000)',
    [t, b, order, JSON.stringify({ name: 'Cafe', amount: '5000' })],
  );
  await admin.query(
    'INSERT INTO piyre.stock_balances(tenant_id,branch_id,variant_id,on_hand) VALUES($1,$2,$3,5)',
    [t, b, variant],
  );
  const slot = await insert(
    "INSERT INTO piyre.pickup_slots(tenant_id,branch_id,start_at,end_at,capacity) VALUES($1,$2,now()+interval '1 hour',now()+interval '90 minutes',5)",
    [t, b],
  );
  const reserve = async () => {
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
  await reserve();
  const edits = await Promise.allSettled(
    ['6000', '7000'].map((amount) =>
      catalog.execute(owner.bearer, t, {
        ...offer,
        body: { ...offer.body, amount },
        version,
        key: randomUUID(),
      }),
    ),
  );
  assert.equal(edits.filter((x) => x.status === 'fulfilled').length, 1);
  version = String(BigInt(version) + 1n);
  const prices = await admin.query(
    'SELECT amount_minor,valid_until FROM piyre.prices WHERE tenant_id=$1 AND variant_id=$2 ORDER BY valid_from',
    [t, variant],
  );
  assert.equal(prices.rowCount, 2);
  assert.equal(prices.rows[0].amount_minor, '5000');
  assert.ok(prices.rows[0].valid_until);
  assert.equal(prices.rows[1].valid_until, null);
  assert.equal(
    (await admin.query('SELECT piyre_authz.catalog_can_reserve($1,$2,$3) AS ok', [t, b, variant]))
      .rows[0].ok,
    true,
  );
  await mutate({ ...offer, body: { ...offer.body, enabled: false } });
  assert.equal(await publicCount(), 0);
  assert.equal(
    (await admin.query('SELECT piyre_authz.catalog_can_reserve($1,$2,$3) AS ok', [t, b, variant]))
      .rows[0].ok,
    false,
  );
  await assert.rejects(reserve());
  assert.equal(
    (
      await admin.query(
        'SELECT reserved FROM piyre.stock_balances WHERE tenant_id=$1 AND branch_id=$2 AND variant_id=$3',
        [t, b, variant],
      )
    ).rows[0].reserved,
    1,
  );
  for (const [table, field, value] of [
    ['quote_lines', 'quote_id', quote],
    ['order_lines', 'order_id', order],
  ] as const) {
    const row = (
      await admin.query(
        `SELECT snapshot,amount_minor FROM piyre.${table} WHERE tenant_id=$1 AND ${field}=$2`,
        [t, value],
      )
    ).rows[0];
    assert.equal(row.amount_minor, '5000');
    assert.deepEqual(row.snapshot, { name: 'Cafe', amount: '5000' });
  }
  await mutate({ ...draft, body: { ...draft.body, status: 'ARCHIVED' } });
  await assert.rejects(mutate(draft));
  await assert.rejects(catalog.execute(outsider.bearer, t));
  await assert.rejects(catalog.execute(owner.bearer, other));
  const read = await catalog.execute(owner.bearer, t);
  assert.ok(read[0]?.result);
  await assert.rejects(broker.query('SELECT * FROM piyre.catalog_categories'));
  await assert.rejects(broker.query('UPDATE piyre.prices SET amount_minor=1'));
  const history = await admin.query(
    'SELECT version,snapshot FROM piyre.catalog_versions WHERE tenant_id=$1 ORDER BY version',
    [t],
  );
  assert.equal(history.rowCount, Number(version));
  assert.equal(history.rows[6].snapshot.prices[0].amount_minor, '5000');
  console.log(
    'PASS F04.03: idempotency, catalog CAS, categories, variants, modifiers, media metadata, branch prices, publication, archive and tenant isolation',
  );
} finally {
  await Promise.all(pools.map((p) => p.end()));
  for (const role of roles) await admin.query(`DROP ROLE "${role}"`);
  await admin.end();
}
