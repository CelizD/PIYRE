import assert from 'node:assert/strict';
import pg from 'pg';
import { sandboxDatabaseUrl } from './migrations';

const pool = new pg.Pool({ connectionString: sandboxDatabaseUrl(), max: 1 });
const services = [
  'piyre_identity_service',
  'piyre_session_service',
  'piyre_request_broker',
  'piyre_fake_psp_service',
];
const expiry = 'piyre_reservation_worker';
const actors = ['piyre_actor', 'piyre_catalog_reader', expiry, 'piyre_event_worker', ...services];
const privateTables = [
  'piyre.cart_commands',
  'piyre.quote_policies',
  'piyre.order_reservation_links',
  'piyre.order_capture_funding',
  'piyre.inventory_adjustments',
  'piyre.pickup_capacity_commands',
  'piyre.reservation_policies',
  'piyre.reservation_expiry_jobs',
  'piyre.reservation_admission_windows',
  'piyre.financial_stepups',
  'piyre.financial_decisions',
  'piyre.financial_onboarding_cases',
  'piyre.http_rate_windows',
  'piyre_authz.request_context',
  'piyre_authz.principals',
];
const privateCommands = [
  'piyre_authz.cart_actor()',
  'piyre_authz.cart_snapshot(uuid,uuid,uuid)',
  'piyre_authz.quote_snapshot(uuid,uuid,uuid)',
  'piyre.guard_quote_policy()',
  'piyre.guard_quote_line_insert()',
  'piyre.check_managed_quote()',
  'piyre_commands.link_sandbox_order(uuid,uuid,uuid,uuid)',
  'piyre_commands.register_sandbox_capture(uuid,uuid,uuid,uuid,uuid,bigint)',
  'piyre_commands.requeue_dead_expiry(uuid,uuid,uuid,uuid)',
  'piyre_commands.sync_expiry_job()',
  'piyre_authz.current_reservation_policy(uuid,uuid)',
  'piyre_authz.inventory_actor(uuid,uuid)',
  'piyre_authz.capacity_actor(uuid,uuid)',
  'piyre_authz.pickup_grid(uuid,uuid,date,date,integer)',
  'piyre_commands.reserve_payout(uuid,uuid,uuid,bigint,text)',
  'piyre_commands.cancel_reserved_payout(uuid,uuid,uuid,bigint)',
  'piyre_commands.adjust_available(uuid,uuid,uuid,uuid,text,bigint)',
  'piyre_commands.financial_post(uuid,uuid,text,text,text,bigint)',
  'piyre_commands.finance_emit(uuid,uuid,uuid,text,text)',
  'piyre_authz.consume_financial_stepup(uuid,uuid,uuid,bigint,text)',
  'piyre_authz.financial_mandate_valid(uuid,uuid,uuid,bigint,bigint)',
];
const exclusive = [
  ['piyre_authz.quote_create(uuid,uuid,uuid,uuid,bigint,uuid,bigint)', services[2]!],
  ['piyre_authz.quote_read(uuid,uuid,uuid)', services[2]!],
  ['piyre_authz.quote_policy(uuid,uuid)', services[2]!],
  ['piyre_authz.cart_read(uuid,uuid,uuid)', services[2]!],
  ['piyre_authz.cart_mutate(uuid,uuid,uuid,uuid,bigint,text,jsonb)', services[2]!],
  ['piyre_authz.record_sandbox_collection(uuid,uuid,uuid,bigint,text)', services[2]!],
  ['piyre_authz.record_sandbox_no_show(uuid,uuid,uuid,bigint,uuid)', services[2]!],
  ['piyre_commands.claim_expiry()', expiry],
  ['piyre_commands.finish_expiry(uuid,uuid,uuid,uuid)', expiry],
  ['piyre_commands.fail_expiry(uuid,uuid,uuid,uuid,text)', expiry],
  ['piyre_commands.expiry_metrics()', expiry],
  ['piyre_commands.reservation_admission_metrics()', expiry],
  ['piyre_commands.prune_reservation_admission()', expiry],
  ['piyre_authz.admit_reservation(uuid,uuid)', services[2]!],
  ['piyre_authz.read_reservation_policy(uuid,uuid)', services[2]!],
  ['piyre_authz.configure_reservation_policy(uuid,uuid,uuid,bigint,integer,integer)', services[2]!],
  ['piyre_authz.read_pickup_capacity(uuid,uuid,date,date)', services[2]!],
  ['piyre_authz.manage_pickup_capacity(uuid,uuid,uuid,jsonb)', services[2]!],
  [
    'piyre_authz.adjust_inventory(uuid,uuid,uuid,uuid,bigint,integer,text,uuid,text,uuid)',
    services[2]!,
  ],
  ['piyre_authz.read_inventory(uuid,uuid,uuid,integer,uuid)', services[2]!],
  ['piyre_authz.complete_fake_onboarding(uuid,uuid,uuid,text)', services[3]!],
  ['piyre_authz.begin_financial_onboarding(uuid,uuid,bigint,text)', services[2]!],
  ['piyre_authz.authorize_destination_onboarding(uuid,uuid,uuid,bigint)', services[2]!],
  ['piyre_authz.financial_onboarding_status(uuid)', services[2]!],
  ['piyre_authz.record_financial_stepup(text,text,uuid,uuid,uuid,bigint,text)', services[1]!],
  ['piyre_authz.bind_request(text,text,text)', services[2]!],
  ['piyre_authz.admit_http(text)', services[2]!],
  ['piyre_authz.request_financial_payout(uuid,uuid,uuid,bigint,text)', services[2]!],
  ['piyre_authz.approve_financial_payout(uuid,uuid,uuid,bigint)', services[2]!],
  ['piyre_authz.authorize_financial_mandate(uuid,uuid,uuid,bigint)', services[2]!],
  ['piyre_authz.revoke_financial_stepups(uuid,uuid,uuid)', services[2]!],
];
const scalar = async (sql: string, params: unknown[] = []) =>
  (await pool.query(sql, params)).rows[0]?.ok;
