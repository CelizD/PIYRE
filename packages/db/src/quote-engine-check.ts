import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { mkdir, writeFile } from 'node:fs/promises';
import { SupabaseIdentityProvider } from '../../auth/src/index';
import { persistIdentity } from './identity';
import { SessionRegistry } from './sessions';
import { BranchManagement, type BranchCommand } from './branch-management';
import { CatalogManagement, type CatalogMutation } from './catalog-management';
import { CartManagement, type CartCommand } from './cart-management';
import { QuoteManagement, QuoteError, type QuoteCommand } from './quote-management';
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
  const pool = new pg.Pool({
    connectionString: url.toString(),
    max: group === 'piyre_request_broker' ? 20 : 4,
  });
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
try {
  const identities = await service('piyre_identity_service');
  const sessions = await service('piyre_session_service');
  const broker = await service('piyre_request_broker');
  const registry = new SessionRegistry(sessions, provider);
  const merchant = new MerchantOnboarding(broker, provider);
  const branches = new BranchManagement(broker, provider);
  const catalog = new CatalogManagement(broker, provider);
  const carts = new CartManagement(broker, provider);
  const owner = await login(identities, registry);
  const manager = await login(identities, registry);
  const staff = await login(identities, registry);
  const outsider = await login(identities, registry);
  const reviewer = await login(identities, registry);
  const consumer = await login(identities, registry, 'aal1');
  await admin.query(
    "INSERT INTO piyre.platform_roles(user_id,role) VALUES($1,'MERCHANT_REVIEWER')",
    [reviewer.id],
  );
  const t = String(
    (
      await merchant.execute(owner.bearer, {
        kind: 'REGISTER',
        key: randomUUID(),
        name: 'Atomic reservation fixture',
      })
    )[0]!.tenant_id,
  );
  const other = String(
    (
      await merchant.execute(outsider.bearer, {
        kind: 'REGISTER',
        key: randomUUID(),
        name: 'Other reservation fixture',
      })
    )[0]!.tenant_id,
  );
  const review = {
    kind: 'REVIEW' as const,
    tenant: t,
    version: '1',
    decision: 'APPROVED' as const,
    evidence: 'INVENTORY_FIXTURE',
  };
  await merchant.execute(reviewer.bearer, review);
  await merchant.execute(reviewer.bearer, { ...review, tenant: other });
  const create = {
    kind: 'CREATE' as const,
    tenant: t,
    key: randomUUID(),
    name: 'Stock branch',
    timezone: 'America/Tijuana',
  };
  const b = String((await branches.execute(owner.bearer, create))[0]!.branch_id);
  const second = String(
    (
      await branches.execute(owner.bearer, {
        ...create,
        key: randomUUID(),
        name: 'Second stock branch',
      })
    )[0]!.branch_id,
  );
  const otherB = String(
    (await branches.execute(outsider.bearer, { ...create, tenant: other, key: randomUUID() }))[0]!
      .branch_id,
  );
  const config: Extract<BranchCommand, { kind: 'CONFIGURE' }> = {
    kind: 'CONFIGURE',
    tenant: t,
    branch: b,
    version: '1',
    name: 'Stock branch',
    timezone: 'America/Tijuana',
    status: 'ACTIVE',
    weekly: Array.from({ length: 7 }, (_, i) => ({ day: i + 1, start: 0, end: 1440 })),
    exceptions: {},
    lead: 0,
    advance: 7,
    contact: null,
  };
  await branches.execute(owner.bearer, config);
  await branches.execute(owner.bearer, { ...config, branch: second });
  await branches.execute(outsider.bearer, { ...config, tenant: other, branch: otherB });
  await admin.query(
    "INSERT INTO piyre.memberships(tenant_id,user_id,role) VALUES($1,$2,'MANAGER'),($1,$3,'PREPARER')",
    [t, manager.id, staff.id],
  );
  await branches.execute(owner.bearer, {
    kind: 'STAFF',
    tenant: t,
    branch: b,
    version: '2',
    user: manager.id,
    role: 'MANAGER',
    enabled: true,
  });
  await branches.execute(owner.bearer, {
    kind: 'STAFF',
    tenant: t,
    branch: b,
    version: '3',
    user: staff.id,
    role: 'PREPARER',
    enabled: true,
  });
  let v = '0';
  const mutate = async (cmd: CatalogMutation) => {
    v = String(
      (await catalog.execute(owner.bearer, t, { ...cmd, key: randomUUID(), version: v }))[0]!
        .version,
    );
  };
  const category = randomUUID(),
    product = randomUUID(),
    variant = randomUUID(),
    assignedVariant = randomUUID();
  const draft = {
    op: 'PRODUCT' as const,
    body: {
      id: product,
      category,
      name: 'Stock product',
      description: 'Synthetic',
      status: 'DRAFT' as const,
    },
  };
  await mutate({
    op: 'CATEGORY',
    body: { id: category, parent: null, name: 'Inventory', archived: false },
  });
  await mutate(draft);
  await mutate({
    op: 'VARIANT',
    body: {
      id: variant,
      product,
      name: 'Local',
      sku: 'INV_LOCAL',
      barcode: null,
      status: 'ACTIVE',
    },
  });
  await mutate({
    op: 'VARIANT',
    body: {
      id: assignedVariant,
      product,
      name: 'Assigned',
      sku: 'INV_ASSIGNED',
      barcode: null,
      status: 'ACTIVE',
    },
  });
  await mutate({ op: 'OFFER', body: { id: variant, branch: b, amount: '1000', enabled: true } });
  await mutate({
    op: 'OFFER',
    body: { id: assignedVariant, branch: b, amount: '1200', enabled: true },
  });
  await mutate({ ...draft, body: { ...draft.body, status: 'PUBLISHED' } });
  const quotes = new QuoteManagement(broker, provider);
  const scope = { tenant: t, branch: b };
  const modifier = randomUUID();
  await mutate({
    op: 'MODIFIER',
    body: { id: modifier, product, name: 'Extra', amount: '51', maxQty: 2, archived: false },
  });
  const cart = randomUUID();
  const open: CartCommand = {
    ...scope,
    cart,
    key: randomUUID(),
    version: '0',
    op: 'OPEN',
    lines: [],
  };
  await carts.mutate(consumer.bearer, open);
  const line1 = randomUUID(),
    line2 = randomUUID();
  const edited = await carts.mutate(consumer.bearer, {
    ...open,
    key: randomUUID(),
    version: '1',
    op: 'REPLACE',
    lines: [
      { id: line1, variant, quantity: 2, modifiers: [{ id: modifier, quantity: 2 }] },
      { id: line2, variant: assignedVariant, quantity: 1, modifiers: [] },
    ],
  });
  const slot = randomUUID();
  await admin.query(
    'INSERT INTO piyre.stock_balances(tenant_id,branch_id,variant_id,on_hand) VALUES($1,$2,$3,5),($1,$2,$4,5)',
    [t, b, variant, assignedVariant],
  );
  await admin.query(
    "INSERT INTO piyre.pickup_slots(tenant_id,branch_id,id,start_at,end_at,capacity) VALUES($1,$2,$3,now()+interval '1 hour',now()+interval '75 minutes',5)",
    [t, b, slot],
  );
  const cmd: QuoteCommand = {
    ...scope,
    cart,
    key: randomUUID(),
    cartVersion: edited.version,
    slot,
    policyVersion: '1',
  };
  const conflict = (e: unknown) => e instanceof QuoteError && e.code === 'CONFLICT';
  await assert.rejects(quotes.create(consumer.bearer, cmd), conflict);
  await admin.query(
    "INSERT INTO piyre.quote_policies(tenant_id,branch_id,version,ttl_minutes,discount_bps,tax_bps,tax_mode,approval_ref) VALUES($1,$2,1,5,333,777,'EXCLUSIVE','SYNTHETIC_TEST')",
    [t, b],
  );
  assert.deepEqual(await quotes.policy(consumer.bearer, scope), {
    version: '1',
    ttlMinutes: 5,
    discountBps: 333,
    taxBps: 777,
    taxMode: 'EXCLUSIVE',
    mode: 'sandbox',
  });
  await assert.rejects(quotes.create(consumer.bearer, { ...cmd, cartVersion: '1' }), conflict);
  const tampered = { ...cmd, totalMinor: '1' };
  await assert.rejects(quotes.create(consumer.bearer, tampered), { code: 'INVALID' });
  await assert.rejects(quotes.create(outsider.bearer, cmd), { code: 'DENIED' });
  await assert.rejects(quotes.create(consumer.bearer, { ...cmd, branch: second }), {
    code: 'DENIED',
  });
  await assert.rejects(quotes.create(consumer.bearer, { ...cmd, slot: randomUUID() }), conflict);
  const balances = async () =>
    (
      await admin.query(
        'SELECT variant_id,on_hand,reserved,version FROM piyre.stock_balances WHERE tenant_id=$1 ORDER BY variant_id',
        [t],
      )
    ).rows;
  const financial = async () =>
    (
      await admin.query(
        'SELECT (SELECT count(*) FROM piyre.orders WHERE tenant_id=$1) orders,(SELECT count(*) FROM piyre.journal_entries WHERE tenant_id=$1) journal,(SELECT count(*) FROM piyre.inventory_reservations WHERE tenant_id=$1) reservations,(SELECT count(*) FROM piyre.outbox WHERE tenant_id=$1) outbox',
        [t],
      )
    ).rows;
  const before = await balances(),
    moneyBefore = await financial();
  const results = await Promise.all(
    Array.from({ length: 8 }, () => quotes.create(consumer.bearer, cmd)),
  );
  const q = results[0]!;
  for (const r of results) assert.deepEqual(r, q);
  assert.equal(q.version, '1');
  assert.equal(q.subtotalMinor, '3404');
  assert.equal(q.discountMinor, '113');
  assert.equal(q.taxMinor, '256');
  assert.equal(q.totalMinor, '3547');
  assert.equal(q.lines.find((l) => l.id === line1)?.totalMinor, '2297');
  assert.equal(Date.parse(q.expiresAt) - Date.parse(q.createdAt), 300000);
  assert.deepEqual(await quotes.read(consumer.bearer, scope, q.id), q);
  await assert.rejects(quotes.read(outsider.bearer, scope, q.id), { code: 'DENIED' });
  await assert.rejects(quotes.create(consumer.bearer, { ...cmd, slot: randomUUID() }), conflict);
  await assert.rejects(admin.query('UPDATE piyre.quotes SET total_minor=1 WHERE id=$1', [q.id]), {
    code: '55000',
  });
  await assert.rejects(
    admin.query(
      "INSERT INTO piyre.quote_lines(tenant_id,branch_id,quote_id,snapshot,qty,amount_minor) VALUES($1,$2,$3,'{}',1,1)",
      [t, b, q.id],
    ),
    { code: '55000' },
  );
  await assert.rejects(broker.query('SELECT * FROM piyre.quote_policies'), { code: '42501' });
  await assert.rejects(broker.query('SELECT piyre_authz.quote_read($1,$2,$3)', [t, b, q.id]), {
    code: '42501',
  });
  assert.deepEqual(await balances(), before);
  assert.deepEqual(await financial(), moneyBefore);
  await admin.query(
    'UPDATE piyre.stock_balances SET on_hand=1 WHERE tenant_id=$1 AND variant_id=$2',
    [t, variant],
  );
  await assert.rejects(quotes.create(consumer.bearer, { ...cmd, key: randomUUID() }), conflict);
  await admin.query(
    'UPDATE piyre.stock_balances SET on_hand=5 WHERE tenant_id=$1 AND variant_id=$2',
    [t, variant],
  );
  await admin.query('UPDATE piyre.pickup_slots SET capacity=0 WHERE id=$1', [slot]);
  await assert.rejects(quotes.create(consumer.bearer, { ...cmd, key: randomUUID() }), conflict);
  await admin.query('UPDATE piyre.pickup_slots SET capacity=5 WHERE id=$1', [slot]);
  await admin.query(
    "INSERT INTO piyre.quote_policies(tenant_id,branch_id,version,ttl_minutes,discount_bps,tax_bps,tax_mode,approval_ref) VALUES($1,$2,2,2,333,777,'INCLUDED','SYNTHETIC_TEST')",
    [t, b],
  );
  await assert.rejects(quotes.create(consumer.bearer, { ...cmd, key: randomUUID() }), conflict);
  const included = await quotes.create(consumer.bearer, {
    ...cmd,
    key: randomUUID(),
    policyVersion: '2',
  });
  assert.equal(included.version, '2');
  assert.equal(included.totalMinor, '3291');
  assert.equal(included.taxMinor, '238');
  assert.equal(Date.parse(included.expiresAt) - Date.parse(included.createdAt), 120000);
  await mutate({ op: 'OFFER', body: { id: variant, branch: b, amount: '1300', enabled: true } });
  const updated = await quotes.create(consumer.bearer, {
    ...cmd,
    key: randomUUID(),
    policyVersion: '2',
  });
  assert.equal(updated.subtotalMinor, '4004');
  assert.deepEqual(await quotes.create(consumer.bearer, cmd), q);
  await mutate({
    op: 'MODIFIER',
    body: { id: modifier, product, name: 'Extra', amount: '51', maxQty: 2, archived: true },
  });
  await assert.rejects(
    quotes.create(consumer.bearer, { ...cmd, key: randomUUID(), policyVersion: '2' }),
    conflict,
  );
  assert.deepEqual(await quotes.read(consumer.bearer, scope, q.id), q);
  assert.deepEqual(await financial(), moneyBefore);
  await mkdir('artifacts/f06', { recursive: true });
  await writeFile(
    'artifacts/f06/quote.json',
    JSON.stringify(
      {
        at: 'AT-004',
        sha: process.env.GITHUB_SHA ?? 'local',
        mode: 'sandbox',
        checks: [
          'server price',
          'integer rounding',
          'immutable snapshot',
          'replay',
          'policy consent',
          'scope',
          'availability',
          'no financial writes',
        ],
        replays: 8,
        result: 'PASS',
      },
      null,
      2,
    ) + '\n',
  );
  console.log(
    'PASS AT-004: exact MXN quotes; server pricing, immutable versions, eight replays, availability, policy consent and no financial writes',
  );
} finally {
  await Promise.all(pools.map((p) => p.end()));
  for (const role of roles) {
    await admin.query('DELETE FROM piyre_authz.principals WHERE login_name=$1', [role]);
    await admin.query(`DROP ROLE "${role}"`);
  }
  await admin.end();
}
