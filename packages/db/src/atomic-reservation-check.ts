import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import pg from 'pg';
import { mkdir, writeFile } from 'node:fs/promises';
import { SupabaseIdentityProvider } from '../../auth/src/index';
import { persistIdentity } from './identity';
import { SessionRegistry } from './sessions';
import { BranchManagement, type BranchCommand } from './branch-management';
import { CatalogManagement, type CatalogMutation } from './catalog-management';
import {
  ReservationManagement,
  ReservationError,
  type ReservationInput,
} from './reservation-management';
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
  const reader = await service('piyre_catalog_reader');
  const registry = new SessionRegistry(sessions, provider);
  const merchant = new MerchantOnboarding(broker, provider);
  const branches = new BranchManagement(broker, provider);
  const catalog = new CatalogManagement(broker, provider);
  const reservations = new ReservationManagement(broker, provider);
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
  const policy = { ...scope, key: randomUUID(), version: '0', ttlMinutes: 8, activeLimit: 2 };
  assert.deepEqual(await reservations.policy(manager.bearer, scope), {
    version: '0',
    ttlMinutes: 10,
    activeLimit: 5,
  });
  for (const user of [manager, staff, outsider, reviewer, consumer, low])
    await assert.rejects(reservations.configure(user.bearer, policy));
  await assert.rejects(reservations.configure(owner.bearer, { ...policy, branch: otherB }));
  await assert.rejects(reservations.configure(owner.bearer, { ...policy, ttlMinutes: 31 }));
  await assert.rejects(reservations.configure(owner.bearer, { ...policy, activeLimit: 0 }));
  const cfg = await reservations.configure(owner.bearer, policy);
  assert.deepEqual(cfg, { version: '1', ttlMinutes: 8, activeLimit: 2 });
  assert.deepEqual(await reservations.configure(owner.bearer, policy), cfg);
  await assert.rejects(reservations.configure(owner.bearer, { ...policy, ttlMinutes: 9 }));
  await assert.rejects(reservations.configure(owner.bearer, { ...policy, key: randomUUID() }));
  const sorted = [variant, assignedVariant].sort();
  const ample = sorted[0]!,
    scarce = sorted[1]!;
  await admin.query(
    'INSERT INTO piyre.stock_balances(tenant_id,branch_id,variant_id,on_hand) VALUES($1,$2,$3,100),($1,$2,$4,1)',
    [t, b, ample, scarce],
  );
  const slot = async (cap: number, minutes: number) =>
    String(
      (
        await admin.query(
          "INSERT INTO piyre.pickup_slots(tenant_id,branch_id,start_at,end_at,capacity) VALUES($1,$2,now()+$3*interval '1 minute',now()+($3+15)*interval '1 minute',$4) RETURNING id",
          [t, b, minutes, cap],
        )
      ).rows[0]!.id,
    );
  const main = await slot(100, 60);
  const full = await slot(0, 90);
  const near = await slot(100, 5);
  const input = (slotId = main, lines = [{ variant: ample, quantity: 1 }]): ReservationInput => ({
    ...scope,
    slot: slotId,
    key: randomUUID(),
    lines,
  });
  const conflict = (p: Promise<unknown>) =>
    assert.rejects(p, (e: unknown) => e instanceof ReservationError && e.code === 'CONFLICT');
  const snapshot = async () =>
    (
      await admin.query(
        `SELECT
     (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.variant_id) FROM piyre.stock_balances x WHERE tenant_id=$1) AS stock,
     (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM piyre.pickup_slots x WHERE tenant_id=$1) AS slots,
     (SELECT count(*)::int FROM piyre.inventory_reservations WHERE tenant_id=$1) AS reservations,
     (SELECT count(*)::int FROM piyre.reservation_lines WHERE tenant_id=$1) AS lines,
     (SELECT count(*)::int FROM piyre.slot_reservations WHERE tenant_id=$1) AS slot_reservations,
     (SELECT count(*)::int FROM piyre.stock_movements WHERE tenant_id=$1) AS movements,
     (SELECT count(*)::int FROM piyre.outbox WHERE tenant_id=$1) AS events,
     (SELECT count(*)::int FROM piyre.audit_events WHERE tenant_id=$1) AS audits`,
        [t],
      )
    ).rows[0]!;
  // Last SKU fails after first SKU was updated, or slot fails after all stock rows were updated.
  const before = await snapshot();
  await conflict(
    reservations.reserve(
      consumer.bearer,
      input(main, [
        { variant: ample, quantity: 1 },
        { variant: scarce, quantity: 2 },
      ]),
    ),
  );
  await conflict(reservations.reserve(consumer.bearer, input(full)));
  await conflict(reservations.reserve(consumer.bearer, { ...input(), branch: otherB }));
  assert.deepEqual(await snapshot(), before);
  const buyers = await Promise.all(
    Array.from({ length: 10 }, () => login(identities, registry, 'aal1')),
  );
  const attempts = buyers.flatMap((buyer, i) =>
    Array.from({ length: 5 }, (_, j) => ({
      buyer,
      cmd: input(
        main,
        (i + j) % 2
          ? [
              { variant: ample, quantity: 1 },
              { variant: scarce, quantity: 1 },
            ]
          : [
              { variant: scarce, quantity: 1 },
              { variant: ample, quantity: 1 },
            ],
      ),
    })),
  );
  const outcomes = await Promise.allSettled(
    attempts.map(({ buyer, cmd }) => reservations.reserve(buyer.bearer, cmd)),
  );
  const successes = outcomes.flatMap((result, i) =>
    result.status === 'fulfilled' ? [{ state: result.value, ...attempts[i]! }] : [],
  );
  assert.equal(successes.length, 1);
  for (const result of outcomes)
    if (result.status === 'rejected')
      assert.ok(result.reason instanceof ReservationError && result.reason.code === 'CONFLICT');
  const winner = successes[0]!;
  assert.equal(winner.state.policy_version, '1');
  assert.equal(winner.state.policy_ttl_minutes, 8);
  assert.equal(winner.state.policy_active_limit, 2);
  assert.ok(winner.state.expires_at.getTime() - winner.state.reserved_at!.getTime() === 480000);
  const after = await snapshot();
  assert.equal(after.reservations, before.reservations + 1);
  assert.equal(after.lines, before.lines + 2);
  assert.equal(after.slot_reservations, before.slot_reservations + 1);
  assert.equal(after.events, before.events + 1);
  assert.equal(after.audits, before.audits + 1);
  assert.equal(after.movements, before.movements + 2);
  assert.ok(
    after.stock.every(
      (x: { reserved: number; version: number }) => x.reserved === 1 && x.version === 2,
    ),
  );
  const replay = await Promise.all(
    Array.from({ length: 8 }, () =>
      reservations.reserve(winner.buyer.bearer, {
        ...winner.cmd,
        lines: [...winner.cmd.lines].reverse(),
      }),
    ),
  );
  assert.ok(replay.every((x) => x.id === winner.state.id));
  assert.deepEqual(await snapshot(), after);
  await conflict(
    reservations.reserve(winner.buyer.bearer, {
      ...winner.cmd,
      lines: [{ variant: ample, quantity: 1 }],
    }),
  );
  await assert.rejects(reservations.read(consumer.bearer, scope, winner.state.id));
  await assert.rejects(reservations.read(owner.bearer, scope, winner.state.id));
  await assert.rejects(reservations.release(consumer.bearer, scope, winner.state.id, '1'));
  assert.equal(
    (await reservations.release(winner.buyer.bearer, scope, winner.state.id, '1')).status,
    'RELEASED',
  );
  assert.equal((await reservations.reserve(winner.buyer.bearer, winner.cmd)).status, 'RELEASED');

  // Direct legacy actor logins share the quota across DB sessions, not just broker-level user locks.
  const actorPool = await service('piyre_actor');
  const actorName = roles[roles.length - 1]!;
  await admin.query(
    'INSERT INTO piyre_authz.principals(login_oid,login_name,user_id) SELECT oid,rolname,$2 FROM pg_roles WHERE rolname=$1',
    [actorName, consumer.id],
  );
  const quota = await Promise.allSettled(
    Array.from({ length: 12 }, () =>
      actorPool.query<{ id: string }>(
        'SELECT piyre_commands.reserve($1,$2,$3,$4,$5::uuid[],$6::integer[]) AS id',
        [t, b, main, randomUUID(), [ample], [1]],
      ),
    ),
  );
  const held = quota.flatMap((r) => (r.status === 'fulfilled' ? [r.value.rows[0]!.id] : []));
  assert.equal(held.length, 2);
  for (const result of quota)
    if (result.status === 'rejected') assert.equal(result.reason.code, 'P0001');
  await conflict(reservations.reserve(consumer.bearer, input()));
  // Expired-but-ACTIVE still occupies both stock and quota until transition.
  await admin.query(
    "UPDATE piyre.inventory_reservations SET expires_at=now()-interval '1 second' WHERE tenant_id=$1 AND id=$2",
    [t, held[0]],
  );
  await conflict(reservations.reserve(consumer.bearer, input()));
  await reservations.release(consumer.bearer, scope, held[0]!, '1');
  const clamped = await reservations.reserve(consumer.bearer, input(near));
  const end = await admin.query(
    'SELECT start_at FROM piyre.pickup_slots WHERE tenant_id=$1 AND branch_id=$2 AND id=$3',
    [t, b, near],
  );
  assert.equal(clamped.expires_at.getTime(), end.rows[0]!.start_at.getTime());
  // Policy update is CAS and nonretroactive, even if lowered beneath outstanding holds.
  const versions = await Promise.allSettled(
    [1, 1].map(() =>
      reservations.configure(owner.bearer, {
        ...policy,
        key: randomUUID(),
        version: '1',
        ttlMinutes: 3,
        activeLimit: 1,
      }),
    ),
  );
  assert.equal(versions.filter((r) => r.status === 'fulfilled').length, 1);
  assert.deepEqual(await reservations.policy(owner.bearer, scope), {
    version: '2',
    ttlMinutes: 3,
    activeLimit: 1,
  });
  assert.equal((await reservations.read(consumer.bearer, scope, clamped.id)).policy_version, '1');
  await conflict(reservations.reserve(consumer.bearer, input()));
  await reservations.release(consumer.bearer, scope, held[1]!, '1');
  await conflict(reservations.reserve(consumer.bearer, input()));
  await reservations.release(consumer.bearer, scope, clamped.id, '1');
  // Explicit disconnect before COMMIT: PostgreSQL rolls back stock, slot, lines, audit and outbox.
  const interrupted = input();
  const preDisconnect = await snapshot();
  const proof = await provider.inspectSession(consumer.bearer);
  const c = await broker.connect();
  let abandoned: string;
  try {
    await c.query('BEGIN');
    await c.query('SELECT piyre_authz.bind_request($1,$2,$3)', [
      proof.subject,
      proof.sessionRef,
      createHash('sha256').update(consumer.bearer).digest('hex'),
    ]);
    abandoned = (
      await c.query<{ id: string }>(
        'SELECT piyre_commands.reserve($1,$2,$3,$4,$5::uuid[],$6::integer[]) AS id',
        [t, b, main, interrupted.key, [ample], [1]],
      )
    ).rows[0]!.id;
  } finally {
    c.release(true);
  }
  const resumed = await reservations.reserve(consumer.bearer, interrupted);
  assert.notEqual(resumed.id, abandoned);
  assert.equal(resumed.policy_version, '2');
  assert.equal(resumed.policy_ttl_minutes, 3);
  assert.equal(resumed.policy_active_limit, 1);
  assert.equal(resumed.expires_at.getTime() - resumed.reserved_at!.getTime(), 180000);
  const postDisconnect = await snapshot();
  for (const key of ['reservations', 'lines', 'slot_reservations', 'movements', 'events', 'audits'])
    assert.equal(postDisconnect[key], preDisconnect[key] + 1);
  const lost = await reservations.reserve(consumer.bearer, interrupted);
  assert.equal(lost.id, resumed.id);
  assert.deepEqual(await snapshot(), postDisconnect);
  await reservations.release(consumer.bearer, scope, resumed.id, '1');

  // Opposite item ordering on independent identities must not deadlock.
  const pair = buyers.slice(0, 2);
  const pairResults = await Promise.all(
    pair.map((buyer, i) =>
      reservations
        .reserve(
          buyer.bearer,
          input(
            main,
            i
              ? [
                  { variant: ample, quantity: 1 },
                  { variant: scarce, quantity: 1 },
                ]
              : [
                  { variant: scarce, quantity: 1 },
                  { variant: ample, quantity: 1 },
                ],
          ),
        )
        .then((r) => ({ buyer, r }))
        .catch((e) => {
          if (!(e instanceof ReservationError && e.code === 'CONFLICT')) throw e;
          return null;
        }),
    ),
  );
  assert.equal(pairResults.filter(Boolean).length, 1);
  for (const result of pairResults)
    if (result) await reservations.release(result.buyer.bearer, scope, result.r.id, '1');
  const higher = await actorPool.connect();
  try {
    await higher.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await assert.rejects(
      higher.query('SELECT piyre_commands.reserve($1,$2,$3,$4,$5::uuid[],$6::integer[])', [
        t,
        b,
        main,
        randomUUID(),
        [ample],
        [1],
      ]),
      (e: unknown) => typeof e === 'object' && e !== null && 'code' in e && e.code === '25000',
    );
  } finally {
    await higher.query('ROLLBACK');
    higher.release();
  }
  await assert.rejects(broker.query('SELECT * FROM piyre.reservation_policies'));
  await assert.rejects(reader.query('SELECT * FROM piyre.reservation_policies'));
  await assert.rejects(
    actorPool.query('UPDATE piyre.inventory_reservations SET policy_ttl_minutes=30'),
  );
  await assert.rejects(
    admin.query('UPDATE piyre.reservation_policies SET ttl_minutes=30 WHERE tenant_id=$1', [t]),
  );
  await assert.rejects(
    admin.query(
      'UPDATE piyre.inventory_reservations SET policy_ttl_minutes=30 WHERE tenant_id=$1',
      [t],
    ),
  );
  const integrity = (
    await admin.query(
      `SELECT
   (SELECT count(*)::int FROM piyre.stock_balances WHERE tenant_id=$1 AND (reserved<>0 OR on_hand<reserved)) AS stock,
   (SELECT count(*)::int FROM piyre.pickup_slots WHERE tenant_id=$1 AND (reserved<>0 OR booked+reserved>capacity)) AS slots,
   (SELECT count(*)::int FROM piyre.inventory_reservations WHERE tenant_id=$1 AND status='ACTIVE') AS active,
   (SELECT count(*)::int FROM piyre.journal_entries WHERE tenant_id=$1) AS financial,
   (SELECT count(*)::int FROM piyre.reservation_policies WHERE tenant_id=$1) AS policies,
   (SELECT count(*)::int FROM piyre.audit_events WHERE tenant_id=$1 AND action='reservation.policy_configured') AS policy_audits`,
      [t],
    )
  ).rows[0]!;
  assert.deepEqual(integrity, {
    stock: 0,
    slots: 0,
    active: 0,
    financial: 0,
    policies: 2,
    policy_audits: 2,
  });
  await mkdir('artifacts/f05', { recursive: true });
  await writeFile(
    'artifacts/f05/atomic-reservations.json',
    JSON.stringify(
      {
        sha: process.env.GITHUB_SHA ?? 'local',
        mode: 'sandbox',
        AT001: { attempts: 50, distinctBuyers: 10, winners: 1 },
        quota: { attempts: 12, winners: 2 },
        checks: [
          'atomic multi-line and slot rollback',
          'canonical replay',
          'TTL clamp',
          'policy CAS/history',
          'scope',
          'disconnect before commit',
          'lost response replay',
          'opposite line order',
          'no financial mutation',
        ],
        financialWrites: 0,
      },
      null,
      2,
    ) + '\n',
  );
  console.log(
    'PASS F05.03 AT-001: 50 requests/10 identities, one winner; quota 2/12; TTL, policy CAS, rollback, disconnect/replay, ordered locks, scope and zero financial writes',
  );
} finally {
  await Promise.all(pools.map((p) => p.end()));
  for (const role of roles) {
    await admin.query('DELETE FROM piyre_authz.principals WHERE login_name=$1', [role]);
    await admin.query(`DROP ROLE "${role}"`);
  }
  await admin.end();
}
