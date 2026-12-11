import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { sandboxDatabaseUrl } from './migrations';
const target = sandboxDatabaseUrl();
const admin = new pg.Pool({ connectionString: target, max: 2 });
const pools: pg.Pool[] = [];
const roles: string[] = [];
const suffix = randomBytes(6).toString('hex');
const insert = async (sql: string, values: unknown[] = []) =>
  (await admin.query<{ id: string }>(sql + ' RETURNING id', values)).rows[0]!.id;
async function login(label: string, group: string, id?: string) {
  const name = 'piyre_concurrency_' + label + '_' + suffix;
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
  const pool = new pg.Pool({ connectionString: url.toString(), max: 20 });
  pools.push(pool);
  const { rows } = await pool.query(
    'SELECT session_user AS name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname=session_user',
  );
  assert.equal(rows[0].name, name);
  assert.equal(rows[0].rolsuper, false);
  assert.equal(rows[0].rolbypassrls, false);
  return pool;
}
const errorCode = (error: unknown) =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
async function reject(task: Promise<unknown>, code: string) {
  await assert.rejects(task, (err: unknown) => errorCode(err) === code);
}
try {
  const t = await insert(
    "INSERT INTO piyre.tenants(name,status) VALUES('concurrency test','ACTIVE')",
  );
  const b = await insert(
    "INSERT INTO piyre.branches(tenant_id,name,status) VALUES($1,'test','ACTIVE')",
    [t],
  );
  const otherB = await insert(
    "INSERT INTO piyre.branches(tenant_id,name,status) VALUES($1,'another','ACTIVE')",
    [t],
  );
  const p = await insert(
    "INSERT INTO piyre.products(tenant_id,name,status) VALUES($1,'test','PUBLISHED')",
    [t],
  );
  const user = await insert('INSERT INTO piyre.users(auth_subject) VALUES($1)', [
    'concurrency-' + suffix,
  ]);
  const other = await insert('INSERT INTO piyre.users(auth_subject) VALUES($1)', [
    'other-' + suffix,
  ]);
  await admin.query(
    "INSERT INTO piyre.merchant_onboarding(tenant_id,applicant_id,registration_key,display_name,status) VALUES($1,$2,gen_random_uuid(),'concurrency test','APPROVED')",
    [t, user],
  );
  const buyer = await login('buyer', 'piyre_actor', user);
  const stranger = await login('stranger', 'piyre_actor', other);
  const worker = await login('worker', 'piyre_reservation_worker');
  const variant = async (sku: string, stock: number) => {
    const id = await insert(
      'INSERT INTO piyre.variants(tenant_id,product_id,sku) VALUES($1,$2,$3)',
      [t, p, sku],
    );
    await admin.query(
      'INSERT INTO piyre.stock_balances(tenant_id,branch_id,variant_id,on_hand) VALUES($1,$2,$3,$4)',
      [t, b, id, stock],
    );
    return id;
  };
  let hour = 1;
  const slot = async (cap: number) => {
    const h = hour++;
    return insert(
      "INSERT INTO piyre.pickup_slots(tenant_id,branch_id,start_at,end_at,capacity) VALUES($1,$2,now()+$3*interval '1 hour',now()+($3+1)*interval '1 hour',$4)",
      [t, b, h, cap],
    );
  };
  const reserve = async (
    s: string,
    vs: string[],
    qs: number[],
    key = randomUUID(),
    br = b,
    pool = buyer,
  ) =>
    (
      await pool.query<{ id: string }>('SELECT piyre_commands.reserve($1,$2,$3,$4,$5,$6) AS id', [
        t,
        br,
        s,
        key,
        vs,
        qs,
      ])
    ).rows[0]!.id;
  const release = async (r: string, pool = buyer, version = 1) =>
    (
      await pool.query<{ status: string }>(
        'SELECT piyre_commands.release_own_reservation($1,$2,$3,$4) AS status',
        [t, b, r, version],
      )
    ).rows[0]!.status;
  const expire = async (r: string) =>
    (
      await worker.query<{ status: string }>(
        'SELECT piyre_commands.expire_reservation($1,$2,$3,1) AS status',
        [t, b, r],
      )
    ).rows[0]!.status;
  const balance = async (v: string) => {
    const { rows } = await admin.query(
      'SELECT on_hand,reserved,version FROM piyre.stock_balances WHERE (tenant_id,branch_id,variant_id)=($1,$2,$3)',
      [t, b, v],
    );
    return rows[0];
  };
  const capacity = async (s: string) => {
    const { rows } = await admin.query(
      'SELECT capacity,reserved,booked FROM piyre.pickup_slots WHERE (tenant_id,branch_id,id)=($1,$2,$3)',
      [t, b, s],
    );
    return rows[0];
  };
  async function race(s: string, v: string) {
    const results = await Promise.allSettled(
      Array.from({ length: 50 }, () => reserve(s, [v], [1])),
    );
    const successes = results.filter(
      (r): r is PromiseFulfilledResult<string> => r.status === 'fulfilled',
    );
    assert.equal(successes.length, 1);
    for (const r of results)
      if (r.status === 'rejected') assert.equal(errorCode(r.reason), 'P0001');
    return successes[0]!.value;
  }
  const last = await variant('last', 1);
  const manySlots = await slot(50);
  const r1 = await race(manySlots, last);
  assert.deepEqual(await balance(last), {
    on_hand: 1,
    reserved: 1,
    version: '2',
  });
  assert.deepEqual(await capacity(manySlots), {
    capacity: 50,
    reserved: 1,
    booked: 0,
  });
  console.log('PASS AT-001: 50 parallel last-unit requests, exactly 1 success');
  const many = await variant('many', 50);
  const lastSlot = await slot(1);
  const r2 = await race(lastSlot, many);
  assert.deepEqual(await balance(many), {
    on_hand: 50,
    reserved: 1,
    version: '2',
  });
  assert.deepEqual(await capacity(lastSlot), {
    capacity: 1,
    reserved: 1,
    booked: 0,
  });
  console.log(
    'PASS AT-002: 50 parallel last-slot requests, exactly 1 success; failed stock updates rolled back',
  );
  await reject(release(r1, stranger), '42501');
  await reject(release(r1, buyer, 99), '40001');
  await reject(expire(r1), 'P0001');
  await reject(
    buyer.query('SELECT piyre_commands.consume_reservation($1,$2,$3,1)', [t, b, r1]),
    '42501',
  );
  await reject(
    buyer.query('UPDATE piyre.stock_balances SET reserved=0 WHERE tenant_id=$1', [t]),
    '42501',
  );
  await admin.query(
    "UPDATE piyre.inventory_reservations SET expires_at=now()-interval '1 second' WHERE (tenant_id,branch_id,id)=($1,$2,$3)",
    [t, b, r1],
  );
  const terminal = await Promise.all([release(r1), expire(r1), release(r1), expire(r1)]);
  assert.ok(terminal.every((x) => x === terminal[0]));
  assert.ok(['EXPIRED', 'RELEASED'].includes(terminal[0]!));
  assert.deepEqual(await balance(last), {
    on_hand: 1,
    reserved: 0,
    version: '3',
  });
  assert.deepEqual(await capacity(manySlots), {
    capacity: 50,
    reserved: 0,
    booked: 0,
  });
  const movement = await admin.query(
    'SELECT count(*)::int AS n FROM piyre.stock_movements WHERE tenant_id=$1 AND source_ref=$2',
    [t, r1 + ':TERMINAL'],
  );
  assert.equal(movement.rows[0].n, 1);
  console.log('PASS AT-003: release/expiry race and replays, exactly one terminal movement');
  const va = await variant('multi_a', 10);
  const vb = await variant('multi_b', 10);
  const s = await slot(10);
  const key = randomUUID();
  const same = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      i % 2 ? reserve(s, [va, vb], [2, 3], key) : reserve(s, [vb, va], [3, 2], key),
    ),
  );
  assert.equal(new Set(same).size, 1);
  assert.equal((await balance(va)).reserved, 2);
  assert.equal((await balance(vb)).reserved, 3);
  assert.equal((await capacity(s)).reserved, 1);
  await reject(reserve(s, [va, vb], [3, 3], key), '23505');
  await reject(reserve(s, [va], [1], key, otherB), '23505');
  await reject(reserve(s, [va, va], [1, 1]), '22023');
  await reject(reserve(s, [va], [0]), '22023');
  await reject(reserve(s, [va], [1], randomUUID(), otherB), 'P0001');
  const ordered = [va, vb].sort();
  const before = await balance(ordered[0]!);
  await reject(reserve(s, ordered, [1, 100]), 'P0001');
  assert.deepEqual(await balance(ordered[0]!), before);
  console.log(
    'PASS idempotency: 20 replays, canonical order, mismatch and atomic multi-line rollback',
  );
  const consumed = await admin.query(
    'SELECT piyre_commands.consume_reservation($1,$2,$3,1) AS status',
    [t, b, r2],
  );
  assert.equal(consumed.rows[0].status, 'CONSUMED');
  assert.equal(await release(r2), 'CONSUMED');
  assert.deepEqual(await balance(many), {
    on_hand: 49,
    reserved: 0,
    version: '3',
  });
  assert.deepEqual(await capacity(lastSlot), {
    capacity: 1,
    reserved: 0,
    booked: 1,
  });
  const noBad = await admin.query(
    'SELECT count(*)::int AS n FROM piyre.stock_balances WHERE reserved<0 OR on_hand<reserved',
  );
  assert.equal(noBad.rows[0].n, 0);
  console.log('PASS internal consumption: stock and booked capacity once, no negative stock');
} finally {
  await Promise.all(pools.map((p) => p.end()));
  for (const role of roles) {
    await admin.query('DELETE FROM piyre_authz.principals WHERE login_name=$1', [role]);
    await admin.query(`DROP ROLE "${role}"`);
  }
  await admin.end();
}
