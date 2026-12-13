import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import pg from 'pg';
import { mkdir, writeFile } from 'node:fs/promises';
import { tokenDigest } from '../../auth/src/session';
import { SupabaseIdentityProvider } from '../../auth/src/index';
import { persistIdentity } from './identity';
import { SessionRegistry } from './sessions';
import { BranchManagement, type BranchCommand } from './branch-management';
import { CatalogManagement, type CatalogMutation } from './catalog-management';
import { ReservationManagement } from './reservation-management';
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
  const insert = async (sql: string, params: unknown[] = []) =>
    String((await admin.query(sql + ' RETURNING id', params)).rows[0]!.id);
  await admin.query(
    'INSERT INTO piyre.stock_balances(tenant_id,branch_id,variant_id,on_hand) VALUES($1,$2,$3,100)',
    [t, b, variant],
  );
  const slot = await insert(
    "INSERT INTO piyre.pickup_slots(tenant_id,branch_id,start_at,end_at,capacity) VALUES($1,$2,now()+interval '1 hour',now()+interval '75 minutes',20)",
    [t, b],
  );
  await admin.query(
    `INSERT INTO piyre.payout_policies(tenant_id,version,currency,scope,minimum_minor,maximum_minor,daily_limit_minor,fee_rule,hold_rule,max_holding_duration,schedule,cutoff,effective_at,approval_ref)
    VALUES($1,1,'MXN','SANDBOX',1,100000,200000,'{}','{}','1 day','{}','12:00',now(),'fixture')`,
    [t],
  );
  const p = await insert(
    `INSERT INTO piyre.merchant_payment_profiles(tenant_id,currency,legal_entity_ref,provider,environment,provider_account_ref,verification_status,policy_version)
    VALUES($1,'MXN','fixture','fake','sandbox',$1::uuid::text,'VERIFIED',1)`,
    [t],
  );
  for (const bucket of [
    'AVAILABLE',
    'HELD',
    'PAYOUT_RESERVED',
    'PSP_CONTROL',
    'PENDING',
    'DEBT',
    'PAYOUT_IN_TRANSIT_CONTROL',
  ]) {
    const a = await insert(
      "INSERT INTO piyre.ledger_accounts(tenant_id,code,currency) VALUES($1,$2,'MXN')",
      [t, bucket],
    );
    await admin.query(
      "INSERT INTO piyre.balance_accounts(tenant_id,profile_id,currency,bucket,ledger_account_id) VALUES($1,$2,'MXN',$3,$4)",
      [t, p, bucket, a],
    );
  }
  const post = async (bucket: string, cents: number) =>
    (
      await admin.query(
        "SELECT piyre_commands.financial_post($1,$2,$3,'PSP_CONTROL',$3,$4) AS id",
        [t, p, bucket, cents],
      )
    ).rows[0]!.id;
  await post('AVAILABLE', 300);
  await post('HELD', 200);
  const cursor = await post('PAYOUT_RESERVED', 100);
  await admin.query(
    "INSERT INTO piyre.balance_projection(tenant_id,profile_id,currency,available_minor,held_minor,payout_reserved_minor,ledger_cursor) VALUES($1,$2,'MXN',300,200,100,$3)",
    [t, p, cursor],
  );
  const finance = async () =>
    (
      await admin.query(
        `SELECT
      (SELECT to_jsonb(x) FROM piyre.balance_projection x WHERE tenant_id=$1 AND profile_id=$2) AS balance,
      (SELECT jsonb_agg(to_jsonb(x) ORDER BY id) FROM piyre.fund_lots x WHERE tenant_id=$1) AS lots,
      (SELECT jsonb_agg(to_jsonb(x) ORDER BY id) FROM piyre.journal_entries x WHERE tenant_id=$1) AS journal,
      (SELECT jsonb_agg(to_jsonb(x) ORDER BY entry_id,line_no) FROM piyre.journal_lines x WHERE tenant_id=$1) AS lines,
      (SELECT jsonb_agg(to_jsonb(x) ORDER BY payment_id) FROM piyre.order_capture_funding x WHERE tenant_id=$1) AS captures`,
        [t, p],
      )
    ).rows[0]!;
  const physical = async () =>
    (
      await admin.query(
        `SELECT
      (SELECT jsonb_agg(to_jsonb(x) ORDER BY variant_id) FROM piyre.stock_balances x WHERE tenant_id=$1) AS stock,
      (SELECT jsonb_agg(to_jsonb(x) ORDER BY id) FROM piyre.pickup_slots x WHERE tenant_id=$1) AS slots,
      (SELECT count(*)::int FROM piyre.stock_movements WHERE tenant_id=$1) AS movements`,
        [t],
      )
    ).rows[0]!;
  const link = (o: string, r: string) =>
    admin.query('SELECT piyre_commands.link_sandbox_order($1,$2,$3,$4)', [t, b, o, r]);
  const fixture = async (historical = false) => {
    // Historical no-show window is deterministic fixture setup, not an operational time override.
    const sid = historical
      ? await insert(
          "INSERT INTO piyre.pickup_slots(tenant_id,branch_id,start_at,end_at,capacity) VALUES($1,$2,now()+interval '2 hours',now()+interval '135 minutes',20)",
          [t, b],
        )
      : slot;
    const r = (
      await reservations.reserve(consumer.bearer, {
        ...scope,
        key: randomUUID(),
        slot: sid,
        lines: [{ variant, quantity: 1 }],
      })
    ).id;
    if (historical)
      await admin.query(
        "UPDATE piyre.pickup_slots SET start_at=now()-interval '2 hours',end_at=now()-interval '1 hour' WHERE (tenant_id,branch_id,id)=($1,$2,$3)",
        [t, b, sid],
      );
    const cart = await insert(
      "INSERT INTO piyre.carts(tenant_id,branch_id,customer_id,currency) VALUES($1,$2,$3,'MXN')",
      [t, b, consumer.id],
    );
    const quote = await insert(
      "INSERT INTO piyre.quotes(tenant_id,branch_id,cart_id,version,expires_at,total_minor,currency) VALUES($1,$2,$3,1,now()+interval '1 hour',1000,'MXN')",
      [t, b, cart],
    );
    const o = await insert(
      "INSERT INTO piyre.orders(tenant_id,branch_id,quote_id,customer_id,public_code,total_minor,currency) VALUES($1,$2,$3,$4,$5,1000,'MXN')",
      [t, b, quote, consumer.id, randomUUID()],
    );
    await link(o, r);
    await link(o, r);
    return { o, r };
  };
  const payment = (o: string, status = 'CAPTURED') =>
    insert(
      "INSERT INTO piyre.payment_attempts(tenant_id,branch_id,order_id,provider_account_ref,provider_ref,amount_minor,currency,status) VALUES($1,$2,$3,$1::uuid::text,$4,1000,'MXN',$5)",
      [t, b, o, randomUUID(), status],
    );
  const capture = async (o: string, pa: string, net = 900) =>
    String(
      (
        await admin.query(
          'SELECT piyre_commands.register_sandbox_capture($1,$2,$3,$4,$5,$6) AS result',
          [t, b, o, p, pa, net],
        )
      ).rows[0]!.result,
    );
  const state = async (o: string) =>
    (
      await admin.query(
        'SELECT state,version FROM piyre.orders WHERE (tenant_id,branch_id,id)=($1,$2,$3)',
        [t, b, o],
      )
    ).rows[0]!;
  const a = await fixture();
  const pa = await payment(a.o);
  const pending = await payment(a.o, 'PENDING');
  await assert.rejects(capture(a.o, pending));
  const start = await physical();
  assert.ok(
    (await Promise.all(Array.from({ length: 8 }, () => capture(a.o, pa)))).every(
      (x) => x === 'TIMELY',
    ),
  );
  assert.deepEqual(await state(a.o), { state: 'CONFIRMED', version: '2' });
  assert.equal((await physical()).movements, start.movements + 1);
  await assert.rejects(capture(a.o, pa, 901));
  const consumed = await physical();
  const dup = await payment(a.o);
  assert.equal(await capture(a.o, dup), 'DUPLICATE_REVIEW');
  assert.deepEqual(await physical(), consumed);
  const late = await fixture();
  const prior = await finance();
  await admin.query(
    "UPDATE piyre.inventory_reservations SET expires_at=now()-interval '1 second' WHERE (tenant_id,branch_id,id)=($1,$2,$3)",
    [t, b, late.r],
  );
  await admin.query('SELECT piyre_commands.expire_reservation($1,$2,$3,1)', [t, b, late.r]);
  assert.deepEqual(await finance(), prior);
  const afterExpiry = await physical();
  const latePayment = await payment(late.o);
  assert.equal(await capture(late.o, latePayment), 'LATE_REVIEW');
  assert.deepEqual(await state(late.o), { state: 'EXCEPTION', version: '2' });
  assert.deepEqual(await physical(), afterExpiry);
  const noShow = await fixture(true);
  assert.equal(await capture(noShow.o, await payment(noShow.o)), 'TIMELY');
  const beforeEvidence = await finance();
  const beforePhysical = await physical();
  const token = async (o: string, expired = false) => {
    const digest = createHash('sha256').update(randomUUID()).digest('hex');
    await admin.query(
      "INSERT INTO piyre.pickup_tokens(tenant_id,branch_id,order_id,token_hash,expires_at) VALUES($1,$2,$3,$4,now()+$5*interval '1 minute')",
      [t, b, o, digest, expired ? -1 : 10],
    );
    return digest;
  };
  // F08 owns the real preparation/READY workflow; fixture sets that state directly.
  await admin.query(
    "UPDATE piyre.orders SET state='READY',version=version+1 WHERE tenant_id=$1 AND id=ANY($2::uuid[])",
    [t, [a.o, noShow.o]],
  );
  const bind = async (user: typeof owner, sql: string, args: unknown[]) => {
    const proof = await provider.inspectSession(user.bearer);
    const c = await broker.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT piyre_authz.bind_request($1,$2,$3)', [
        proof.subject,
        proof.sessionRef,
        tokenDigest(user.bearer),
      ]);
      const result = (await c.query(sql, args)).rows[0]!.ok;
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
  const collect = (u: typeof owner, o: string, d: string, branch = b) =>
    bind(u, 'SELECT piyre_authz.record_sandbox_collection($1,$2,$3,3,$4) AS ok', [t, branch, o, d]);
  const miss = (u: typeof owner, o: string) =>
    bind(u, 'SELECT piyre_authz.record_sandbox_no_show($1,$2,$3,3,$4) AS ok', [
      t,
      b,
      o,
      randomUUID(),
    ]);
  const digest = await token(a.o);
  const expired = await token(a.o, true);
  const wrong = await token(noShow.o);
  for (const u of [outsider, reviewer, consumer, low])
    await assert.rejects(collect(u, a.o, digest));
  await assert.rejects(collect(staff, a.o, digest, second));
  assert.equal(await collect(staff, a.o, expired), false);
  assert.equal(await collect(staff, a.o, wrong), false);
  assert.equal(await miss(manager, a.o), false);
  const scans = await Promise.all([collect(staff, a.o, digest), collect(manager, a.o, digest)]);
  assert.equal(scans.filter(Boolean).length, 1);
  assert.equal(await collect(owner, a.o, digest), false);
  assert.deepEqual(await state(a.o), { state: 'COLLECTED', version: '4' });
  await assert.rejects(miss(staff, noShow.o));
  assert.equal(await miss(manager, noShow.o), true);
  assert.equal(await miss(owner, noShow.o), false);
  assert.deepEqual(await state(noShow.o), { state: 'NO_SHOW', version: '4' });
  assert.equal(await collect(owner, noShow.o, wrong), false);
  assert.deepEqual(await finance(), beforeEvidence);
  assert.deepEqual(await physical(), beforePhysical);
  await assert.rejects(
    admin.query('UPDATE piyre.fund_lots SET available_at=now() WHERE tenant_id=$1', [t]),
    { code: '55000' },
  );
  await assert.rejects(
    admin.query('UPDATE piyre.fund_lots SET remainder_minor=0 WHERE tenant_id=$1', [t]),
    { code: '55000' },
  );
  await assert.rejects(
    admin.query('UPDATE piyre.payment_attempts SET applicable=false WHERE tenant_id=$1 AND id=$2', [
      t,
      pa,
    ]),
    { code: '55000' },
  );
  await assert.rejects(
    broker.query('SELECT piyre_commands.register_sandbox_capture($1,$2,$3,$4,$5,900)', [
      t,
      b,
      a.o,
      p,
      pa,
    ]),
    { code: '42501' },
  );
  const totals = (
    await admin.query(
      `SELECT p.pending_minor,p.available_minor,p.held_minor,p.payout_reserved_minor,
    (p.pending_minor,p.available_minor,p.held_minor,p.payout_reserved_minor,p.debt_minor)=(r.pending_minor,r.available_minor,r.held_minor,r.payout_reserved_minor,r.debt_minor) AS matched,
    (SELECT count(*)::int FROM piyre.order_capture_funding WHERE tenant_id=$1) AS captures,
    (SELECT count(*)::int FROM piyre.fund_lots WHERE tenant_id=$1 AND available_at IS NOT NULL) AS eligible,
    (SELECT count(*)::int FROM piyre.handover_receipts WHERE tenant_id=$1) AS receipts,
    (SELECT coalesce(sum(debit_minor-credit_minor),0)::text FROM piyre.journal_lines WHERE tenant_id=$1) AS imbalance
    FROM piyre.balance_projection p JOIN piyre.balance_rebuild r USING(tenant_id,profile_id,currency) WHERE p.tenant_id=$1 AND p.profile_id=$2`,
      [t, p],
    )
  ).rows[0]!;
  assert.deepEqual(totals, {
    pending_minor: '3600',
    available_minor: '300',
    held_minor: '200',
    payout_reserved_minor: '100',
    matched: true,
    captures: 4,
    eligible: 0,
    receipts: 1,
    imbalance: '0',
  });
  await mkdir('artifacts', { recursive: true });
  await writeFile(
    'artifacts/f05-05-financial-isolation.json',
    JSON.stringify(
      {
        sandbox: true,
        totals,
        captureReplays: 8,
        concurrentScans: 2,
        lateAndDuplicate: 'PENDING_REVIEW',
        financialMutationOnExpiryCollectionNoShow: false,
      },
      null,
      2,
    ) + '\n',
  );
  console.log(
    'PASS F05.05: immutable linkage, capture replay, duplicate/late review, token evidence, no-show, RLS, frozen pending lots and ledger rebuild',
  );
} finally {
  await Promise.all(pools.map((p) => p.end()));
  for (const role of roles) {
    await admin.query('DELETE FROM piyre_authz.principals WHERE login_name=$1', [role]);
    await admin.query(`DROP ROLE "${role}"`);
  }
  await admin.end();
}
