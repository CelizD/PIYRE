import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { sandboxDatabaseUrl } from './migrations';

const pool = new pg.Pool({ connectionString: sandboxDatabaseUrl(), max: 1 });
const c = await pool.connect();
const insert = async (sql: string, values: unknown[] = []) =>
  (await c.query<{ id: string }>(sql + ' RETURNING id', values)).rows[0]!.id;
const reject = async (sql: string, values: unknown[], code: string) => {
  await c.query('SAVEPOINT negative');
  await assert.rejects(
    c.query(sql, values),
    (err: unknown) => typeof err === 'object' && err !== null && 'code' in err && err.code === code,
  );
  await c.query('ROLLBACK TO SAVEPOINT negative');
  await c.query('RELEASE SAVEPOINT negative');
};
try {
  await c.query('BEGIN');
  const t = await insert("INSERT INTO piyre.tenants(name) VALUES('finance synthetic')");
  const other = await insert("INSERT INTO piyre.tenants(name) VALUES('other synthetic')");
  for (const tenant of [t, other])
    await c.query(
      `INSERT INTO piyre.payout_policies(tenant_id,version,currency,scope,minimum_minor,maximum_minor,daily_limit_minor,fee_rule,hold_rule,max_holding_duration,schedule,cutoff,effective_at,approval_ref)
      VALUES($1,1,'MXN','SANDBOX',1,100000,200000,'{}','{}','1 day','{}','12:00',now(),'synthetic')`,
      [tenant],
    );
  const profileSql = `INSERT INTO piyre.merchant_payment_profiles(tenant_id,currency,legal_entity_ref,provider,environment,provider_account_ref,verification_status,policy_version)
      VALUES($1,'MXN','synthetic','fake',$2,$3,'VERIFIED',1)`;
  const profile = await insert(profileSql, [t, 'sandbox', t]);
  const otherProfile = await insert(profileSql, [other, 'sandbox', other]);
  await reject(profileSql, [other, 'sandbox', t], '23505');
  await reject(profileSql, [t, 'live', randomUUID()], '23514');
  const scope = [t, profile, 'MXN'];
  await c.query(
    'INSERT INTO piyre.balance_projection(tenant_id,profile_id,currency) VALUES($1,$2,$3)',
    scope,
  );
  await reject(
    'UPDATE piyre.balance_projection SET available_minor=-1 WHERE tenant_id=$1',
    [t],
    '23514',
  );
  await reject(
    "INSERT INTO piyre.balance_projection(tenant_id,profile_id,currency) VALUES($1,$2,'MXN')",
    [t, otherProfile],
    '23503',
  );
  const destSql = `INSERT INTO piyre.payout_destinations(tenant_id,profile_id,currency,version,provider_destination_ref,bank_label,last4,ownership_status,status)
      VALUES($1,$2,$3,1,'synthetic','Bank',$4,'PENDING',$5)`;
  const dest = await insert(destSql, [...scope, '1234', 'PENDING']);
  await reject(destSql, [...scope, '123456789', 'PENDING'], '23514');
  await reject(destSql, [...scope, '1234', 'ACTIVE'], '23514');
  const user = await insert('INSERT INTO piyre.users(auth_subject) VALUES($1)', [randomUUID()]);
  const requestSql = `INSERT INTO piyre.payout_requests(tenant_id,profile_id,currency,destination_id,destination_version,policy_version,amount_minor,fee_minor,debit_minor,net_minor,mode,status,idempotency_key,request_hash,requested_by,authorized_at,due_at)
      VALUES($1,$2,$3,$4,1,1,50000,500,$5,50000,$6,'REQUESTED',$7,repeat('a',64),$8,now(),now())`;
  const request = await insert(requestSql, [...scope, dest, 50500, 'MANUAL', 'one', user]);
  await reject(requestSql, [...scope, dest, 50500, 'MANUAL', 'one', user], '23505');
  await reject(requestSql, [...scope, dest, 50000, 'MANUAL', 'two', user], '23514');
  await reject(requestSql, [...scope, dest, 50500, 'SCHEDULED', 'two', user], '23514');
  await reject(requestSql, [...scope, randomUUID(), 50500, 'MANUAL', 'two', user], '23503');
  await reject(
    "UPDATE piyre.payout_destinations SET last4='5678' WHERE tenant_id=$1",
    [t],
    '55000',
  );
  await reject(
    'UPDATE piyre.payout_requests SET amount_minor=1,net_minor=1,debit_minor=501 WHERE tenant_id=$1',
    [t],
    '55000',
  );
  const commitment = `INSERT INTO piyre.payout_commitments(tenant_id,profile_id,currency,source_type,request_id,amount_minor,status)
      VALUES($1,$2,$3,'LOCAL',$4,50500,$5)`;
  await c.query(commitment, [...scope, request, 'OPEN']);
  await reject(commitment, [...scope, request, 'OPEN'], '23505');
  await reject(
    "UPDATE piyre.payout_commitments SET status='REFLECTED' WHERE tenant_id=$1",
    [t],
    '23514',
  );
  const event = `INSERT INTO piyre.payout_events(tenant_id,profile_id,currency,provider,environment,account_ref,event_id,payout_ref,raw_digest,occurred_at,version)
      VALUES($1,$2,$3,'fake','sandbox',$4,'event','synthetic',repeat('a',64),now(),1)`;
  await c.query(event, [...scope, t]);
  await reject(event, [...scope, t], '23505');
  await reject(event, [...scope, other], '23503');
  const accounts = new Map<string, string>();
  for (const bucket of [
    'PENDING',
    'AVAILABLE',
    'HELD',
    'PAYOUT_RESERVED',
    'DEBT',
    'PSP_CONTROL',
    'PAYOUT_IN_TRANSIT_CONTROL',
  ]) {
    const account = await insert(
      "INSERT INTO piyre.ledger_accounts(tenant_id,code,currency) VALUES($1,$2,'MXN')",
      [t, bucket],
    );
    accounts.set(bucket, account);
    await c.query(
      'INSERT INTO piyre.balance_accounts(tenant_id,profile_id,currency,bucket,ledger_account_id) VALUES($1,$2,$3,$4,$5)',
      [...scope, bucket, account],
    );
  }
  const post = async (source: string, debit: string, credit: string, cents: string) => {
    const entry = await insert(
      "INSERT INTO piyre.journal_entries(tenant_id,currency,source_domain,source_event) VALUES($1,'MXN','finance',$2)",
      [t, source],
    );
    await c.query(
      `INSERT INTO piyre.journal_lines(tenant_id,entry_id,line_no,account_id,currency,debit_minor,credit_minor)
      VALUES($1,$2,1,$3,'MXN',$5,0),($1,$2,2,$4,'MXN',0,$5)`,
      [t, entry, accounts.get(debit), accounts.get(credit), cents],
    );
    return entry;
  };
  const first = await post('capture', 'PSP_CONTROL', 'PENDING', '89000');
  await post('release', 'PENDING', 'AVAILABLE', '89000');
  await post('hold', 'AVAILABLE', 'HELD', '10000');
  await post('reserve', 'AVAILABLE', 'PAYOUT_RESERVED', '50500');
  await post('debit', 'PAYOUT_IN_TRANSIT_CONTROL', 'PSP_CONTROL', '50500');
  await post('paid', 'PAYOUT_RESERVED', 'PAYOUT_IN_TRANSIT_CONTROL', '50500');
  await post('unhold', 'HELD', 'AVAILABLE', '10000');
  const last = await post('debt', 'DEBT', 'PSP_CONTROL', '6000');
  await c.query(
    'UPDATE piyre.balance_projection SET available_minor=38500,debt_minor=6000,ledger_cursor=$2 WHERE tenant_id=$1',
    [t, last],
  );
  const check = async (expected: boolean) => {
    const result = await c.query(
      `SELECT (p.pending_minor,p.available_minor,p.held_minor,p.payout_reserved_minor,p.debt_minor)
      = (r.pending_minor,r.available_minor,r.held_minor,r.payout_reserved_minor,r.debt_minor) AS matched
      FROM piyre.balance_projection p JOIN piyre.balance_rebuild r USING(tenant_id,profile_id,currency)
      WHERE p.tenant_id=$1`,
      [t],
    );
    assert.equal(result.rows[0].matched, expected);
  };
  await check(true);
  await c.query('UPDATE piyre.balance_projection SET available_minor=1 WHERE tenant_id=$1', [t]);
  await check(false);
  await c.query('UPDATE piyre.balance_projection SET available_minor=38500 WHERE tenant_id=$1', [
    t,
  ]);
  await check(true);
  await reject('DELETE FROM piyre.journal_entries WHERE tenant_id=$1', [t], '55000');
  await reject('UPDATE piyre.journal_lines SET debit_minor=1 WHERE tenant_id=$1', [t], '55000');
  await c.query('COMMIT');
  await c.query('BEGIN');
  await reject(
    `INSERT INTO piyre.journal_lines(tenant_id,entry_id,line_no,account_id,currency,debit_minor,credit_minor)
      VALUES($1,$2,3,$3,'MXN',100,0),($1,$2,4,$4,'MXN',0,100)`,
    [t, first, accounts.get('PSP_CONTROL'), accounts.get('PENDING')],
    '55000',
  );
  await check(true);
  await c.query('ROLLBACK');
  console.log(
    'PASS F02.05: sandbox, scope FK, fees, mandate requirement, dedupe, commitments, event account, sealed journal, AT-036 rebuild and mismatch detection',
  );
} finally {
  await c.query('ROLLBACK');
  c.release();
  await pool.end();
}
