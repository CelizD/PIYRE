import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import pg from 'pg';
import { mkdir, writeFile } from 'node:fs/promises';
import { SupabaseIdentityProvider } from '../../auth/src/index';
import { persistIdentity } from './identity';
import { SessionRegistry } from './sessions';
import { BranchManagement, type BranchCommand } from './branch-management';
import { CatalogManagement, type CatalogMutation } from './catalog-management';
import { InventoryManagement, type InventoryCommand } from './inventory-management';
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
try {
  const identities = await service('piyre_identity_service');
  const sessions = await service('piyre_session_service');
  const broker = await service('piyre_request_broker');
  const reader = await service('piyre_catalog_reader');
  const registry = new SessionRegistry(sessions, provider);
  const merchant = new MerchantOnboarding(broker, provider);
  const branches = new BranchManagement(broker, provider);
  const catalog = new CatalogManagement(broker, provider);
  const inventory = new InventoryManagement(broker, provider);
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
        name: 'Inventory fixture',
      })
    )[0]!.tenant_id,
  );
  const other = String(
    (
      await merchant.execute(outsider.bearer, {
        kind: 'REGISTER',
        key: randomUUID(),
        name: 'Other stock fixture',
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
  await mutate({ ...draft, body: { ...draft.body, status: 'PUBLISHED' } });
  const initial: Extract<InventoryCommand, { kind: 'ADJUST' }> = {
    kind: 'ADJUST',
    tenant: t,
    branch: b,
    variant,
    key: randomUUID(),
    version: '0',
    delta: 10,
    reason: 'RECEIPT',
    evidence: randomUUID(),
    source: 'LOCAL',
    assignment: null,
  };
  const adjust = async (command: InventoryCommand, bearer = owner.bearer) =>
    (await inventory.execute(bearer, command))[0]!;
  for (const user of [outsider, staff, reviewer, consumer, low])
    await assert.rejects(adjust(initial, user.bearer));
  await assert.rejects(adjust({ ...initial, branch: otherB }));
  await assert.rejects(adjust({ ...initial, variant: randomUUID() }));
  await assert.rejects(adjust({ ...initial, delta: -2 }));
  await assert.rejects(adjust({ ...initial, delta: 0 }));
  await assert.rejects(adjust({ ...initial, delta: 1.5 }));
  await assert.rejects(adjust({ ...initial, version: '01' }));
  const replay = await Promise.all(Array.from({ length: 12 }, () => adjust(initial)));
  assert.ok(replay.every((x) => x.movement_id === replay[0]!.movement_id));
  assert.deepEqual(
    { ...replay[0], movement_id: 'fixture' },
    { movement_id: 'fixture', result_version: '1', on_hand: 10, reserved: 0, available: 10 },
  );
  await assert.rejects(adjust({ ...initial, delta: 11 }));
  await assert.rejects(adjust({ ...initial, branch: second }));
  await assert.rejects(adjust({ ...initial, key: randomUUID() }));
  const change = (
    version: string,
    delta: number,
    reason: Extract<InventoryCommand, { kind: 'ADJUST' }>['reason'] = 'COUNT_CORRECTION',
  ) => ({ ...initial, key: randomUUID(), evidence: randomUUID(), version, delta, reason });
  const concurrent = await Promise.allSettled([adjust(change('1', 2)), adjust(change('1', 2))]);
  assert.equal(concurrent.filter((r) => r.status === 'fulfilled').length, 1);
  await assert.rejects(adjust(change('1', 1)));
  await assert.rejects(adjust(change('2', -13)));
  await assert.rejects(adjust(change('2', -1, 'RECEIPT')));
  await assert.rejects(adjust(change('2', 1, 'DAMAGE')));
  const damaged = await adjust(change('2', -2, 'DAMAGE'), manager.bearer);
  assert.equal(damaged.on_hand, 10);
  await assert.rejects(adjust({ ...initial, branch: second, key: randomUUID() }, manager.bearer));
  const read = async (
    bearer = owner.bearer,
    limit = 100,
    before: string | null = null,
    branch = b,
    i = variant,
  ) =>
    (await adjust({ kind: 'READ', tenant: t, branch, variant: i, limit, before }, bearer))
      .inventory as Record<string, unknown>;
  assert.equal((await read(manager.bearer)).version, '3');
  await assert.rejects(read(outsider.bearer));
  await assert.rejects(read(staff.bearer));
  // Existing reservation commands acquire the same position lock; no stock/cupo changes in this block.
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
      const r = await fn(c);
      await c.query('SELECT piyre_authz.clear_request()');
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  };
  const slot = await insert(
    "INSERT INTO piyre.pickup_slots(tenant_id,branch_id,start_at,end_at,capacity) VALUES($1,$2,now()+interval '1 hour',now()+interval '90 minutes',5)",
    [t, b],
  );
  const reserve = async (qty: number) =>
    String(
      (
        await bind(consumer.bearer, (c) =>
          c.query('SELECT piyre_commands.reserve($1,$2,$3,$4,$5::uuid[],$6::integer[]) AS id', [
            t,
            b,
            slot,
            randomUUID(),
            [variant],
            [qty],
          ]),
        )
      ).rows[0]!.id,
    );
  const r = await reserve(6);
  let stock = await read();
  assert.equal(stock.reserved, 6);
  assert.equal(stock.available, 4);
  assert.equal(stock.version, '4');
  await assert.rejects(adjust(change('4', -5)));
  const contention = await Promise.allSettled([reserve(4), adjust(change('4', -4, 'DAMAGE'))]);
  assert.equal(contention.filter((x) => x.status === 'fulfilled').length, 1);
  stock = await read();
  assert.equal(stock.available, 0);
  assert.equal(stock.version, '5');
  await bind(consumer.bearer, (c) =>
    c.query('SELECT piyre_commands.release_own_reservation($1,$2,$3,1)', [t, b, r]),
  );
  stock = await read();
  assert.equal(stock.available, 6);
  assert.equal(stock.version, '6');
  assert.ok(Number(stock.onHand) >= Number(stock.reserved));
  // Replay returns original snapshot, not current stock.
  assert.deepEqual(await adjust(initial), replay[0]);
  const history = stock.movements as Record<string, unknown>[];
  assert.equal(
    history.reduce((a, m) => a + Number(m.delta), 0),
    stock.onHand,
  );
  assert.equal(
    history.reduce((a, m) => a + Number(m.reserved_delta), 0),
    stock.reserved,
  );
  const first = await read(owner.bearer, 2);
  const next = await read(owner.bearer, 2, String(first.nextCursor));
  const firstIds = (first.movements as Record<string, unknown>[]).map((m) => m.id);
  assert.ok((next.movements as Record<string, unknown>[]).every((m) => !firstIds.includes(m.id)));
  await assert.rejects(read(owner.bearer, 2, randomUUID()));
  await assert.rejects(read(owner.bearer, 101));
  const assigned = {
    ...initial,
    key: randomUUID(),
    variant: assignedVariant,
    delta: 8,
    source: 'ASSIGNED' as const,
    assignment: randomUUID(),
    reason: 'ASSIGNMENT_INCREASE' as const,
  };
  await assert.rejects(adjust(assigned, manager.bearer));
  await adjust(assigned);
  await assert.rejects(adjust({ ...assigned, branch: second, key: randomUUID() }));
  await assert.rejects(
    adjust({
      ...assigned,
      version: '1',
      key: randomUUID(),
      source: 'LOCAL',
      assignment: null,
      reason: 'RECEIPT',
    }),
  );
  await assert.rejects(
    adjust({ ...assigned, version: '1', key: randomUUID(), assignment: randomUUID() }),
  );
  const reduced = await adjust({
    ...assigned,
    version: '1',
    key: randomUUID(),
    delta: -3,
    reason: 'ASSIGNMENT_DECREASE',
  });
  assert.equal(reduced.on_hand, 5);
  await assert.rejects(
    adjust({
      ...assigned,
      version: '2',
      key: randomUUID(),
      delta: -6,
      reason: 'ASSIGNMENT_DECREASE',
    }),
  );
  const huge = await adjust({ ...initial, branch: second, key: randomUUID(), delta: 2147483647 });
  assert.equal(huge.on_hand, 2147483647);
  await assert.rejects(
    adjust({ ...initial, branch: second, key: randomUUID(), version: '1', delta: 1 }),
  );
  // Verify immutability and privilege catalog. Runtime cannot modify any stock row directly.
  await assert.rejects(
    broker.query('UPDATE piyre.stock_balances SET on_hand=0 WHERE tenant_id=$1', [t]),
  );
  await assert.rejects(broker.query('SELECT * FROM piyre.inventory_adjustments'));
  await assert.rejects(reader.query('SELECT * FROM piyre.stock_balances'));
  await assert.rejects(
    admin.query("UPDATE piyre.stock_movements SET reason='changed' WHERE tenant_id=$1", [t]),
  );
  await assert.rejects(
    admin.query('DELETE FROM piyre.inventory_adjustments WHERE tenant_id=$1', [t]),
  );
  await assert.rejects(
    admin.query(
      "UPDATE piyre.stock_balances SET source_mode='LOCAL',assignment_ref=null WHERE tenant_id=$1 AND variant_id=$2",
      [t, assignedVariant],
    ),
  );
  const audit = await admin.query(
    "SELECT (SELECT count(*)::int FROM piyre.inventory_adjustments WHERE tenant_id=$1) AS adjustments,(SELECT count(*)::int FROM piyre.audit_events WHERE tenant_id=$1 AND action='inventory.adjusted') AS audits,(SELECT count(*)::int FROM piyre.stock_movements WHERE tenant_id=$1 AND source_ref LIKE 'inventory:%') AS moves",
    [t],
  );
  assert.equal(audit.rows[0]!.adjustments, audit.rows[0]!.audits);
  assert.equal(audit.rows[0]!.adjustments, audit.rows[0]!.moves);
  assert.equal(
    (
      await admin.query('SELECT count(*)::int AS n FROM piyre.journal_entries WHERE tenant_id=$1', [
        t,
      ])
    ).rows[0]!.n,
    0,
  );
  assert.equal(
    (
      await admin.query(
        'SELECT count(*)::int AS n FROM piyre.merchant_payment_profiles WHERE tenant_id=$1',
        [t],
      )
    ).rows[0]!.n,
    0,
  );
  // Closure / suspension and staff revocation deny new mutations or reads.
  await branches.execute(owner.bearer, {
    kind: 'STAFF',
    tenant: t,
    branch: b,
    version: '4',
    user: manager.id,
    role: 'MANAGER',
    enabled: false,
  });
  await assert.rejects(read(manager.bearer));
  await branches.execute(owner.bearer, { ...config, version: '5', status: 'SUSPENDED' });
  await assert.rejects(read());
  await assert.rejects(adjust(change('6', 1)));
  await branches.execute(owner.bearer, { ...config, version: '6' });
  assert.deepEqual(await read(), stock);
  await merchant.execute(reviewer.bearer, { ...review, version: '2', decision: 'SUSPENDED' });
  await assert.rejects(read());
  await assert.rejects(adjust(change('6', 1)));
  const persisted = await admin.query(
    'SELECT on_hand,reserved,version FROM piyre.stock_balances WHERE tenant_id=$1 AND branch_id=$2 AND variant_id=$3',
    [t, b, variant],
  );
  assert.deepEqual(persisted.rows[0], {
    on_hand: stock.onHand,
    reserved: stock.reserved,
    version: stock.version,
  });
  await mkdir('artifacts/f05', { recursive: true });
  await writeFile(
    'artifacts/f05/inventory.json',
    JSON.stringify(
      {
        sha: process.env.GITHUB_SHA ?? 'local',
        mode: 'sandbox',
        checks: [
          'idempotency',
          'CAS',
          'stock/reservation race',
          'history conservation',
          'scope and revocation',
          'local/assigned source',
          'bounds and overflow',
          'immutable movements',
          'no money mutation',
        ],
        financialWrites: 0,
      },
      null,
      2,
    ) + '\n',
  );
  console.log(
    'PASS F05.01: inventory local/assigned, replay, CAS, reservation contention, bounds, history, RBAC, immutable source and no financial writes',
  );
} finally {
  await Promise.all(pools.map((p) => p.end()));
  for (const role of roles) await admin.query(`DROP ROLE "${role}"`);
  await admin.end();
}
