import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import pg from 'pg';
import { mkdir, writeFile } from 'node:fs/promises';
import { SupabaseIdentityProvider } from '../../auth/src/index';
import { persistIdentity } from './identity';
import { SessionRegistry } from './sessions';
import { BranchManagement, type BranchCommand } from './branch-management';
import { CatalogManagement, type CatalogMutation } from './catalog-management';
import { PickupCapacity, type PickupMutation } from './pickup-capacity';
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
try {
  const identities = await service('piyre_identity_service');
  const sessions = await service('piyre_session_service');
  const broker = await service('piyre_request_broker');
  const reader = await service('piyre_catalog_reader');
  const registry = new SessionRegistry(sessions, provider);
  const merchant = new MerchantOnboarding(broker, provider);
  const branches = new BranchManagement(broker, provider);
  const catalog = new CatalogManagement(broker, provider);
  const capacity = new PickupCapacity(broker, provider);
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
        name: 'Capacity fixture',
      })
    )[0]!.tenant_id,
  );
  const other = String(
    (
      await merchant.execute(outsider.bearer, {
        kind: 'REGISTER',
        key: randomUUID(),
        name: 'Other capacity fixture',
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
  // Tijuana historical DST: spring gap, both fall folds, closure overrides.
  const grid = async (day: string) =>
    (
      await admin.query(
        "SELECT starts,ends,to_char(starts AT TIME ZONE 'America/Tijuana','HH24:MI') AS local FROM piyre_authz.pickup_grid($1,$2,$3,$3,30)",
        [t, b, day],
      )
    ).rows;
  const spring = await grid('2026-03-08');
  const fall = await grid('2026-11-01');
  assert.equal(spring.length, 46);
  assert.equal(fall.length, 50);
  assert.equal(spring.filter((x) => x.local.startsWith('02:')).length, 0);
  assert.equal(fall.filter((x) => x.local === '01:30').length, 2);
  assert.equal(new Set(fall.map((x) => x.starts.toISOString())).size, 50);
  for (const x of [...spring, ...fall])
    assert.equal(x.ends.getTime() - x.starts.getTime(), 1800000);
  const days = (
    await admin.query(
      "SELECT to_char((now() AT TIME ZONE 'America/Tijuana')::date+1,'YYYY-MM-DD') AS tomorrow,to_char((now() AT TIME ZONE 'America/Tijuana')::date+2,'YYYY-MM-DD') AS closed",
    )
  ).rows[0]!;
  await branches.execute(owner.bearer, {
    ...config,
    version: '4',
    exceptions: { [days.tomorrow]: [{ start: 600, end: 660 }], [days.closed]: [] },
  });
  const generate: PickupMutation = {
    op: 'GENERATE',
    firstDay: days.tomorrow,
    lastDay: days.closed,
    duration: 30,
    capacity: 1,
    scheduleVersion: '5',
  };
  const mutateCapacity = (
    body: PickupMutation,
    key = randomUUID(),
    bearer = owner.bearer,
    branch = b,
  ) => capacity.mutate(bearer, t, branch, key, body);
  for (const user of [outsider, staff, reviewer, consumer, low])
    await assert.rejects(mutateCapacity(generate, randomUUID(), user.bearer));
  await assert.rejects(mutateCapacity(generate, randomUUID(), manager.bearer, second));
  await assert.rejects(mutateCapacity({ ...generate, scheduleVersion: '4' }));
  const key = randomUUID();
  const generated = await Promise.all(
    Array.from({ length: 8 }, () => mutateCapacity(generate, key, manager.bearer)),
  );
  assert.ok(generated.every((x) => JSON.stringify(x) === JSON.stringify(generated[0])));
  assert.equal(generated[0]!.created, 2);
  const slots = generated[0]!.slots as { id: string; version: string }[];
  const replay = await mutateCapacity(generate);
  assert.equal(replay.created, 0);
  assert.equal(replay.existing, 2);
  await assert.rejects(mutateCapacity({ ...generate, capacity: 2 }, key, manager.bearer));
  await assert.rejects(mutateCapacity({ ...generate, duration: 15 }));
  const row = await capacity.read(owner.bearer, t, b, generate);
  assert.equal((row.slots as unknown[]).length, 2);
  await assert.rejects(capacity.read(outsider.bearer, t, b, generate));
  await admin.query(
    'INSERT INTO piyre.stock_balances(tenant_id,branch_id,variant_id,on_hand) VALUES($1,$2,$3,100)',
    [t, b, variant],
  );
  const reserve = async (slot: string) =>
    String(
      (
        await bind(consumer.bearer, (c) =>
          c.query('SELECT piyre_commands.reserve($1,$2,$3,$4,$5::uuid[],$6::integer[]) AS id', [
            t,
            b,
            slot,
            randomUUID(),
            [variant],
            [1],
          ]),
        )
      ).rows[0]!.id,
    );
  const outcomes = await Promise.allSettled(
    Array.from({ length: 12 }, () => reserve(slots[0]!.id)),
  );
  const winners = outcomes.filter((r) => r.status === 'fulfilled');
  assert.equal(winners.length, 1);
  const winner = winners[0]!;
  assert.equal(winner.status, 'fulfilled');
  const state = async (id: string) =>
    (
      await admin.query(
        'SELECT capacity,reserved,booked,enabled,version FROM piyre.pickup_slots WHERE tenant_id=$1 AND branch_id=$2 AND id=$3',
        [t, b, id],
      )
    ).rows[0]!;
  const held = await state(slots[0]!.id);
  assert.deepEqual(held, { capacity: 1, reserved: 1, booked: 0, enabled: true, version: '2' });
  const edit: PickupMutation = {
    op: 'EDIT',
    slot: slots[0]!.id,
    version: '2',
    capacity: 1,
    enabled: false,
  };
  await assert.rejects(mutateCapacity({ ...edit, capacity: 0 }));
  const edits = await Promise.allSettled([mutateCapacity(edit), mutateCapacity(edit)]);
  assert.equal(edits.filter((e) => e.status === 'fulfilled').length, 1);
  assert.equal((await state(slots[0]!.id)).reserved, 1);
  await assert.rejects(reserve(slots[0]!.id));
  await bind(consumer.bearer, (c) =>
    c.query('SELECT piyre_commands.release_own_reservation($1,$2,$3,1)', [t, b, winner.value]),
  );
  const released = await state(slots[0]!.id);
  assert.equal(released.reserved, 0);
  assert.equal(released.enabled, false);
  await assert.rejects(reserve(slots[0]!.id));
  // Race with a capacity reduction: whichever command wins determines final capacity, never overbook.
  const race = await Promise.allSettled([
    reserve(slots[1]!.id),
    mutateCapacity({ op: 'EDIT', slot: slots[1]!.id, version: '1', capacity: 0, enabled: false }),
  ]);
  assert.equal(race.filter((x) => x.status === 'fulfilled').length, 1);
  const raced = await state(slots[1]!.id);
  assert.ok(raced.reserved + raced.booked <= raced.capacity);
  let booking: string;
  if (race[0]!.status === 'fulfilled') booking = race[0]!.value;
  else {
    await mutateCapacity({
      op: 'EDIT',
      slot: slots[1]!.id,
      version: raced.version,
      capacity: 1,
      enabled: true,
    });
    booking = await reserve(slots[1]!.id);
  }
  // Migration owner only, synthetic consumption; no payment or ledger write.
  await admin.query('SELECT piyre_commands.consume_reservation($1,$2,$3,1)', [t, b, booking]);
  const booked = await state(slots[1]!.id);
  assert.equal(booked.booked, 1);
  assert.equal(booked.reserved, 0);
  await assert.rejects(
    mutateCapacity({
      op: 'EDIT',
      slot: slots[1]!.id,
      version: booked.version,
      capacity: 0,
      enabled: false,
    }),
  );
  await mutateCapacity({
    op: 'EDIT',
    slot: slots[1]!.id,
    version: booked.version,
    capacity: 1,
    enabled: false,
  });
  const final = await state(slots[1]!.id);
  assert.equal(final.booked, 1);
  await branches.execute(owner.bearer, {
    ...config,
    version: '5',
    exceptions: { [days.tomorrow]: [], [days.closed]: [] },
  });
  assert.equal((await capacity.read(owner.bearer, t, b, generate)).slots instanceof Array, true);
  const closed = (await capacity.read(owner.bearer, t, b, generate)).slots as {
    available: number;
  }[];
  assert.ok(closed.every((x) => x.available === 0));
  await assert.rejects(reserve(slots[1]!.id));
  assert.deepEqual(await state(slots[1]!.id), final);
  await assert.rejects(broker.query('SELECT * FROM piyre.pickup_capacity_commands'));
  await assert.rejects(broker.query('UPDATE piyre.pickup_slots SET capacity=999'));
  await assert.rejects(reader.query('SELECT * FROM piyre.pickup_capacity_commands'));
  await assert.rejects(
    admin.query('DELETE FROM piyre.pickup_capacity_commands WHERE tenant_id=$1', [t]),
  );
  const audit = (
    await admin.query(
      "SELECT (SELECT count(*)::int FROM piyre.pickup_capacity_commands WHERE tenant_id=$1) AS commands,(SELECT count(*)::int FROM piyre.audit_events WHERE tenant_id=$1 AND action IN ('pickup.generated','pickup.capacity_edited')) AS events,(SELECT count(*)::int FROM piyre.journal_entries WHERE tenant_id=$1) AS money",
      [t],
    )
  ).rows[0]!;
  assert.equal(audit.commands, audit.events);
  assert.equal(audit.money, 0);
  await mkdir('artifacts/f05', { recursive: true });
  await writeFile(
    'artifacts/f05/pickup-capacity.json',
    JSON.stringify(
      {
        sha: process.env.GITHUB_SHA ?? 'local',
        mode: 'sandbox',
        AT002: { attempts: 12, winners: 1 },
        AT016: { spring: 46, fall: 50, exceptionSlots: 2, closedAvailability: 0 },
        checks: [
          'RBAC',
          'CAS',
          'replay',
          'overlap',
          'disable with hold',
          'capacity race',
          'immutable audit',
          'closure preserves obligations',
        ],
        financialWrites: 0,
      },
      null,
      2,
    ) + '\n',
  );
  console.log(
    'PASS F05.02 AT-002/016: last slot contention, DST folds/gaps, exceptions, CAS, idempotency, scope, closure and unchanged obligations',
  );
} finally {
  await Promise.all(pools.map((p) => p.end()));
  for (const role of roles) await admin.query(`DROP ROLE "${role}"`);
  await admin.end();
}
