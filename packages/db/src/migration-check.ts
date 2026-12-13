import assert from 'node:assert/strict';
import pg from 'pg';
import { migrate, sandboxDatabaseUrl } from './migrations';

const upgrade = sandboxDatabaseUrl();
const blank = new URL(upgrade);
blank.pathname = '/piyre_sandbox_empty';
for (const [label, url] of [
  ['upgrade F01 fixture', upgrade],
  ['empty database', blank.toString()],
] as const) {
  assert.equal(await migrate(url, '0004_ledger_operations.sql'), 4);
  assert.equal(await migrate(url, '0005_roles_rls.sql'), 1);
  assert.equal(await migrate(url, '0006_reservation_concurrency.sql'), 1);
  assert.equal(await migrate(url, '0007_durable_jobs.sql'), 1);
  assert.equal(await migrate(url, '0008_financial_persistence.sql'), 1);
  assert.equal(await migrate(url, '0009_financial_atomicity.sql'), 1);
  assert.equal(await migrate(url, '0010_session_security.sql'), 1);
  assert.equal(await migrate(url, '0011_authorization_bridge.sql'), 1);
  assert.equal(await migrate(url, '0012_http_rate_limits.sql'), 1);
  assert.equal(await migrate(url, '0013_financial_authorization.sql'), 1);
  assert.equal(await migrate(url, '0014_merchant_onboarding.sql'), 1);
  assert.equal(await migrate(url, '0015_branch_management.sql'), 1);
  assert.equal(await migrate(url, '0016_catalog_management.sql'), 1);
  assert.equal(await migrate(url, '0017_public_discovery.sql'), 1);
  assert.equal(await migrate(url, '0018_financial_onboarding.sql'), 1);
  // A pre-F05 balance and movement must survive the additive migration unchanged.
  const beforeF05 = new pg.Client({ connectionString: url });
  await beforeF05.connect();
  let legacy: { tenant: string; branch: string; variant: string; movement: string };
  let legacyActive: { id: string; expires_at: Date } | undefined;
  let legacyReservation: { id: string; expires_at: Date } | undefined;
  try {
    const insert = async (sql: string, values: unknown[] = []) =>
      (await beforeF05.query<{ id: string }>(sql + ' RETURNING id', values)).rows[0]!.id;
    const tenant = await insert("INSERT INTO piyre.tenants(name) VALUES('F05 upgrade fixture')");
    const branch = await insert(
      "INSERT INTO piyre.branches(tenant_id,name) VALUES($1,'legacy fixture')",
      [tenant],
    );
    const product = await insert(
      "INSERT INTO piyre.products(tenant_id,name) VALUES($1,'legacy fixture')",
      [tenant],
    );
    const variant = await insert(
      "INSERT INTO piyre.variants(tenant_id,product_id,sku) VALUES($1,$2,'LEGACY_FIXTURE')",
      [tenant, product],
    );
    await beforeF05.query(
      'INSERT INTO piyre.stock_balances(tenant_id,branch_id,variant_id,on_hand,version) VALUES($1,$2,$3,7,3)',
      [tenant, branch, variant],
    );
    const movement = await insert(
      "INSERT INTO piyre.stock_movements(tenant_id,branch_id,variant_id,delta,reason,source_ref) VALUES($1,$2,$3,7,'fixture','before-f05')",
      [tenant, branch, variant],
    );
    legacy = { tenant, branch, variant, movement };
    // Only the isolated empty DB gets this historical reservation: keep the main
    // upgrade DB's job-queue fixtures unchanged for the existing regression suite.
    if (label === 'empty database') {
      const customer = await insert(
        "INSERT INTO piyre.users(auth_subject) VALUES('legacy-reservation-upgrade')",
      );
      legacyReservation = (
        await beforeF05.query<{ id: string; expires_at: Date }>(
          "INSERT INTO piyre.inventory_reservations(tenant_id,branch_id,customer_id,expires_at,status) VALUES($1,$2,$3,'2026-01-01T00:00:00Z','RELEASED') RETURNING id,expires_at",
          [tenant, branch, customer],
        )
      ).rows[0]!;
      legacyActive = (
        await beforeF05.query<{ id: string; expires_at: Date }>(
          "INSERT INTO piyre.inventory_reservations(tenant_id,branch_id,customer_id,expires_at,request_key,request_fingerprint) VALUES($1,$2,$3,now()+interval '10 minutes',gen_random_uuid(),'{}') RETURNING id,expires_at",
          [tenant, branch, customer],
        )
      ).rows[0]!;
    }
  } finally {
    await beforeF05.end();
  }
  assert.equal(await migrate(url, '0019_inventory_management.sql'), 1);
  assert.equal(await migrate(url, '0020_pickup_capacity.sql'), 1);
  assert.equal(await migrate(url, '0021_atomic_reservation_policy.sql'), 1);
  assert.equal(await migrate(url, '0022_reservation_expiry_abuse.sql'), 1);
  assert.equal(await migrate(url, '0023_order_fund_isolation.sql'), 1);
  assert.equal(await migrate(url, '0024_cart_management.sql'), 1);
  assert.equal(await migrate(url), 1);
  assert.equal(await migrate(url), 0);
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  const c = await pool.connect();
  try {
    const meta = await c.query('SELECT name,digest FROM piyre_meta.migrations ORDER BY name');
    assert.equal(meta.rowCount, 25);
    if (legacyActive) {
      const row = (
        await c.query(
          'SELECT state,attempts,due_at,available_at FROM piyre.reservation_expiry_jobs WHERE tenant_id=$1 AND branch_id=$2 AND reservation_id=$3',
          [legacy.tenant, legacy.branch, legacyActive.id],
        )
      ).rows[0];
      assert.deepEqual(row, {
        state: 'PENDING',
        attempts: 0,
        due_at: legacyActive.expires_at,
        available_at: legacyActive.expires_at,
      });
    }
    if (legacyReservation) {
      const restored = (
        await c.query(
          'SELECT id,expires_at,status,reserved_at,policy_version,policy_ttl_minutes,policy_active_limit FROM piyre.inventory_reservations WHERE tenant_id=$1 AND branch_id=$2 AND id=$3',
          [legacy.tenant, legacy.branch, legacyReservation.id],
        )
      ).rows[0];
      assert.deepEqual(restored, {
        ...legacyReservation,
        status: 'RELEASED',
        reserved_at: null,
        policy_version: null,
        policy_ttl_minutes: null,
        policy_active_limit: null,
      });
    }
    assert.deepEqual(
      (
        await c.query(
          'SELECT on_hand,reserved,version,source_mode,assignment_ref FROM piyre.stock_balances WHERE (tenant_id,branch_id,variant_id)=($1,$2,$3)',
          [legacy.tenant, legacy.branch, legacy.variant],
        )
      ).rows[0],
      { on_hand: 7, reserved: 0, version: '3', source_mode: 'LOCAL', assignment_ref: null },
    );
    assert.deepEqual(
      (
        await c.query(
          'SELECT delta,reason,source_ref FROM piyre.stock_movements WHERE (tenant_id,branch_id,id)=($1,$2,$3)',
          [legacy.tenant, legacy.branch, legacy.movement],
        )
      ).rows[0],
      { delta: 7, reason: 'fixture', source_ref: 'before-f05' },
    );
    const fixture = await c.query("SELECT to_regclass('sandbox_fixture.marker') AS marker");
    if (label === 'upgrade F01 fixture') {
      assert.ok(fixture.rows[0]?.marker);
      const data = await c.query('SELECT description FROM sandbox_fixture.marker WHERE id=1');
      assert.equal(data.rows[0]?.description, 'synthetic fixture');
    } else assert.equal(fixture.rows[0]?.marker, null);
    const rls = await c.query(
      "SELECT count(*)::int AS total, count(*) FILTER (WHERE rowsecurity)::int AS protected FROM pg_tables WHERE schemaname='piyre'",
    );
    assert.ok(rls.rows[0].total >= 35);
    assert.equal(rls.rows[0].total, rls.rows[0].protected);
    await c.query('BEGIN');
    const insert = async (sql: string, values: unknown[] = []) =>
      (await c.query<{ id: string }>(sql + ' RETURNING id', values)).rows[0]!.id;
    const reject = async (sql: string, values: unknown[], code: string) => {
      await c.query('SAVEPOINT negative');
      await assert.rejects(c.query(sql, values), (err: unknown) => {
        return typeof err === 'object' && err !== null && 'code' in err && err.code === code;
      });
      await c.query('ROLLBACK TO SAVEPOINT negative');
      await c.query('RELEASE SAVEPOINT negative');
    };
    const a = await insert("INSERT INTO piyre.tenants(name) VALUES('synthetic A')");
    const b = await insert("INSERT INTO piyre.tenants(name) VALUES('synthetic B')");
    const branch = await insert("INSERT INTO piyre.branches(tenant_id,name) VALUES($1,'A')", [a]);
    const other = await insert("INSERT INTO piyre.branches(tenant_id,name) VALUES($1,'B')", [b]);
    const product = await insert(
      "INSERT INTO piyre.products(tenant_id,name) VALUES($1,'fixture')",
      [a],
    );
    const variant = await insert(
      "INSERT INTO piyre.variants(tenant_id,product_id,sku) VALUES($1,$2,'fixture')",
      [a, product],
    );
    await reject(
      "INSERT INTO piyre.variants(tenant_id,product_id,sku) VALUES($1,$2,'cross')",
      [b, product],
      '23503',
    );
    await reject(
      'INSERT INTO piyre.stock_balances(tenant_id,branch_id,variant_id,on_hand,reserved) VALUES($1,$2,$3,1,2)',
      [a, branch, variant],
      '23514',
    );
    await reject(
      'INSERT INTO piyre.stock_balances(tenant_id,branch_id,variant_id,on_hand) VALUES($1,$2,$3,1)',
      [a, other, variant],
      '23503',
    );
    await c.query(
      'INSERT INTO piyre.stock_balances(tenant_id,branch_id,variant_id,on_hand) VALUES($1,$2,$3,1)',
      [a, branch, variant],
    );
    await reject(
      "INSERT INTO piyre.pickup_slots(tenant_id,branch_id,start_at,end_at,capacity,reserved,booked) VALUES($1,$2,now(),now()+interval '1 hour',1,1,1)",
      [a, branch],
      '23514',
    );
    const debit = await insert(
      "INSERT INTO piyre.ledger_accounts(tenant_id,code,currency) VALUES($1,'debit','MXN')",
      [a],
    );
    const credit = await insert(
      "INSERT INTO piyre.ledger_accounts(tenant_id,code,currency) VALUES($1,'credit','MXN')",
      [a],
    );
    const entry = await insert(
      "INSERT INTO piyre.journal_entries(tenant_id,currency,source_domain,source_event) VALUES($1,'MXN','test','event')",
      [a],
    );
    await c.query(
      "INSERT INTO piyre.journal_lines(tenant_id,entry_id,line_no,account_id,currency,debit_minor,credit_minor) VALUES($1,$2,1,$3,'MXN',100,0),($1,$2,2,$4,'MXN',0,100)",
      [a, entry, debit, credit],
    );
    await c.query('SET CONSTRAINTS ALL IMMEDIATE');
    await reject(
      "UPDATE piyre.journal_entries SET source_event='changed' WHERE tenant_id=$1 AND id=$2",
      [a, entry],
      '55000',
    );
    await reject(
      "INSERT INTO piyre.journal_entries(tenant_id,currency,source_domain,source_event) VALUES($1,'MXN','test','event')",
      [a],
      '23505',
    );
    await reject(
      "INSERT INTO piyre.journal_entries(tenant_id,currency,source_domain,source_event) VALUES($1,'MXN','test','empty')",
      [a],
      '23514',
    );
    await c.query('ROLLBACK');
    console.log('PASS', label, '25 migrations, replay, fixture, RLS flag, FK/checks, journal');
  } finally {
    await c.query('ROLLBACK');
    c.release();
    await pool.end();
  }
}
