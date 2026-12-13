import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import pg from 'pg';
import { SupabaseIdentityProvider } from '../../auth/src/index';
import { persistIdentity } from './identity';
import { SessionRegistry } from './sessions';
import { FinancialOnboarding, FakePspOnboarding } from './financial-onboarding';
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
  const fake = await service('piyre_fake_psp_service');
  const registry = new SessionRegistry(sessions, provider);
  const merchant = new MerchantOnboarding(broker, provider);
  const gateway = new FinancialOnboarding(broker, provider);
  const psp = new FakePspOnboarding(fake);
  const owner = await login(identities, registry);
  const reviewer = await login(identities, registry);
  const outsider = await login(identities, registry);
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
        name: 'Financial onboarding fixture',
      })
    )[0]!.tenant_id,
  );
  const account = {
    kind: 'BEGIN' as const,
    tenant: t,
    key: randomUUID(),
    version: '0',
    operation: 'ACCOUNT' as const,
  };
  await assert.rejects(gateway.execute(owner.bearer, account));
  await merchant.execute(reviewer.bearer, {
    kind: 'REVIEW',
    tenant: t,
    version: '1',
    decision: 'APPROVED',
    evidence: 'FIXTURE_REVIEW',
  });
  await assert.rejects(gateway.execute(low.bearer, account));
  await assert.rejects(gateway.execute(outsider.bearer, account));
  await assert.rejects(gateway.execute(owner.bearer, { ...account, operation: 'DESTINATION' }));
  const results = await Promise.all(
    Array.from({ length: 8 }, () => gateway.execute(owner.bearer, account)),
  );
  const p = String(results[0]![0]!.profile_id);
  assert.ok(results.every((x) => x[0]?.profile_id === p));
  await assert.rejects(gateway.execute(owner.bearer, { ...account, key: randomUUID() }));
  await assert.rejects(
    gateway.execute(owner.bearer, { ...account, version: '1', key: randomUUID() }),
  );
  await assert.rejects(
    new FakePspOnboarding(broker).complete(t, account.key, randomUUID(), 'VERIFIED'),
  );
  await assert.rejects(fake.query('SELECT * FROM piyre.financial_onboarding_cases'));
  await assert.rejects(broker.query('SELECT * FROM piyre.financial_onboarding_cases'));
  const event = randomUUID();
  assert.equal(await psp.complete(t, account.key, event, 'VERIFIED'), 'VERIFIED');
  assert.equal(await psp.complete(t, account.key, event, 'VERIFIED'), 'VERIFIED');
  await assert.rejects(psp.complete(t, account.key, event, 'REJECTED'));
  await assert.rejects(gateway.execute(outsider.bearer, { kind: 'STATUS', tenant: t }));
  const status = async () =>
    (await gateway.execute(owner.bearer, { kind: 'STATUS', tenant: t }))[0]!.status as Record<
      string,
      unknown
    >;
  const initial = await status();
  assert.equal(initial.verification, 'VERIFIED');
  assert.equal(initial.collectionLive, false);
  assert.equal(initial.payoutLive, false);
  assert.equal(initial.available, '0');
  assert.equal(initial.pending, '0');
  assert.ok(!JSON.stringify(initial).includes('fake-account-'));
  const destination = async (
    expected: string,
    outcome: 'VERIFIED' | 'WRONG_OWNER' | 'WRONG_CURRENCY',
  ) => {
    const key = randomUUID();
    const start = await gateway.execute(owner.bearer, {
      kind: 'BEGIN',
      tenant: t,
      key,
      version: expected,
      operation: 'DESTINATION',
    });
    const version = String(start[0]!.version);
    const cmd = { kind: 'AUTHORIZE' as const, tenant: t, profile: p, key, version };
    await assert.rejects(gateway.execute(owner.bearer, cmd));
    await assert.rejects(psp.complete(t, key, randomUUID(), outcome));
    const fresh = await login(identities, registry, 'aal2', owner.uid);
    const proof = await provider.inspectSession(fresh.bearer);
    await sessions.query(
      "SELECT piyre_authz.record_financial_stepup($1,$2,$3,$4,$5,$6,'DESTINATION')",
      [
        proof.sessionRef,
        createHash('sha256').update(fresh.bearer).digest('hex'),
        t,
        p,
        key,
        version,
      ],
    );
    await assert.rejects(gateway.execute(fresh.bearer, { ...cmd, key: randomUUID() }));
    const authorized = await gateway.execute(fresh.bearer, cmd);
    const dv = String(authorized[0]!.destination_version);
    assert.equal((await gateway.execute(fresh.bearer, cmd))[0]!.destination_version, dv);
    await assert.rejects(psp.complete(t, key, event, outcome));
    await psp.complete(t, key, randomUUID(), outcome);
    return dv;
  };
  assert.equal(await destination('1', 'WRONG_OWNER'), '1');
  assert.equal(await destination('2', 'WRONG_CURRENCY'), '2');
  const dv = await destination('3', 'VERIFIED');
  const eligible = async () =>
    (await admin.query('SELECT piyre_authz.finance_destination($1,$2,$2,$3,1) AS ok', [t, p, dv]))
      .rows[0]!.ok;
  assert.equal(await eligible(), false);
  // Synthetic time passage only, never change real destination verification timestamps.
  await admin.query(
    "UPDATE piyre.payout_destinations SET verified_at=now()-interval '25 hours',activation_at=now()-interval '1 hour' WHERE tenant_id=$1 AND profile_id=$2 AND version=$3",
    [t, p, dv],
  );
  assert.equal(await eligible(), true);
  const request = randomUUID();
  const hash = createHash('sha256').update(request).digest('hex');
  await admin.query(
    "INSERT INTO piyre.payout_requests(tenant_id,profile_id,currency,id,destination_id,destination_version,policy_version,amount_minor,fee_minor,debit_minor,net_minor,mode,status,idempotency_key,request_hash,requested_by,authorized_at,due_at) VALUES($1,$2,'MXN',$3,$2,$4,1,100,0,100,100,'MANUAL','REQUESTED',$3::uuid::text,$5,$6,now(),now()+interval '1 day')",
    [t, p, request, dv, hash, owner.id],
  );
  await admin.query(
    "INSERT INTO piyre.payout_mandates(tenant_id,profile_id,currency,version,destination_id,destination_version,policy_version,actor_id,authorized_at,authorization_ref,amount_cap_minor,schedule,valid_until,status) VALUES($1,$2,'MXN',1,$2,$3,1,$4,now(),'synthetic',100,'{}',now()+interval '1 day','ACTIVE')",
    [t, p, dv, owner.id],
  );
  await destination('4', 'VERIFIED');
  assert.equal(
    (await admin.query('SELECT status FROM piyre.payout_mandates WHERE tenant_id=$1', [t])).rows[0]!
      .status,
    'REVOKED',
  );
  await assert.rejects(
    admin.query('SELECT piyre_commands.reserve_payout($1,$2,$3,1,$4)', [t, p, request, hash]),
  );
  assert.equal(await eligible(), false);
  const recheck = { ...account, version: '5', key: randomUUID() };
  await gateway.execute(owner.bearer, recheck);
  await psp.complete(t, recheck.key, randomUUID(), 'RESTRICTED');
  assert.equal((await status()).verification, 'RESTRICTED');
  await assert.rejects(
    gateway.execute(owner.bearer, {
      ...account,
      version: '6',
      key: randomUUID(),
      operation: 'DESTINATION',
    }),
  );
  await merchant.execute(reviewer.bearer, {
    kind: 'REVIEW',
    tenant: t,
    version: '2',
    decision: 'SUSPENDED',
    evidence: 'FIXTURE_SUSPEND',
  });
  assert.equal((await status()).available, '0');
  assert.equal(
    (
      await admin.query(
        'SELECT destination_version,status FROM piyre.payout_requests WHERE tenant_id=$1 AND id=$2',
        [t, request],
      )
    ).rows[0]!.destination_version,
    dv,
  );
  assert.equal(
    (
      await admin.query('SELECT status FROM piyre.payout_requests WHERE tenant_id=$1 AND id=$2', [
        t,
        request,
      ])
    ).rows[0]!.status,
    'REQUESTED',
  );
  await assert.rejects(
    gateway.execute(owner.bearer, { ...account, version: '6', key: randomUUID() }),
  );
  for (const [table, count] of [
    ['balance_accounts', 7],
    ['merchant_payment_profiles', 1],
    ['journal_entries', 0],
    ['payout_attempts', 0],
    ['financial_decisions', 4],
  ] as const) {
    assert.equal(
      (await admin.query(`SELECT count(*)::int AS n FROM piyre.${table} WHERE tenant_id=$1`, [t]))
        .rows[0]!.n,
      count,
      table,
    );
  }
  console.log(
    'PASS F04.05: isolated onboarding, replay, simulated capability, step-up, ownership/currency, cooldown, suspension, zero funds and dispatch',
  );
} finally {
  await Promise.all(pools.map((p) => p.end()));
  for (const role of roles) await admin.query(`DROP ROLE "${role}"`);
  await admin.end();
}