try {
  for (const flag of ['COLLECTION_LIVE', 'PAYOUT_LIVE', 'SCHEDULED_PAYOUTS'])
    assert.equal(process.env[flag], 'false', flag);
  assert.equal(process.env.PIYRE_MODE, 'sandbox');
  const roles = await pool.query(
    'SELECT rolname,rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=ANY($1)',
    [actors],
  );
  assert.equal(roles.rowCount, actors.length);
  for (const { rolname, ...attributes } of roles.rows)
    assert.ok(
      Object.values(attributes).every((value) => value === false),
      rolname,
    );
  for (const a of services)
    for (const b of services)
      if (a !== b)
        assert.equal(await scalar("SELECT pg_has_role($1,$2,'MEMBER') AS ok", [a, b]), false);
  for (const role of actors) {
    for (const table of privateTables)
      assert.equal(
        await scalar(
          "SELECT has_any_column_privilege($1,$2,'SELECT,INSERT,UPDATE,REFERENCES') OR has_table_privilege($1,$2,'DELETE,TRUNCATE,TRIGGER') AS ok",
          [role, table],
        ),
        false,
        role + ' ' + table,
      );
    for (const command of privateCommands)
      assert.equal(
        await scalar("SELECT has_function_privilege($1,$2,'EXECUTE') AS ok", [role, command]),
        false,
        role + ' ' + command,
      );
    for (const [command, allowed] of exclusive)
      assert.equal(
        await scalar("SELECT has_function_privilege($1,$2,'EXECUTE') AS ok", [role, command]),
        role === allowed,
        role + ' ' + command,
      );
  }
  for (const command of [...privateCommands, ...exclusive.map(([command]) => command!)])
    assert.equal(
      await scalar(
        "SELECT EXISTS(SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE p.oid=$1::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE') AS ok",
        [command],
      ),
      false,
      command,
    );
  const unsecured = await pool.query(
    "SELECT tablename FROM pg_tables WHERE schemaname IN ('piyre','piyre_authz') AND NOT rowsecurity",
  );
  assert.deepEqual(unsecured.rows.map((row) => row.tablename).sort(), []);
  assert.equal(
    await scalar(
      "SELECT NOT EXISTS(SELECT 1 FROM piyre.payout_attempts a JOIN piyre.tenants t ON t.id=a.tenant_id WHERE t.name='financial auth fixture') AS ok",
    ),
    true,
  );
  console.log(
    'PASS F03.06: financial ACLs, service segregation, no public execute, RLS catalog, live flags and zero dispatch',
  );
} finally {
  await pool.end();
}
