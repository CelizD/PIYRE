import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { sandboxDatabaseUrl } from './migrations';

const target = sandboxDatabaseUrl();
const admin = new pg.Pool({ connectionString: target, max: 2 });
const clients: pg.Client[] = [];
const roles: string[] = [];
const suffix = randomBytes(6).toString('hex');
type Lease = {
  tenant_id: string;
  event_id: string;
  event_type: string;
  lease_token: string;
  attempts: number;
};
const insert = async (sql: string, values: unknown[] = []) =>
  (await admin.query<{ id: string }>(sql + ' RETURNING id', values)).rows[0]!.id;
async function login(label: string, group: string, id?: string) {
  const name = 'piyre_jobs_' + label + '_' + suffix;
  const secret = randomBytes(24).toString('hex');
  await admin.query(
    `CREATE ROLE "${name}" LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${secret}'`,
  );
  roles.push(name);
  await admin.query(`GRANT ${group} TO "${name}"`);
  if (id)
    await admin.query(
      'INSERT INTO piyre_authz.principals(login_oid,login_name,user_id) SELECT oid,rolname,$2 FROM pg_roles WHERE rolname=$1',
      [name, id],
    );
  const url = new URL(target);
  url.username = name;
  url.password = secret;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  clients.push(client);
  const identity = await client.query(
    'SELECT session_user AS name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname=session_user',
  );
  assert.equal(identity.rows[0].name, name);
  assert.equal(identity.rows[0].rolsuper, false);
  assert.equal(identity.rows[0].rolbypassrls, false);
  return client;
}
const claim = async (client: pg.Client) =>
  (await client.query<Lease>('SELECT * FROM piyre_commands.claim_event()')).rows[0];
const deliver = async (client: pg.Client, event: Lease) =>
  (
    await client.query<{ ok: boolean }>(
      'SELECT piyre_commands.deliver_sandbox_event($1,$2,$3) AS ok',
      [event.tenant_id, event.event_id, event.lease_token],
    )
  ).rows[0]!.ok;
const fail = async (client: pg.Client, event: Lease) =>
  (
    await client.query<{ ok: boolean }>(
      "SELECT piyre_commands.fail_event($1,$2,$3,'TRANSIENT') AS ok",
      [event.tenant_id, event.event_id, event.lease_token],
    )
  ).rows[0]!.ok;
const deny = async (task: Promise<unknown>, code = '42501') =>
  assert.rejects(
    task,
    (e: unknown) => typeof e === 'object' && e !== null && 'code' in e && e.code === code,
  );
const scalar = async (sql: string, params: unknown[]) =>
  (await admin.query(sql, params)).rows[0]?.n;
