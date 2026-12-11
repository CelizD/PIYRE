import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { sandboxDatabaseUrl } from './migrations';
const target = sandboxDatabaseUrl();
const pool = new pg.Pool({ connectionString: target, max: 1 });
const admin = await pool.connect();
const roles: string[] = [];
const clients: pg.Client[] = [];
const suffix = randomBytes(6).toString('hex');

async function createActor(label: string, userId: string | null, group = 'piyre_actor') {
  // Role names and passwords are generated locally; no user input and no secret logging.
  const role = 'piyre_test_' + label + '_' + suffix;
  const password = randomBytes(24).toString('hex');
  await admin.query(
    `CREATE ROLE "${role}" LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
  );
  roles.push(role);
  await admin.query(`GRANT ${group} TO "${role}"`);
  if (userId)
    await admin.query(
      'INSERT INTO piyre_authz.principals(login_oid,login_name,user_id) SELECT oid,rolname,$2 FROM pg_roles WHERE rolname=$1',
      [role, userId],
    );
  const url = new URL(target);
  url.username = role;
  url.password = password;
  const c = new pg.Client({ connectionString: url.toString() });
  await c.connect();
  clients.push(c);
  const identity = await c.query(
    'SELECT session_user AS name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname=session_user',
  );
  assert.equal(identity.rows[0].name, role);
  assert.equal(identity.rows[0].rolsuper, false);
  assert.equal(identity.rows[0].rolbypassrls, false);
  return c;
}
const insert = async (sql: string, values: unknown[] = []) =>
  (await admin.query<{ id: string }>(sql + ' RETURNING id', values)).rows[0]!.id;
const deny = async (c: pg.Client, sql: string, values: unknown[] = []) =>
  assert.rejects(
    c.query(sql, values),
    (err: unknown) =>
      typeof err === 'object' && err !== null && 'code' in err && err.code === '42501',
  );
const count = async (c: pg.Client, sql: string, values: unknown[] = [], expected = 0) =>
  assert.equal((await c.query(sql, values)).rowCount, expected, sql);

try {
  const a = await insert("INSERT INTO piyre.tenants(name,status) VALUES('AT010 A','ACTIVE')");
  const b = await insert("INSERT INTO piyre.tenants(name,status) VALUES('AT010 B','ACTIVE')");
  const a1 = await insert(
    "INSERT INTO piyre.branches(tenant_id,name,status) VALUES($1,'A1','ACTIVE')",
    [a],
  );
  const a2 = await insert(
    "INSERT INTO piyre.branches(tenant_id,name,status) VALUES($1,'A2','ACTIVE')",
    [a],
  );
  const b1 = await insert(
    "INSERT INTO piyre.branches(tenant_id,name,status) VALUES($1,'B1','ACTIVE')",
    [b],
  );
  const user = async (label: string) =>
    insert('INSERT INTO piyre.users(auth_subject) VALUES($1)', [label + suffix]);
  const ownerId = await user('owner');
  const managerId = await user('manager');
  const prepId = await user('prep');
  const financeId = await user('finance');
  const buyerId = await user('buyer');
  const otherId = await user('other');
  const revokedId = await user('revoked');
  for (const [tenant, id, role, status] of [
    [a, ownerId, 'OWNER', 'ACTIVE'],
    [a, managerId, 'MANAGER', 'ACTIVE'],
    [a, prepId, 'PREPARER', 'ACTIVE'],
    [a, financeId, 'FINANCE_VIEW', 'ACTIVE'],
    [b, otherId, 'OWNER', 'ACTIVE'],
    [a, revokedId, 'MANAGER', 'REVOKED'],
  ])
    await admin.query(
      'INSERT INTO piyre.memberships(tenant_id,user_id,role,status) VALUES($1,$2,$3,$4)',
      [tenant, id, role, status],
    );
  for (const [id, role] of [
    [managerId, 'MANAGER'],
    [prepId, 'PREPARER'],
    [revokedId, 'MANAGER'],
  ])
    await admin.query(
      'INSERT INTO piyre.branch_grants(tenant_id,branch_id,user_id,role) VALUES($1,$2,$3,$4)',
      [a, a1, id, role],
    );
  await admin.query(
    "INSERT INTO piyre.merchant_onboarding(tenant_id,applicant_id,registration_key,display_name,status) VALUES($1,$2,gen_random_uuid(),'AT010 A','APPROVED')",
    [a, ownerId],
  );
  const pa = await insert("INSERT INTO piyre.products(tenant_id,name) VALUES($1,'draft A')", [a]);
  const pb = await insert("INSERT INTO piyre.products(tenant_id,name) VALUES($1,'draft B')", [b]);
  const published = await insert(
    "INSERT INTO piyre.products(tenant_id,name,status) VALUES($1,'published','PUBLISHED')",
    [a],
  );
  await insert("INSERT INTO piyre.variants(tenant_id,product_id,sku) VALUES($1,$2,'published')", [
    a,
    published,
  ]);
  const va = await insert(
    "INSERT INTO piyre.variants(tenant_id,product_id,sku) VALUES($1,$2,'a')",
    [a, pa],
  );
  const vb = await insert(
    "INSERT INTO piyre.variants(tenant_id,product_id,sku) VALUES($1,$2,'b')",
    [b, pb],
  );
  for (const [t, br, v] of [
    [a, a1, va],
    [a, a2, va],
    [b, b1, vb],
  ])
    await admin.query(
      'INSERT INTO piyre.stock_balances(tenant_id,branch_id,variant_id,on_hand) VALUES($1,$2,$3,5)',
      [t, br, v],
    );
  const makeOrder = async (t: string, br: string, buyer: string, code: string) => {
    const cart = await insert(
      "INSERT INTO piyre.carts(tenant_id,branch_id,customer_id,currency) VALUES($1,$2,$3,'MXN')",
      [t, br, buyer],
    );
    const q = await insert(
      "INSERT INTO piyre.quotes(tenant_id,branch_id,cart_id,version,expires_at,total_minor,currency) VALUES($1,$2,$3,1,now()+interval '1 hour',100,'MXN')",
      [t, br, cart],
    );
    return insert(
      "INSERT INTO piyre.orders(tenant_id,branch_id,quote_id,customer_id,public_code,total_minor,currency) VALUES($1,$2,$3,$4,$5,100,'MXN')",
      [t, br, q, buyer, code],
    );
  };
  const o1 = await makeOrder(a, a1, buyerId, 'A1');
  const o2 = await makeOrder(a, a2, otherId, 'A2');
  const o3 = await makeOrder(b, b1, buyerId, 'B1');
  await admin.query(
    "INSERT INTO piyre.ledger_accounts(tenant_id,code,currency) VALUES($1,'TEST','MXN'),($2,'TEST','MXN')",
    [a, b],
  );
  const owner = await createActor('owner', ownerId);
  const manager = await createActor('manager', managerId);
  const prep = await createActor('prep', prepId);
  const finance = await createActor('finance', financeId);
  const buyer = await createActor('buyer', buyerId);
  const other = await createActor('other', otherId);
  const revoked = await createActor('revoked', revokedId);
  const unmapped = await createActor('unmapped', null);
  const anon = await createActor('anon', null, 'piyre_catalog_reader');

  // Real logins: own CRUD succeeds, cross-tenant CRUD is denied or returns zero rows.
  await count(owner, 'SELECT id FROM piyre.products WHERE id=$1', [pa], 1);
  await count(owner, 'SELECT id FROM piyre.products WHERE id=$1', [pb]);
  await deny(owner, "INSERT INTO piyre.products(tenant_id,name) VALUES($1,'cross')", [b]);
  await count(owner, "UPDATE piyre.products SET name='cross' WHERE id=$1 RETURNING id", [pb]);
  await count(owner, 'DELETE FROM piyre.products WHERE id=$1 RETURNING id', [pb]);
  const newProd = await owner.query<{ id: string }>(
    "INSERT INTO piyre.products(tenant_id,name) VALUES($1,'own draft') RETURNING id",
    [a],
  );
  const newId = newProd.rows[0]!.id;
  await count(
    owner,
    "UPDATE piyre.products SET name='own updated' WHERE id=$1 RETURNING id",
    [newId],
    1,
  );
  await count(owner, 'DELETE FROM piyre.products WHERE id=$1 RETURNING id', [newId], 1);
  await count(other, 'SELECT id FROM piyre.products WHERE id=$1', [pb], 1);
  await count(other, 'SELECT id FROM piyre.products WHERE id=$1', [pa]);
  await deny(owner, 'UPDATE piyre.products SET tenant_id=$1 WHERE id=$2', [b, pa]);
  await deny(manager, "INSERT INTO piyre.products(tenant_id,name) VALUES($1,'no')", [a]);
  await count(manager, 'SELECT variant_id FROM piyre.stock_balances WHERE tenant_id=$1', [a], 1);
  await count(manager, 'SELECT variant_id FROM piyre.stock_balances WHERE branch_id=$1', [a2]);
  await count(manager, 'SELECT variant_id FROM piyre.stock_balances WHERE tenant_id=$1', [b]);
  await deny(manager, 'UPDATE piyre.stock_balances SET reserved=1 WHERE branch_id=$1', [a1]);
  await count(revoked, 'SELECT variant_id FROM piyre.stock_balances WHERE tenant_id=$1', [a]);
  await count(unmapped, 'SELECT id FROM piyre.products WHERE tenant_id=$1', [a]);
  await unmapped.query("SELECT set_config('piyre.actor_id',$1,false)", [ownerId]);
  await count(unmapped, 'SELECT id FROM piyre.products WHERE tenant_id=$1', [a]);
  await deny(unmapped, 'SELECT * FROM piyre_authz.principals');
  await deny(owner, "UPDATE piyre.memberships SET role='OWNER' WHERE user_id=$1", [managerId]);
  await count(prep, 'SELECT id FROM piyre.orders WHERE id=$1', [o1], 1);
  await count(prep, 'SELECT id FROM piyre.orders WHERE id=$1', [o2]);
  await count(prep, 'SELECT id FROM piyre.orders WHERE id=$1', [o3]);
  await deny(prep, 'SELECT total_minor FROM piyre.orders');
  await deny(prep, 'SELECT customer_id FROM piyre.orders');
  await deny(prep, "UPDATE piyre.orders SET state='READY' WHERE id=$1", [o1]);
  await count(prep, 'SELECT id FROM piyre.order_amounts WHERE id=$1', [o1]);
  await count(finance, 'SELECT id FROM piyre.order_amounts WHERE tenant_id=$1', [a], 2);
  await count(finance, 'SELECT id FROM piyre.order_amounts WHERE tenant_id=$1', [b]);
  await count(finance, 'SELECT id FROM piyre.ledger_accounts WHERE tenant_id=$1', [a], 1);
  await count(finance, 'SELECT id FROM piyre.ledger_accounts WHERE tenant_id=$1', [b]);
  await count(prep, 'SELECT id FROM piyre.ledger_accounts WHERE tenant_id=$1', [a]);
  await deny(
    finance,
    "INSERT INTO piyre.ledger_accounts(tenant_id,code,currency) VALUES($1,'NO','MXN')",
    [a],
  );
  await deny(finance, 'SELECT * FROM piyre.pickup_tokens');
  await deny(finance, 'SELECT provider_ref FROM piyre.payment_attempts');
  await count(buyer, 'SELECT id FROM piyre.orders WHERE id=$1', [o1], 1);
  await count(buyer, 'SELECT id FROM piyre.orders WHERE id=$1', [o2]);
  await count(buyer, 'SELECT id FROM piyre.orders WHERE id=$1', [o3], 1);
  await count(buyer, 'SELECT id FROM piyre.order_amounts WHERE id=$1', [o1], 1);
  await count(
    admin,
    'SELECT product_id FROM piyre.published_catalog WHERE product_id=$1',
    [published],
    1,
  );
  await count(admin, 'SELECT product_id FROM piyre.published_catalog WHERE product_id=$1', [pa]);
  await deny(anon, 'SELECT * FROM piyre.published_catalog');
  await deny(anon, 'SELECT * FROM piyre.discovery_rows');
  await deny(anon, 'SELECT * FROM piyre.products');
  await deny(anon, 'SELECT * FROM piyre.order_amounts');
  for (const [t, actor] of [
    [a, ownerId],
    [b, otherId],
  ]) {
    await admin.query(
      `INSERT INTO piyre.payout_policies(tenant_id,version,currency,scope,minimum_minor,maximum_minor,daily_limit_minor,fee_rule,hold_rule,max_holding_duration,schedule,cutoff,effective_at,approval_ref)
      VALUES($1,1,'MXN','SANDBOX',1,100000,200000,'{}','{}','1 day','{}','12:00',now(),'synthetic')`,
      [t],
    );
    const profile = await insert(
      `INSERT INTO piyre.merchant_payment_profiles(tenant_id,currency,legal_entity_ref,provider,environment,provider_account_ref,verification_status,policy_version)
      VALUES($1,'MXN','test','fake','sandbox',$2,'VERIFIED',1)`,
      [t, t],
    );
    await admin.query(
      "INSERT INTO piyre.balance_projection(tenant_id,profile_id,currency) VALUES($1,$2,'MXN')",
      [t, profile],
    );
    const dest = await insert(
      `INSERT INTO piyre.payout_destinations(tenant_id,profile_id,currency,version,provider_destination_ref,bank_label,last4,ownership_status,status)
      VALUES($1,$2,'MXN',1,'opaque','Synthetic','1234','PENDING','PENDING')`,
      [t, profile],
    );
    await admin.query(
      `INSERT INTO piyre.payout_requests(tenant_id,profile_id,currency,destination_id,destination_version,policy_version,amount_minor,fee_minor,debit_minor,net_minor,mode,status,idempotency_key,request_hash,requested_by,authorized_at,due_at)
      VALUES($1,$2,'MXN',$3,1,1,100,5,105,100,'MANUAL','REQUESTED','synthetic',repeat('a',64),$4,now(),now())`,
      [t, profile, dest, actor],
    );
  }
  for (const c of [owner, finance]) {
    await count(c, 'SELECT profile_id FROM piyre.balance_projection WHERE tenant_id=$1', [a], 1);
    await count(c, 'SELECT profile_id FROM piyre.balance_projection WHERE tenant_id=$1', [b]);
    await count(c, 'SELECT last4 FROM piyre.payout_destinations WHERE tenant_id=$1', [a], 1);
    await count(c, 'SELECT last4 FROM piyre.payout_destinations WHERE tenant_id=$1', [b]);
    await count(c, 'SELECT amount_minor FROM piyre.payout_requests WHERE tenant_id=$1', [a], 1);
    await deny(c, 'SELECT provider_destination_ref FROM piyre.payout_destinations');
    await deny(c, 'SELECT provider_account_ref FROM piyre.merchant_payment_profiles');
    await deny(c, 'SELECT provider_ref FROM piyre.payout_requests');
    await deny(c, 'UPDATE piyre.balance_projection SET available_minor=100');
    await deny(c, "UPDATE piyre.payout_requests SET status='PAID'");
    await deny(c, 'DELETE FROM piyre.payout_requests');
    await deny(c, 'SELECT * FROM piyre.balance_rebuild');
  }
  for (const c of [prep, manager, buyer, revoked, unmapped, other]) {
    await count(c, 'SELECT profile_id FROM piyre.balance_projection WHERE tenant_id=$1', [a]);
    await count(c, 'SELECT amount_minor FROM piyre.payout_requests WHERE tenant_id=$1', [a]);
    await deny(c, "UPDATE piyre.payout_requests SET status='RESERVED'");
  }
  await deny(anon, 'SELECT * FROM piyre.balance_projection');
  await deny(finance, 'SELECT * FROM piyre.payout_attempts');
  await deny(finance, 'SELECT * FROM piyre.payout_events');
  console.log(
    'PASS AT-032 database boundary: masked destinations, finance-only scoped reads, no direct writes or sensitive refs',
  );
  await admin.query("UPDATE piyre.users SET status='SUSPENDED' WHERE id=$1", [ownerId]);
  await count(owner, 'SELECT id FROM piyre.products WHERE tenant_id=$1', [a]);
  await deny(owner, "INSERT INTO piyre.products(tenant_id,name) VALUES($1,'suspended')", [a]);
  const coverage = await admin.query(
    "SELECT count(*)::int AS total,count(*) FILTER(WHERE rowsecurity)::int AS secured FROM pg_tables WHERE schemaname='piyre'",
  );
  assert.equal(coverage.rows[0].total, 76);
  assert.equal(coverage.rows[0].secured, 76);
  console.log(
    'PASS AT-010 database boundary: real login roles; tenant/branch CRUD, identity spoof, revoked/suspended, customer, finance, public view, RLS 76/76',
  );
} finally {
  await Promise.all(clients.map((c) => c.end()));
  for (const role of roles) {
    await admin.query('DELETE FROM piyre_authz.principals WHERE login_name=$1', [role]);
    await admin.query(`DROP ROLE "${role}"`);
  }
  admin.release();
  await pool.end();
}
