import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { sandboxDatabaseUrl } from './migrations';
const pool = new pg.Pool({ connectionString: sandboxDatabaseUrl(), max: 55 });
const insert = async (sql: string, values: unknown[] = []) =>
  (await pool.query<{ id: string }>(sql + ' RETURNING id', values)).rows[0]!.id;
try {
  const t = await insert("INSERT INTO piyre.tenants(name) VALUES('atomic fixture')");
  const u = await insert('INSERT INTO piyre.users(auth_subject) VALUES($1)', [randomUUID()]);
  const approver = await insert('INSERT INTO piyre.users(auth_subject) VALUES($1)', [randomUUID()]);
  await pool.query(
    "INSERT INTO piyre.memberships(tenant_id,user_id,role,status) VALUES($1,$2,'OWNER','ACTIVE')",
    [t, u],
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
 VALUES($1,$2,'MXN',1,'fixture','Fixture','1234','VERIFIED','ACTIVE',now(),now())`,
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
  const req = async (mode = 'MANUAL', mandate: string | null = null) =>
    insert(
      `INSERT INTO piyre.payout_requests(tenant_id,profile_id,currency,destination_id,destination_version,policy_version,amount_minor,fee_minor,debit_minor,net_minor,mode,status,idempotency_key,request_hash,requested_by,authorized_at,due_at,mandate_id,mandate_version,schedule_window)
 VALUES($1,$2,'MXN',$3,1,1,6000,0,6000,6000,$4,'REQUESTED',$5,$6,$7,now(),now(),$8,CASE WHEN $8::uuid IS NULL THEN NULL ELSE 1 END,CASE WHEN $8::uuid IS NULL THEN NULL ELSE now() END)`,
      [t, p, d, mode, randomUUID(), hash, u, mandate],
    );
  const reserve = (r: string, h = hash) =>
    pool.query('SELECT piyre_commands.reserve_payout($1,$2,$3,1,$4)', [t, p, r, h]);
  const cancel = (r: string) =>
    pool.query('SELECT piyre_commands.cancel_reserved_payout($1,$2,$3,2)', [t, p, r]);
  const check = async (available: string, held: string, reserved: string) => {
    const x = (
      await pool.query(
        `SELECT p.available_minor,p.held_minor,p.payout_reserved_minor,
  (p.available_minor,p.held_minor,p.payout_reserved_minor,p.debt_minor,p.pending_minor)=(r.available_minor,r.held_minor,r.payout_reserved_minor,r.debt_minor,r.pending_minor) AS matched
  FROM piyre.balance_projection p JOIN piyre.balance_rebuild r USING(tenant_id,profile_id,currency) WHERE p.tenant_id=$1 AND p.profile_id=$2`,
        [t, p],
      )
    ).rows[0];
    assert.deepEqual(x, {
      available_minor: available,
      held_minor: held,
      payout_reserved_minor: reserved,
      matched: true,
    });
  };
  const ids = await Promise.all(Array.from({ length: 50 }, () => req()));
  const results = await Promise.allSettled(ids.map((r) => reserve(r)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const winner = ids[results.findIndex((r) => r.status === 'fulfilled')]!;
  await check('4000', '0', '6000');
  await Promise.all([reserve(winner), reserve(winner)]);
  await assert.rejects(reserve(winner, 'b'.repeat(64)), /idempotency conflict/);
  const journal = await pool.query(
    'SELECT count(*)::int AS n FROM piyre.journal_entries WHERE tenant_id=$1 AND source_event=$2',
    [t, winner + ':reserve'],
  );
  assert.equal(journal.rows[0].n, 1);
  await Promise.all([cancel(winner), cancel(winner)]);
  await check('10000', '0', '0');
  console.log('PASS AT-021/022: 50 contenders, one reserve; replay and mismatch; cancel once');
  const interrupted = await req();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT piyre_commands.reserve_payout($1,$2,$3,1,$4)', [
      t,
      p,
      interrupted,
      hash,
    ]);
    await client.query('ROLLBACK');
  } finally {
    client.release();
  }
  await check('10000', '0', '0');
  await reserve(interrupted);
  await cancel(interrupted);
  const mandate = await insert(
    `INSERT INTO piyre.payout_mandates(tenant_id,profile_id,currency,version,destination_id,destination_version,policy_version,actor_id,authorized_at,authorization_ref,amount_cap_minor,schedule,valid_until,status)
 VALUES($1,$2,'MXN',1,$3,1,1,$4,now(),'fixture',10000,'{}',now()+interval '1 day','ACTIVE')`,
    [t, p, d, u],
  );
  const manual = await req();
  const scheduled = await req('SCHEDULED', mandate);
  const race = await Promise.allSettled([reserve(manual), reserve(scheduled)]);
  assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
  await cancel(race[0]?.status === 'fulfilled' ? manual : scheduled);
  await check('10000', '0', '0');
  console.log('PASS AT-031 common lock; rollback and retry');
  const hold = randomUUID();
  const refund = randomUUID();
  const adjust = (actor: string, ref: string, kind: string, cents: number) =>
    pool.query('SELECT piyre_commands.adjust_available($1,$2,$3,$4,$5,$6)', [
      t,
      p,
      actor,
      ref,
      kind,
      cents,
    ]);
  await adjust(u, hold, 'hold', 2000);
  await Promise.all([adjust(approver, hold, 'release', 2000), adjust(u, refund, 'refund', 3000)]);
  await adjust(u, refund, 'refund', 3000);
  await check('7000', '0', '0');
  const lots = await pool.query(
    'SELECT sum(remainder_minor)::text AS n FROM piyre.fund_lots WHERE tenant_id=$1',
    [t],
  );
  assert.equal(lots.rows[0].n, '7000');
  console.log('PASS AT-029: partial hold, parallel release/refund, replay, projection and lots');
  // Leave a committed in-flight review for the subsequent restore drill.
  const open = await req();
  await reserve(open);
  await check('1000', '0', '6000');
  console.log('PASS restore fixture: committed payout in review, no dispatch');
} finally {
  await pool.end();
}