try {
  const worker = await login('worker', 'piyre_event_worker');
  const second = await login('second', 'piyre_event_worker');
  const expiry = await login('expiry', 'piyre_reservation_worker');
  // Prior CI fixtures may have emitted events; consume only the sandbox inbox effect.
  for (let n = 0; n < 100; n++) {
    const old = await claim(worker);
    if (!old) break;
    assert.equal(await deliver(worker, old), true);
  }
  const t = await insert("INSERT INTO piyre.tenants(name,status) VALUES('jobs test','ACTIVE')");
  const b = await insert(
    "INSERT INTO piyre.branches(tenant_id,name,status) VALUES($1,'jobs','ACTIVE')",
    [t],
  );
  const user = await insert('INSERT INTO piyre.users(auth_subject) VALUES($1)', ['jobs-' + suffix]);
  await admin.query(
    "INSERT INTO piyre.merchant_onboarding(tenant_id,applicant_id,registration_key,display_name,status) VALUES($1,$2,gen_random_uuid(),'jobs test','APPROVED')",
    [t, user],
  );
  const buyer = await login('buyer', 'piyre_actor', user);
  const p = await insert(
    "INSERT INTO piyre.products(tenant_id,name,status) VALUES($1,'jobs','PUBLISHED')",
    [t],
  );
  const v = await insert(
    "INSERT INTO piyre.variants(tenant_id,product_id,sku) VALUES($1,$2,'jobs')",
    [t, p],
  );
  await admin.query(
    'INSERT INTO piyre.stock_balances(tenant_id,branch_id,variant_id,on_hand) VALUES($1,$2,$3,5)',
    [t, b, v],
  );
  const s = await insert(
    "INSERT INTO piyre.pickup_slots(tenant_id,branch_id,start_at,end_at,capacity) VALUES($1,$2,now()+interval '1 hour',now()+interval '2 hours',5)",
    [t, b],
  );
  const reserve = async (key: string) =>
    (
      await buyer.query<{ id: string }>('SELECT piyre_commands.reserve($1,$2,$3,$4,$5,$6) AS id', [
        t,
        b,
        s,
        key,
        [v],
        [1],
      ])
    ).rows[0]!.id;
  await buyer.query('BEGIN');
  await reserve(randomUUID());
  await buyer.query('ROLLBACK');
  assert.equal(
    await scalar('SELECT count(*)::int AS n FROM piyre.outbox WHERE tenant_id=$1', [t]),
    0,
  );
  assert.equal(
    await scalar('SELECT count(*)::int AS n FROM piyre.audit_events WHERE tenant_id=$1', [t]),
    0,
  );
  const key = randomUUID();
  const r = await reserve(key);
  assert.equal(await reserve(key), r);
  assert.equal(
    await scalar('SELECT count(*)::int AS n FROM piyre.outbox WHERE tenant_id=$1', [t]),
    1,
  );
  assert.equal(
    await scalar(
      'SELECT count(*)::int AS n FROM piyre.audit_events WHERE tenant_id=$1 AND actor_id=$2 AND correlation_id=$3',
      [t, user, key],
    ),
    1,
  );
  const first = await claim(worker);
  assert.ok(first);
  assert.equal(first.tenant_id, t);
  assert.equal(first.event_type, 'reservation.active');
  assert.equal(await claim(second), undefined);
  assert.equal(await deliver(second, first), false);
  // Crash after commit and before publication: reclaim after lease expires.
  await admin.query(
    "UPDATE piyre.outbox SET lease_until=now()-interval '1 second' WHERE tenant_id=$1 AND id=$2",
    [t, first.event_id],
  );
  const reclaimed = await claim(second);
  assert.ok(reclaimed);
  assert.equal(reclaimed.event_id, first.event_id);
  assert.notEqual(reclaimed.lease_token, first.lease_token);
  assert.equal(reclaimed.attempts, 2);
  assert.equal(await deliver(worker, first), false);
  assert.equal(await fail(worker, first), false);
  await second.query('BEGIN');
  assert.equal(await deliver(second, reclaimed), true);
  await second.query('ROLLBACK');
  assert.equal(
    await scalar('SELECT count(*)::int AS n FROM piyre.inbox WHERE tenant_id=$1 AND event_id=$2', [
      t,
      first.event_id,
    ]),
    0,
  );
  assert.equal(await deliver(second, reclaimed), true);
  assert.equal(await deliver(second, reclaimed), false);
  assert.equal(
    await scalar('SELECT count(*)::int AS n FROM piyre.inbox WHERE tenant_id=$1 AND event_id=$2', [
      t,
      first.event_id,
    ]),
    1,
  );
  console.log(
    'PASS durable outbox: rollback, committed event, crash recovery, fenced lease, atomic inbox and dedupe',
  );
  // Expiration worker is separate from delivery worker; no direct table grants.
  await deny(worker.query('SELECT piyre_commands.expire_next_reservation()'));
  await deny(buyer.query('SELECT * FROM piyre_commands.claim_event()'));
  await deny(worker.query('SELECT * FROM piyre.outbox'));
  await deny(buyer.query('SELECT * FROM piyre.audit_events'));
  await admin.query(
    "UPDATE piyre.inventory_reservations SET expires_at=now()-interval '1 second' WHERE tenant_id=$1 AND id=$2",
    [t, r],
  );
  const expired = await expiry.query<{ id: string }>(
    'SELECT piyre_commands.expire_next_reservation() AS id',
  );
  assert.equal(expired.rows[0]!.id, r);
  assert.equal(
    await scalar(
      "SELECT count(*)::int AS n FROM piyre.audit_events WHERE tenant_id=$1 AND action='reservation.expired' AND correlation_id=$2",
      [t, key],
    ),
    1,
  );
  const failed = await claim(worker);
  assert.ok(failed);
  assert.equal(failed.event_type, 'reservation.expired');
  let lease = failed;
  for (let i = 1; i <= 5; i++) {
    assert.equal(lease.attempts, i);
    assert.equal(await fail(worker, lease), true);
    assert.equal(await fail(worker, lease), false);
    if (i < 5) {
      assert.equal(await claim(worker), undefined);
      await admin.query(
        "UPDATE piyre.outbox SET available_at=now()-interval '1 second' WHERE tenant_id=$1 AND id=$2",
        [t, lease.event_id],
      );
      const next = await claim(worker);
      assert.ok(next);
      lease = next;
    }
  }
  const dead = await worker.query(
    'SELECT id,attempts FROM piyre.dead_letter_events WHERE tenant_id=$1 AND id=$2',
    [t, lease.event_id],
  );
  assert.equal(dead.rowCount, 1);
  assert.equal(dead.rows[0].attempts, 5);
  assert.equal(await claim(worker), undefined);
  await deny(
    admin.query("UPDATE piyre.audit_events SET action='tampered' WHERE tenant_id=$1", [t]),
    '55000',
  );
  await deny(admin.query('DELETE FROM piyre.audit_events WHERE tenant_id=$1', [t]), '55000');
  console.log(
    'PASS jobs: role separation, expiry, bounded retries and backoff, DLQ, immutable correlated audit',
  );
} finally {
  await Promise.all(clients.map((c) => c.end()));
  for (const role of roles) {
    await admin.query('DELETE FROM piyre_authz.principals WHERE login_name=$1', [role]);
    await admin.query(`DROP ROLE "${role}"`);
  }
  await admin.end();
}
