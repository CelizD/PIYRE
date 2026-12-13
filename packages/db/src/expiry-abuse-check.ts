import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { assertExpiryRole, expiryTick } from './expiry-worker';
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
async function service(group: string, label = '') {
  const role = group + '_' + suffix + label;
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
        name: 'Expiry abuse fixture',
      })
    )[0]!.tenant_id,
  );
  const other = String(
    (
      await merchant.execute(outsider.bearer, {
        kind: 'REGISTER',
        key: randomUUID(),
        name: 'Other expiry fixture',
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
  const worker = await service('piyre_reservation_worker', '_a');
  const secondWorker = await service('piyre_reservation_worker', '_b');
  const eventWorker = await service('piyre_event_worker');
  await assertExpiryRole(worker);
  await assert.rejects(assertExpiryRole(broker));
  await assert.rejects(assertExpiryRole(eventWorker));
  const policy = { ...scope, key: randomUUID(), version: '0', ttlMinutes: 10, activeLimit: 5 };
  await reservations.configure(owner.bearer, policy);
  for (const user of [manager, staff, outsider, reviewer, consumer, low])
    await assert.rejects(reservations.configure(user.bearer, policy));
  await admin.query(
    'INSERT INTO piyre.stock_balances(tenant_id,branch_id,variant_id,on_hand) VALUES($1,$2,$3,100),($1,$2,$4,100)',
    [t, b, variant, assignedVariant],
  );
  const s = String(
    (
      await admin.query(
        "INSERT INTO piyre.pickup_slots(tenant_id,branch_id,start_at,end_at,capacity) VALUES($1,$2,now()+interval '1 hour',now()+interval '90 minutes',100) RETURNING id",
        [t, b],
      )
    ).rows[0]!.id,
  );
  const input = (quantity = 1): ReservationInput => ({
    ...scope,
    slot: s,
    key: randomUUID(),
    lines: [{ variant, quantity }],
  });
  const conflict = (task: Promise<unknown>) =>
    assert.rejects(task, (e: unknown) => e instanceof ReservationError && e.code === 'CONFLICT');
  const rateLimited = (task: Promise<unknown>) =>
    assert.rejects(
      task,
      (e: unknown) => e instanceof ReservationError && e.code === 'RATE_LIMITED',
    );
  const makeDue = async (r: string) =>
    admin.query(
      "UPDATE piyre.inventory_reservations SET expires_at=now()-interval '2 hours' WHERE tenant_id=$1 AND branch_id=$2 AND id=$3",
      [t, b, r],
    );
  const reserve = (quantity = 1) => reservations.reserve(consumer.bearer, input(quantity));
  const held = await reserve(15);
  await conflict(reserve(6));
  const five = await reserve(5);
  await conflict(reserve(1));
  const job = async (r: string) =>
    (
      await admin.query(
        'SELECT state,attempts,lease_token,last_error,available_at,lease_until FROM piyre.reservation_expiry_jobs WHERE tenant_id=$1 AND branch_id=$2 AND reservation_id=$3',
        [t, b, r],
      )
    ).rows[0]!;
  assert.equal((await job(held.id)).state, 'PENDING');
  type Lease = {
    tenant_id: string;
    branch_id: string;
    reservation_id: string;
    lease_token: string;
    attempts: number;
  };
  const claim = async (pool: pg.Pool) =>
    (await pool.query<Lease>('SELECT * FROM piyre_commands.claim_expiry()')).rows[0];
  const args = (lease: Lease) => [
    lease.tenant_id,
    lease.branch_id,
    lease.reservation_id,
    lease.lease_token,
  ];
  const finish = async (pool: pg.Pool, lease: Lease) =>
    (
      await pool.query<{ ok: boolean }>(
        'SELECT piyre_commands.finish_expiry($1,$2,$3,$4) AS ok',
        args(lease),
      )
    ).rows[0]!.ok;
  const fail = async (pool: pg.Pool, lease: Lease) =>
    (
      await pool.query<{ ok: boolean }>(
        "SELECT piyre_commands.fail_expiry($1,$2,$3,$4,'TRANSIENT') AS ok",
        args(lease),
      )
    ).rows[0]!.ok;
  // Lease survives client disconnect after commit. Second worker cannot steal before expiration.
  await makeDue(held.id);
  const abandoned = await claim(worker);
  assert.ok(abandoned);
  assert.equal(abandoned.reservation_id, held.id);
  assert.equal(abandoned.attempts, 1);
  assert.equal(await finish(secondWorker, abandoned), false);
  assert.equal(await claim(secondWorker), undefined);
  await admin.query(
    "UPDATE piyre.reservation_expiry_jobs SET lease_until=now()-interval '1 second' WHERE tenant_id=$1 AND reservation_id=$2",
    [t, held.id],
  );
  const recovered = await claim(secondWorker);
  assert.ok(recovered);
  assert.equal(recovered.reservation_id, held.id);
  assert.equal(recovered.attempts, 2);
  assert.notEqual(recovered.lease_token, abandoned.lease_token);
  assert.equal(await finish(worker, abandoned), false);
  assert.equal(await fail(worker, abandoned), false);
  // Roll back a full terminal transaction, then retry same fenced token.
  const tx = await secondWorker.connect();
  try {
    await tx.query('BEGIN');
    assert.equal(
      (
        await tx.query<{ ok: boolean }>(
          'SELECT piyre_commands.finish_expiry($1,$2,$3,$4) AS ok',
          args(recovered),
        )
      ).rows[0]!.ok,
      true,
    );
    await tx.query('ROLLBACK');
  } finally {
    tx.release();
  }
  assert.equal((await job(held.id)).state, 'LEASED');
  assert.equal((await reservations.read(consumer.bearer, scope, held.id)).status, 'ACTIVE');
  const competing = await Promise.all([
    finish(secondWorker, recovered),
    finish(secondWorker, recovered),
  ]);
  assert.equal(competing.filter(Boolean).length, 1);
  assert.equal((await job(held.id)).state, 'DONE');
  assert.equal((await reservations.read(consumer.bearer, scope, held.id)).status, 'EXPIRED');
  // Same stock can be held again, and a release racing expiry is terminal exactly once.
  const newHold = await reserve(15);
  await makeDue(five.id);
  const lease = await claim(worker);
  assert.ok(lease);
  assert.equal(lease.reservation_id, five.id);
  await Promise.all([
    finish(worker, lease),
    reservations.release(consumer.bearer, scope, five.id, '1'),
  ]);
  assert.equal((await job(five.id)).state, 'DONE');
  assert.ok(
    ['EXPIRED', 'RELEASED'].includes(
      (await reservations.read(consumer.bearer, scope, five.id)).status,
    ),
  );
  await reservations.release(consumer.bearer, scope, newHold.id, '1');
  // Explicit failure and bounded retry: no released stock until successful terminal transition.
  const bad = await reserve();
  await makeDue(bad.id);
  let retry = await claim(worker);
  assert.ok(retry);
  assert.equal(retry.reservation_id, bad.id);
  for (let i = 1; i <= 5; i++) {
    assert.equal(retry.attempts, i);
    assert.equal(await fail(worker, retry), true);
    assert.equal(await fail(worker, retry), false);
    if (i < 5) {
      assert.equal((await job(bad.id)).state, 'PENDING');
      assert.ok((await job(bad.id)).available_at.getTime() > Date.now());
      assert.equal(await claim(secondWorker), undefined);
      await admin.query(
        "UPDATE piyre.reservation_expiry_jobs SET available_at=now()-interval '1 second' WHERE tenant_id=$1 AND reservation_id=$2",
        [t, bad.id],
      );
      const again = await claim(worker);
      assert.ok(again);
      retry = again;
    }
  }
  assert.equal((await job(bad.id)).state, 'DEAD');
  assert.equal((await reservations.read(consumer.bearer, scope, bad.id)).status, 'ACTIVE');
  const metrics = (await worker.query('SELECT piyre_commands.expiry_metrics() AS metrics')).rows[0]!
    .metrics;
  assert.ok(metrics.dead >= 1);
  assert.ok(metrics.oldestLagSeconds >= 0);
  await reservations.release(consumer.bearer, scope, bad.id, '1');
  assert.equal((await job(bad.id)).state, 'DONE');
  // Run actual production-shaped tick on a due synthetic reservation.
  const tickHold = await reserve();
  await makeDue(tickHold.id);
  assert.equal(await expiryTick(worker), 'DONE');
  assert.equal((await job(tickHold.id)).state, 'DONE');
  // Crash exhaustion, as distinct from reported failures.
  const crash = await reserve();
  await makeDue(crash.id);
  const crashLease = await claim(worker);
  assert.ok(crashLease);
  await admin.query(
    "UPDATE piyre.reservation_expiry_jobs SET attempts=5,lease_until=now()-interval '1 second' WHERE tenant_id=$1 AND reservation_id=$2",
    [t, crash.id],
  );
  assert.equal(await claim(secondWorker), undefined);
  assert.equal((await job(crash.id)).state, 'DEAD');
  assert.equal((await job(crash.id)).last_error, 'LEASE_EXHAUSTED');
  const evidenceKey = randomUUID();
  await assert.rejects(
    worker.query('SELECT piyre_commands.requeue_dead_expiry($1,$2,$3,$4)', [
      t,
      b,
      crash.id,
      evidenceKey,
    ]),
  );
  assert.equal(
    (
      await admin.query('SELECT piyre_commands.requeue_dead_expiry($1,$2,$3,$4) AS ok', [
        t,
        b,
        crash.id,
        evidenceKey,
      ])
    ).rows[0]!.ok,
    true,
  );
  assert.equal(
    (
      await admin.query('SELECT piyre_commands.requeue_dead_expiry($1,$2,$3,$4) AS ok', [
        t,
        b,
        crash.id,
        evidenceKey,
      ])
    ).rows[0]!.ok,
    false,
  );
  assert.equal(await expiryTick(secondWorker), 'DONE');
  assert.equal((await job(crash.id)).state, 'DONE');
  const churn = await login(identities, registry, 'aal1');
  for (let i = 0; i < 15; i++) {
    const r = await reservations.reserve(churn.bearer, input());
    await reservations.release(churn.bearer, scope, r.id, '1');
  }
  await conflict(reservations.reserve(churn.bearer, input()));

  // Test rate on failed stock requests, using a new identity and a fresh minute window.
  const attacker = await login(identities, registry, 'aal1');
  const seconds = Number(
    (await admin.query('SELECT extract(second FROM clock_timestamp()) AS n')).rows[0]!.n,
  );
  if (seconds > 53) await delay(Math.ceil((61 - seconds) * 1000));
  const calls = await Promise.allSettled(
    Array.from({ length: 31 }, () => reservations.reserve(attacker.bearer, input(21))),
  );
  assert.equal(
    calls.filter(
      (x) =>
        x.status === 'rejected' &&
        x.reason instanceof ReservationError &&
        x.reason.code === 'CONFLICT',
    ).length,
    30,
  );
  assert.equal(
    calls.filter(
      (x) =>
        x.status === 'rejected' &&
        x.reason instanceof ReservationError &&
        x.reason.code === 'RATE_LIMITED',
    ).length,
    1,
  );
  const rate = (
    await admin.query(
      "SELECT hits FROM piyre.reservation_admission_windows WHERE tenant_id=$1 AND branch_id=$2 AND kind='ACTOR' AND subject=$3 ORDER BY window_start DESC LIMIT 1",
      [t, b, attacker.id],
    )
  ).rows[0]!;
  assert.equal(rate.hits, 31);
  await rateLimited(reservations.reserve(attacker.bearer, input(21)));
  // Seed branch ceiling in the sandbox to exercise atomic shared bucket and isolation.
  const extra = await login(identities, registry, 'aal1');
  await admin.query(
    "INSERT INTO piyre.reservation_admission_windows VALUES($1,$2,'BRANCH','00000000-0000-0000-0000-000000000000',date_trunc('minute',clock_timestamp()),299) ON CONFLICT(tenant_id,branch_id,kind,subject,window_start) DO UPDATE SET hits=299",
    [t, b],
  );
  const branchRace = await Promise.allSettled([
    reservations.reserve(extra.bearer, input(21)),
    reservations.reserve(extra.bearer, input(21)),
  ]);
  assert.equal(
    branchRace.filter(
      (x) =>
        x.status === 'rejected' &&
        x.reason instanceof ReservationError &&
        x.reason.code === 'RATE_LIMITED',
    ).length,
    1,
  );
  const admit = async (bearer: string, branch: string) => {
    const proof = await provider.inspectSession(bearer);
    const c = await broker.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT piyre_authz.bind_request($1,$2,$3)', [
        proof.subject,
        proof.sessionRef,
        createHash('sha256').update(bearer).digest('hex'),
      ]);
      const result = await c.query<{ allowed: boolean }>(
        'SELECT piyre_authz.admit_reservation($1,$2) AS allowed',
        [t, branch],
      );
      await c.query('SELECT piyre_authz.clear_request()');
      await c.query('COMMIT');
      return result.rows[0]!.allowed;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  };
  assert.equal(await admit(extra.bearer, second), true);
  const abuseMetrics = (
    await worker.query('SELECT piyre_commands.reservation_admission_metrics() AS metrics')
  ).rows[0]!.metrics;
  assert.ok(abuseMetrics.limitedBranches >= 1);
  await admin.query(
    "INSERT INTO piyre.reservation_admission_windows VALUES($1,$2,'ACTOR',$3,now()-interval '25 hours',1)",
    [t, b, attacker.id],
  );
  assert.ok(
    Number(
      (await worker.query('SELECT piyre_commands.prune_reservation_admission() AS n')).rows[0]!.n,
    ) >= 1,
  );
  // Direct reads, lease and mutation rights remain isolated.
  await assert.rejects(broker.query('SELECT * FROM piyre_commands.claim_expiry()'));
  await assert.rejects(eventWorker.query('SELECT * FROM piyre_commands.claim_expiry()'));
  await assert.rejects(worker.query('SELECT * FROM piyre.reservation_expiry_jobs'));
  await assert.rejects(reader.query('SELECT * FROM piyre.reservation_admission_windows'));
  await assert.rejects(broker.query('UPDATE piyre.reservation_admission_windows SET hits=1'));
  const evidence = (
    await admin.query(
      `SELECT
    (SELECT count(*)::int FROM piyre.inventory_reservations WHERE tenant_id=$1 AND status='ACTIVE') AS active,
    (SELECT count(*)::int FROM piyre.stock_balances WHERE tenant_id=$1 AND reserved<>0) AS held,
    (SELECT count(*)::int FROM piyre.pickup_slots WHERE tenant_id=$1 AND reserved<>0) AS slots,
    (SELECT count(*)::int FROM piyre.reservation_expiry_jobs WHERE tenant_id=$1 AND state<>'DONE') AS outstanding,
    (SELECT count(*)::int FROM piyre.journal_entries WHERE tenant_id=$1) AS financial,
    (SELECT count(*)::int FROM piyre.stock_movements WHERE tenant_id=$1 AND source_ref=$2) AS terminal,
    (SELECT count(*)::int FROM piyre.audit_events WHERE tenant_id=$1 AND target_ref=$3 AND action='reservation.expired') AS audit,
    (SELECT count(*)::int FROM piyre.outbox WHERE tenant_id=$1 AND source_ref=$4) AS event`,
      [t, held.id + ':TERMINAL', held.id, held.id + ':2'],
    )
  ).rows[0]!;
  assert.deepEqual(evidence, {
    active: 0,
    held: 0,
    slots: 0,
    outstanding: 0,
    financial: 0,
    terminal: 1,
    audit: 1,
    event: 1,
  });
  await mkdir('artifacts/f05', { recursive: true });
  await writeFile(
    'artifacts/f05/expiry-abuse.json',
    JSON.stringify(
      {
        sha: process.env.GITHUB_SHA ?? 'local',
        mode: 'sandbox',
        AT003: { terminalMovements: 1, terminalAudits: 1, terminalEvents: 1 },
        attemptRate: { requests: 31, rateLimited: 1 },
        checks: [
          'lease reclaim/fencing',
          'rollback',
          'release race',
          'five retries and DLQ',
          'crash exhaustion',
          'actual worker tick',
          'SKU cap',
          'branch budget',
          'prune',
          'role isolation',
        ],
        financialWrites: 0,
      },
      null,
      2,
    ) + '\n',
  );
  console.log(
    'PASS F05.04 AT-003: fenced expiry, rollback/reclaim, single terminal release, bounded retry/DLQ, SKU and durable actor/branch rate limits, no money mutation',
  );
} finally {
  await Promise.all(pools.map((p) => p.end()));
  for (const role of roles) await admin.query(`DROP ROLE "${role}"`);
  await admin.end();
}
