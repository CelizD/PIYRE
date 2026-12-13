import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { mkdir, writeFile } from 'node:fs/promises';
import { SupabaseIdentityProvider } from '../../auth/src/index';
import { persistIdentity } from './identity';
import { SessionRegistry } from './sessions';
import { BranchManagement, type BranchCommand } from './branch-management';
import { CatalogManagement, type CatalogMutation } from './catalog-management';
import { CartManagement, CartError, type CartCommand } from './cart-management';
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
  const low = await login(identities, registry, 'aal1', owner.uid);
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
  const scope = { tenant: t, branch: b };
  const modifier = randomUUID();
  await mutate({
    op: 'MODIFIER',
    body: { id: modifier, product, name: 'Extra', amount: '50', maxQty: 2, archived: false },
  });
  const sideProduct = randomUUID(),
    sideModifier = randomUUID();
  await mutate({ op: 'PRODUCT', body: { ...draft.body, id: sideProduct, name: 'Other product' } });
  await mutate({
    op: 'MODIFIER',
    body: {
      id: sideModifier,
      product: sideProduct,
      name: 'Wrong product',
      amount: '10',
      maxQty: 1,
      archived: false,
    },
  });
  const untouched = async () =>
    (
      await admin.query(
        `SELECT
    (SELECT count(*)::int FROM piyre.stock_movements WHERE tenant_id=$1) AS stock,
    (SELECT count(*)::int FROM piyre.inventory_reservations WHERE tenant_id=$1) AS reservations,
    (SELECT count(*)::int FROM piyre.pickup_slots WHERE tenant_id=$1) AS slots,
    (SELECT count(*)::int FROM piyre.quotes WHERE tenant_id=$1) AS quotes,
    (SELECT count(*)::int FROM piyre.orders WHERE tenant_id=$1) AS orders,
    (SELECT count(*)::int FROM piyre.journal_entries WHERE tenant_id=$1) AS journal,
    (SELECT count(*)::int FROM piyre.fund_lots WHERE tenant_id=$1) AS lots,
    (SELECT count(*)::int FROM piyre.balance_projection WHERE tenant_id=$1) AS balances`,
        [t],
      )
    ).rows[0]!;
  const before = await untouched();
  const open: CartCommand = {
    ...scope,
    cart: randomUUID(),
    key: randomUUID(),
    op: 'OPEN',
    version: '0',
    lines: [],
  };
  const draftCart = await carts.mutate(consumer.bearer, open);
  assert.equal(draftCart.version, '1');
  assert.deepEqual(draftCart.lines, []);
  assert.deepEqual(await carts.mutate(consumer.bearer, open), draftCart);
  assert.deepEqual(await carts.read(consumer.bearer, scope), draftCart);
  await assert.rejects(
    carts.mutate(consumer.bearer, { ...open, key: randomUUID(), cart: randomUUID() }),
    (e) => e instanceof CartError && e.code === 'CONFLICT',
  );
  const replace: CartCommand = {
    ...open,
    key: randomUUID(),
    version: '1',
    op: 'REPLACE',
    lines: [{ id: randomUUID(), variant, quantity: 2, modifiers: [{ id: modifier, quantity: 2 }] }],
  };
  const saved = await carts.mutate(consumer.bearer, replace);
  assert.equal(saved.version, '2');
  assert.deepEqual(saved.lines, replace.lines);
  assert.deepEqual(await carts.mutate(consumer.bearer, replace), saved);
  assert.deepEqual(
    await new CartManagement(broker, provider).read(consumer.bearer, scope, open.cart),
    saved,
  );
  await assert.rejects(carts.mutate(consumer.bearer, { ...replace, lines: [] }));
  for (const u of [owner, manager, staff, outsider, reviewer, low]) {
    await assert.rejects(carts.read(u.bearer, scope, open.cart));
    await assert.rejects(carts.mutate(u.bearer, { ...replace, key: randomUUID(), version: '2' }));
  }
  await assert.rejects(carts.read(consumer.bearer, { tenant: other, branch: otherB }, open.cart));
  await assert.rejects(
    carts.mutate(consumer.bearer, { ...replace, key: randomUUID(), version: '2', branch: second }),
  );
  const line = replace.lines[0]!;
  const invalid = [
    { ...line, id: randomUUID(), quantity: 0 },
    { ...line, id: randomUUID(), quantity: 1.5 },
    { ...line, id: randomUUID(), variant: randomUUID() },
    { ...line, id: randomUUID(), modifiers: [{ id: modifier, quantity: 3 }] },
    { ...line, id: randomUUID(), modifiers: [{ id: sideModifier, quantity: 1 }] },
    {
      ...line,
      id: randomUUID(),
      modifiers: [
        { id: modifier, quantity: 1 },
        { id: modifier, quantity: 1 },
      ],
    },
    { ...line, id: randomUUID(), price: '1' },
  ];
  for (const bad of invalid) {
    await assert.rejects(
      carts.mutate(consumer.bearer, {
        ...replace,
        key: randomUUID(),
        version: '2',
        lines: [line, bad],
      }),
    );
    assert.deepEqual(await carts.read(consumer.bearer, scope, open.cart), saved);
  }
  await assert.rejects(
    carts.mutate(consumer.bearer, {
      ...replace,
      key: randomUUID(),
      version: '2',
      lines: [
        { ...line, quantity: 1000 },
        { ...line, id: randomUUID(), quantity: 1 },
      ],
    }),
  );
  await assert.rejects(
    carts.mutate(consumer.bearer, {
      ...replace,
      key: randomUUID(),
      version: '2',
      lines: [line, line],
    }),
  );
  const secondCart = await carts.mutate(consumer.bearer, {
    ...open,
    branch: second,
    cart: randomUUID(),
    key: randomUUID(),
  });
  await assert.rejects(
    carts.mutate(consumer.bearer, {
      ...replace,
      branch: second,
      cart: secondCart.id,
      key: randomUUID(),
    }),
  );
  const concurrent = Array.from({ length: 12 }, () =>
    carts.mutate(consumer.bearer, {
      ...replace,
      key: randomUUID(),
      version: '2',
      lines: [{ ...line, quantity: 3 }],
    }),
  );
  const race = await Promise.allSettled(concurrent);
  assert.equal(race.filter((x) => x.status === 'fulfilled').length, 1);
  for (const x of race)
    if (x.status === 'rejected')
      assert.ok(x.reason instanceof CartError && x.reason.code === 'CONFLICT');
  const winner = await carts.read(consumer.bearer, scope, open.cart);
  assert.equal(winner?.version, '3');
  assert.ok(winner);
  assert.equal(winner.lines[0]?.quantity, 3);
  await mutate({
    op: 'MODIFIER',
    body: { id: modifier, product, name: 'Extra', amount: '50', maxQty: 2, archived: true },
  });
  await assert.rejects(
    carts.mutate(consumer.bearer, { ...replace, key: randomUUID(), version: '3' }),
  );
  assert.deepEqual(await carts.read(consumer.bearer, scope, open.cart), winner);
  const valid = await carts.mutate(consumer.bearer, {
    ...replace,
    key: randomUUID(),
    version: '3',
    lines: [
      { ...line, modifiers: [] },
      { id: randomUUID(), variant: assignedVariant, quantity: 1, modifiers: [] },
    ],
  });
  assert.equal(valid.version, '4');
  const clear = await carts.mutate(consumer.bearer, {
    ...replace,
    key: randomUUID(),
    version: '4',
    lines: [],
  });
  assert.equal(clear.lines.length, 0);
  const archived = await carts.mutate(consumer.bearer, {
    ...open,
    key: randomUUID(),
    op: 'ARCHIVE',
    version: '5',
  });
  assert.equal(archived.archived, true);
  assert.equal(await carts.read(consumer.bearer, scope), null);
  assert.deepEqual(await carts.read(consumer.bearer, scope, open.cart), archived);
  await assert.rejects(
    carts.mutate(consumer.bearer, { ...replace, key: randomUUID(), version: '6', lines: [] }),
  );
  const next = await carts.mutate(consumer.bearer, {
    ...open,
    key: randomUUID(),
    cart: randomUUID(),
  });
  assert.equal(next.version, '1');
  assert.notEqual(next.id, open.cart);
  await assert.rejects(broker.query('SELECT * FROM piyre.cart_commands'), { code: '42501' });
  await assert.rejects(broker.query('DELETE FROM piyre.cart_lines WHERE tenant_id=$1', [t]), {
    code: '42501',
  });
  await assert.rejects(broker.query('SELECT piyre_authz.cart_read($1,$2,$3)', [t, b, next.id]), {
    code: '42501',
  });
  assert.deepEqual(await untouched(), before);
  assert.equal(
    (
      await admin.query('SELECT count(*)::int AS n FROM piyre.cart_commands WHERE tenant_id=$1', [
        t,
      ])
    ).rows[0]!.n,
    8,
  );
  await mkdir('artifacts/f06', { recursive: true });
  await writeFile(
    'artifacts/f06/cart.json',
    JSON.stringify(
      {
        sha: process.env.GITHUB_SHA ?? 'local',
        mode: 'sandbox',
        cas: { attempts: 12, winners: 1 },
        checks: [
          'owned persistent draft',
          'scope',
          'modifier max/product/archive',
          'atomic rollback',
          'exact replay',
          'archived history',
          'private mutation ACL',
          'no stock or money mutation',
        ],
        financialWrites: 0,
      },
      null,
      2,
    ) + '\n',
  );
  console.log(
    'PASS F06.01: owned draft, modifiers, cross-scope and price injection rejected, rollback, 12 CAS/1 winner, replay, archive and no inventory/financial writes',
  );
} finally {
  await Promise.all(pools.map((p) => p.end()));
  for (const role of roles) {
    await admin.query('DELETE FROM piyre_authz.principals WHERE login_name=$1', [role]);
    await admin.query(`DROP ROLE "${role}"`);
  }
  await admin.end();
}
