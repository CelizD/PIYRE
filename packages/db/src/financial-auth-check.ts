import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import pg from 'pg';
import { sandboxDatabaseUrl } from './migrations';
import { SupabaseIdentityProvider } from '../../auth/src/index';
import { persistIdentity } from './identity';
import { SessionRegistry } from './sessions';
import { FinancialAuthorization, type FinancialIntent } from './financial-authorization';
const target = sandboxDatabaseUrl();
const pool = new pg.Pool({ connectionString: target, max: 8 });
const pools: pg.Pool[] = [];
const roles: string[] = [];
const insert = async (sql: string, values: unknown[] = []) =>
  (await pool.query<{ id: string }>(sql + ' RETURNING id', values)).rows[0]!.id;
async function service(group: string) {
  const name = group + '_' + randomBytes(5).toString('hex'),
    password = randomBytes(24).toString('hex');
  await pool.query(
    `CREATE ROLE "${name}" LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
  );
  roles.push(name);
  await pool.query(`GRANT ${group} TO "${name}"`);
  const url = new URL(target);
  url.username = name;
  url.password = password;
  const p = new pg.Pool({ connectionString: url.href, max: 4 });
  pools.push(p);
  return p;
}
const tokens = new Map<string, { id: string; sid: string }>();
function jwt(id: string, sid: string, aal = 'aal2') {
  const now = Math.floor(Date.now() / 1000);
  const token =
    'eyJhbGciOiJFUzI1NiJ9.' +
    Buffer.from(
      JSON.stringify({
        iss: 'https://fixture.supabase.co/auth/v1',
        sub: id,
        aud: 'authenticated',
        role: 'authenticated',
        session_id: sid,
        is_anonymous: false,
        aal,
        iat: now,
        exp: now + 300,
        jti: randomUUID(),
      }),
    ).toString('base64url') +
    '.fixture';
  tokens.set(token, { id, sid });
  return token;
}
const transport: typeof fetch = async (input, init) => {
  const header = new Headers(init?.headers).get('Authorization') ?? '';
  const value = tokens.get(header.slice(7));
  if (!value) return Response.json({}, { status: 401 });
  if (String(input).endsWith('/verify'))
    return Response.json({ access_token: jwt(value.id, value.sid), refresh_token: randomUUID() });
  return Response.json({
    id: value.id,
    aud: 'authenticated',
    is_anonymous: false,
    email: 'fixture@example.invalid',
    email_confirmed_at: '2026-01-01T00:00:00Z',
  });
};
const provider = new SupabaseIdentityProvider(
  'https://fixture.supabase.co',
  'sb_publishable_fixture',
  randomBytes(32),
  transport,
);
const identities = await service('piyre_identity_service');
const sessions = await service('piyre_session_service');
const broker = await service('piyre_request_broker');
const registry = new SessionRegistry(sessions, provider);
const gateway = new FinancialAuthorization(broker, provider);
async function login() {
  const bearer = jwt(randomUUID(), randomUUID());
  const identity = await provider.authenticate(bearer);
  const id = await persistIdentity(identities, identity);
  await registry.registerLogin({ identity, accessToken: bearer, refreshToken: randomUUID() });
  return { id, bearer };
}
try {
  const t = await insert(
    "INSERT INTO piyre.tenants(name,status) VALUES('financial auth fixture','ACTIVE')",
  );
  const requester = await login();
  const reviewer = await login();
  const outsider = await login();
  const u = requester.id;
  const approver = reviewer.id;
  await pool.query(
    "INSERT INTO piyre.memberships(tenant_id,user_id,role,status) VALUES($1,$2,'OWNER','ACTIVE')",
    [t, u],
  );
  await pool.query(
    "INSERT INTO piyre.memberships(tenant_id,user_id,role) VALUES($1,$2,'FINANCE_APPROVER'),($1,$3,'FINANCE_APPROVER')",
    [t, approver, u],
  );
  await pool.query(
    `INSERT INTO piyre.payout_policies(tenant_id,version,currency,scope,minimum_minor,maximum_minor,daily_limit_minor,fee_rule,hold_rule,max_holding_duration,schedule,cutoff,effective_at,approval_ref)
 VALUES($1,1,'MXN','SANDBOX',1,100000,200000,'{}','{}','1 day','{}','12:00',now(),'fixture')`,
    [t],
  );
  const p = await insert(
    `INSERT INTO piyre.merchant_payment_profiles(tenant_id,currency,legal_entity_ref,provider,environment,provider_account_ref,verification_status,policy_version,payouts_enabled)
 VALUES($1,'MXN','fixture','fake','sandbox',$2,'VERIFIED',1,true)`,
    [t, t],
  );
  const d = await insert(
    `INSERT INTO piyre.payout_destinations(tenant_id,profile_id,currency,version,provider_destination_ref,bank_label,last4,ownership_status,status,verified_at,activation_at)
 VALUES($1,$2,'MXN',1,'fixture','Fixture','1234','VERIFIED','ACTIVE',now()-interval '2 days',now()-interval '1 day')`,
    [t, p],
  );
  const branch = await insert("INSERT INTO piyre.branches(tenant_id,name) VALUES($1,'fixture')", [
    t,
  ]);
  const cart = await insert(
    "INSERT INTO piyre.carts(tenant_id,branch_id,customer_id,currency) VALUES($1,$2,$3,'MXN')",
    [t, branch, u],
  );
  const quote = await insert(
    "INSERT INTO piyre.quotes(tenant_id,branch_id,cart_id,version,expires_at,total_minor,currency) VALUES($1,$2,$3,1,now()+interval '1 hour',10000,'MXN')",
    [t, branch, cart],
  );
  const order = await insert(
    "INSERT INTO piyre.orders(tenant_id,branch_id,quote_id,customer_id,public_code,total_minor,currency) VALUES($1,$2,$3,$4,'fixture',10000,'MXN')",
    [t, branch, quote, u],
  );
  await pool.query(
    `INSERT INTO piyre.fund_lots(tenant_id,profile_id,currency,branch_id,order_id,capture_ref,net_minor,remainder_minor,captured_at,available_at,mandatory_payout_by,policy_version)
 VALUES($1,$2,'MXN',$3,$4,'fixture',10000,10000,now()-interval '1 hour',now(),now()+interval '1 day',1)`,
    [t, p, branch, order],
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
    await pool.query(
      "INSERT INTO piyre.balance_accounts(tenant_id,profile_id,currency,bucket,ledger_account_id) VALUES($1,$2,'MXN',$3,$4)",
      [t, p, bucket, a],
    );
  }
  const e = (
    await pool.query(
      "SELECT piyre_commands.financial_post($1,$2,'initial','PSP_CONTROL','AVAILABLE',10000) AS id",
      [t, p],
    )
  ).rows[0].id;
  await pool.query(
    "INSERT INTO piyre.balance_projection(tenant_id,profile_id,currency,available_minor,ledger_cursor) VALUES($1,$2,'MXN',10000,$3)",
    [t, p, e],
  );
  await pool.query(
    "INSERT INTO piyre.provider_balance_snapshots(tenant_id,profile_id,currency,source_type,pending_minor,available_minor,captured_at,provider_cursor,integrity_hash) VALUES($1,$2,'MXN','FAKE',0,10000,now(),'fixture',repeat('a',64))",
    [t, p],
  );

  const hash = 'a'.repeat(64);
  const request = async () =>
    insert(
      `INSERT INTO piyre.payout_requests(tenant_id,profile_id,currency,destination_id,destination_version,policy_version,amount_minor,fee_minor,debit_minor,net_minor,mode,status,idempotency_key,request_hash,requested_by,authorized_at,due_at)
 VALUES($1,$2,'MXN',$3,1,1,1000,0,1000,1000,'MANUAL','REQUESTED',$4,$5,$6,now(),now())`,
      [t, p, d, randomUUID(), hash, u],
    );
  const intent = (
    resource: string,
    purpose: FinancialIntent['purpose'],
    version = '1',
  ): FinancialIntent => ({ tenant: t, profile: p, resource, version, purpose });
  const step = async (actor: { id: string; bearer: string }, i: FinancialIntent) => {
    const issued = await registry.verifyFinancialMfa(
      actor.bearer,
      randomUUID(),
      randomUUID(),
      '123456',
      i,
    );
    actor.bearer = issued.accessToken;
  };
  const r = await request(),
    another = await request(),
    i = intent(r, 'REQUEST');
  await assert.rejects(gateway.execute(requester.bearer, i, hash)); // ordinary AAL2 is not intent MFA
  await assert.rejects(gateway.execute(outsider.bearer, i, hash));
  await step(requester, i);
  await assert.rejects(gateway.execute(requester.bearer, intent(another, 'REQUEST'), hash));
  await assert.rejects(gateway.execute(requester.bearer, i, 'b'.repeat(64)));
  const probe = await broker.connect();
  try {
    await probe.query('BEGIN');
    const proof = await provider.inspectSession(requester.bearer);
    await probe.query('SELECT piyre_authz.bind_request($1,$2,$3)', [
      proof.subject,
      proof.sessionRef,
      createHash('sha256').update(requester.bearer).digest('hex'),
    ]);
    await probe.query('SELECT piyre_authz.request_financial_payout($1,$2,$3,$4,$5)', [
      t,
      p,
      r,
      1,
      hash,
    ]);
  } finally {
    await probe.query('ROLLBACK');
    probe.release();
  }
  const race = await Promise.allSettled(
    Array.from({ length: 8 }, () => gateway.execute(requester.bearer, i, hash)),
  );
  assert.equal(race.filter((x) => x.status === 'fulfilled').length, 1);
  await assert.rejects(gateway.execute(requester.bearer, i, hash));
  const ai = intent(r, 'APPROVE', '2');
  await assert.rejects(gateway.execute(requester.bearer, ai));
  await assert.rejects(gateway.execute(reviewer.bearer, ai));
  await step(reviewer, ai);
  await gateway.execute(reviewer.bearer, ai);
  await assert.rejects(gateway.execute(reviewer.bearer, ai));
  assert.equal(
    (await pool.query('SELECT status FROM piyre.payout_requests WHERE id=$1', [r])).rows[0].status,
    'RESERVED',
  );
  assert.equal(
    (
      await pool.query('SELECT available_minor FROM piyre.balance_projection WHERE tenant_id=$1', [
        t,
      ])
    ).rows[0].available_minor,
    '9000',
  );
  assert.equal(
    (
      await pool.query(
        'SELECT count(*)::int AS n FROM piyre.financial_decisions WHERE resource_id=$1',
        [r],
      )
    ).rows[0].n,
    2,
  );
  assert.equal(
    (
      await pool.query(
        'SELECT count(*)::int AS n FROM piyre.journal_entries WHERE tenant_id=$1 AND source_event=$2',
        [t, r + ':reserve'],
      )
    ).rows[0].n,
    1,
  );
  await assert.rejects(broker.query('SELECT * FROM piyre.financial_stepups'));
  await assert.rejects(
    broker.query('SELECT piyre_commands.reserve_payout($1,$2,$3,1,$4)', [t, p, another, hash]),
  );
  await assert.rejects(
    broker.query("SELECT piyre_authz.record_financial_stepup('x','x',$1,$2,$3,1,'REQUEST')", [
      t,
      p,
      another,
    ]),
  );
  const revoked = intent(another, 'REQUEST');
  await step(requester, revoked);
  await gateway.revoke(requester.bearer, revoked);
  await assert.rejects(gateway.execute(requester.bearer, revoked, hash));
  const stale = await request();
  const staleIntent = intent(stale, 'REQUEST');
  await step(requester, staleIntent);
  await pool.query(
    "UPDATE piyre.financial_stepups SET issued_at=clock_timestamp()-interval '6 minutes' WHERE resource_id=$1",
    [stale],
  );
  await assert.rejects(gateway.execute(requester.bearer, staleIntent, hash));
  const mandate = await insert(
    `INSERT INTO piyre.payout_mandates(tenant_id,profile_id,currency,version,destination_id,destination_version,policy_version,actor_id,authorized_at,authorization_ref,amount_cap_minor,schedule,valid_until,status)
 VALUES($1,$2,'MXN',1,$3,1,1,$4,now(),'fixture',1000,'{}',now()+interval '1 day','ACTIVE')`,
    [t, p, d, u],
  );
  const valid = async () =>
    (
      await pool.query('SELECT piyre_authz.financial_mandate_valid($1,$2,$3,1,1000) AS ok', [
        t,
        p,
        mandate,
      ])
    ).rows[0].ok;
  assert.equal(await valid(), false);
  const mi = intent(mandate, 'MANDATE');
  await step(requester, mi);
  await gateway.execute(requester.bearer, mi);
  assert.equal(await valid(), true);
  await assert.rejects(
    pool.query('UPDATE piyre.payout_mandates SET amount_cap_minor=9999 WHERE id=$1', [mandate]),
  );
  await gateway.revoke(requester.bearer, mi);
  assert.equal(await valid(), false);
  const hold = randomUUID();
  await pool.query("SELECT piyre_commands.adjust_available($1,$2,$3,$4,'hold',100)", [
    t,
    p,
    u,
    hold,
  ]);
  await assert.rejects(
    pool.query("SELECT piyre_commands.adjust_available($1,$2,$3,$4,'release',100)", [
      t,
      p,
      u,
      hold,
    ]),
  );
  await pool.query("SELECT piyre_commands.adjust_available($1,$2,$3,$4,'release',100)", [
    t,
    p,
    approver,
    hold,
  ]);
  const bank = await request();
  const bankIntent = intent(bank, 'REQUEST');
  await step(requester, bankIntent);
  await pool.query(
    `INSERT INTO piyre.payout_destinations(tenant_id,profile_id,currency,id,version,provider_destination_ref,bank_label,last4,ownership_status,status,verified_at,activation_at)
 VALUES($1,$2,'MXN',$3,2,'fixture-new','Fixture','5678','VERIFIED','ACTIVE',now(),now())`,
    [t, p, d],
  );
  await assert.rejects(gateway.execute(requester.bearer, bankIntent, hash));
  await pool.query(
    "INSERT INTO piyre.auth_security_events(user_id,kind) VALUES($1,'RECOVERY_REVOKED')",
    [u],
  );
  await assert.rejects(gateway.execute(requester.bearer, bankIntent, hash));
  await assert.rejects(step(requester, intent(await request(), 'REQUEST')));
  assert.equal(
    (
      await pool.query('SELECT count(*)::int AS n FROM piyre.payout_attempts WHERE tenant_id=$1', [
        t,
      ])
    ).rows[0].n,
    0,
  );
  console.log(
    'PASS F03.05 AT-026/032/035/042 authorization boundary: fresh intent, concurrent replay, separation, revoke, bank change, recovery, mandate, no dispatch',
  );
} finally {
  await Promise.all(pools.map((p) => p.end()));
  for (const role of roles) await pool.query(`DROP ROLE "${role}"`);
  await pool.end();
}
