import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import pg from 'pg';
import { sandboxDatabaseUrl } from './migrations';

const sourceUrl = sandboxDatabaseUrl();
assert.equal(new URL(sourceUrl).pathname, '/piyre_sandbox');
const targetUrl = new URL(sourceUrl);
targetUrl.pathname = '/piyre_sandbox_restore';
const source = new pg.Client({ connectionString: sourceUrl });
const target = new pg.Client({ connectionString: targetUrl.toString() });
const evidence = 'artifacts/f02/';
const fingerprint = async (c: pg.Client, table: string) => {
  assert.match(table, /^[a-z_]+$/);
  const rows = await c.query<{ data: string }>(
    `SELECT row_to_json(x)::text AS data FROM piyre.${table} x ORDER BY row_to_json(x)::text COLLATE "C"`,
  );
  const hash = createHash('sha256');
  for (const row of rows.rows) hash.update(row.data + '\n');
  return { table, count: rows.rowCount, digest: hash.digest('hex') };
};
const catalog = async (c: pg.Client) => {
  const queries = {
    tables:
      "SELECT tablename,rowsecurity FROM pg_tables WHERE schemaname='piyre' ORDER BY tablename",
    columns:
      "SELECT table_name,column_name,data_type,is_nullable,column_default FROM information_schema.columns WHERE table_schema='piyre' ORDER BY table_name,ordinal_position",
    policies:
      "SELECT tablename,policyname,roles,cmd,qual,with_check FROM pg_policies WHERE schemaname='piyre' ORDER BY tablename,policyname",
    indexes:
      "SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname='piyre' ORDER BY tablename,indexname",
    constraints:
      "SELECT c.relname, k.conname,k.convalidated,pg_get_constraintdef(k.oid) AS definition FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='piyre' ORDER BY c.relname,k.conname",
    functions:
      "SELECT n.nspname,p.proname,pg_get_function_identity_arguments(p.oid) AS args,p.prosecdef,p.proconfig,p.proacl::text AS acl FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('piyre','piyre_authz','piyre_commands') ORDER BY n.nspname,p.proname,args",
    grants:
      "SELECT table_name,grantee,privilege_type FROM information_schema.table_privileges WHERE table_schema='piyre' ORDER BY table_name,grantee,privilege_type",
    columnGrants:
      "SELECT table_name,column_name,grantee,privilege_type FROM information_schema.column_privileges WHERE table_schema='piyre' ORDER BY table_name,column_name,grantee,privilege_type",
  };
  const result: Record<string, unknown[]> = {};
  for (const [name, sql] of Object.entries(queries)) result[name] = (await c.query(sql)).rows;
  return result;
};
try {
  await source.connect();
  await target.connect();
  const original = await catalog(source);
  const restored = await catalog(target);
  assert.deepEqual(restored, original);
  const tables = await target.query<{
    tablename: string;
    rowsecurity: boolean;
  }>("SELECT tablename,rowsecurity FROM pg_tables WHERE schemaname='piyre' ORDER BY tablename");
  assert.equal(tables.rowCount, 84);
  assert.ok(tables.rows.every((r) => r.rowsecurity));
  const manifest = (await readFile('docs/F05_MIGRATIONS.sha256', 'utf8')).trim().split('\n');
  const expected = manifest.map((line) => {
    const [digest, path] = line.split('  ');
    return { name: path!.split('/').pop(), digest };
  });
  assert.equal(expected.length, 23);
  for (const c of [source, target]) {
    const meta = await c.query('SELECT name,digest FROM piyre_meta.migrations ORDER BY name');
    assert.deepEqual(meta.rows, expected);
    assert.equal(
      (
        await c.query(
          "SELECT count(*)::int AS n FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='piyre' AND NOT (i.indisvalid AND i.indisready)",
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (
        await c.query(
          "SELECT count(*)::int AS n FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='piyre' AND NOT k.convalidated",
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (
        await c.query(
          "SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE n.nspname IN ('piyre','piyre_authz','piyre_commands') AND a.grantee=0 AND a.privilege_type='EXECUTE'",
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (
        await c.query(
          "SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('piyre','piyre_authz','piyre_commands') AND p.prosecdef AND NOT coalesce(p.proconfig @> ARRAY['search_path=pg_catalog'],false)",
        )
      ).rows[0].n,
      0,
    );
  }
  const fingerprints = [];
  for (const { tablename } of tables.rows) {
    const a = await fingerprint(source, tablename);
    const b = await fingerprint(target, tablename);
    assert.deepEqual(a, b);
    fingerprints.push(b);
  }
  const open = await target.query<{
    tenant_id: string;
    profile_id: string;
    id: string;
    request_hash: string;
  }>(
    "SELECT q.tenant_id,q.profile_id,q.id,q.request_hash FROM piyre.payout_requests q JOIN piyre.tenants t ON t.id=q.tenant_id WHERE t.name='atomic fixture' AND q.status='REVIEW_REQUIRED'",
  );
  assert.equal(open.rowCount, 1);
  const q = open.rows[0]!;
  const scope = [q.tenant_id, q.profile_id, q.id];
  const before = await fingerprint(target, 'journal_entries');
  const events = await fingerprint(target, 'outbox');
  await target.query('SELECT piyre_commands.reserve_payout($1,$2,$3,1,$4)', [
    ...scope,
    q.request_hash,
  ]);
  assert.deepEqual(await fingerprint(target, 'journal_entries'), before);
  assert.deepEqual(await fingerprint(target, 'outbox'), events);
  const projection = await target.query(
    `SELECT p.available_minor,p.payout_reserved_minor,
    (p.available_minor,p.pending_minor,p.held_minor,p.payout_reserved_minor,p.debt_minor)=(r.available_minor,r.pending_minor,r.held_minor,r.payout_reserved_minor,r.debt_minor) AS matched
    FROM piyre.balance_projection p JOIN piyre.balance_rebuild r USING(tenant_id,profile_id,currency) WHERE p.tenant_id=$1 AND p.profile_id=$2`,
    scope.slice(0, 2),
  );
  assert.deepEqual(projection.rows[0], {
    available_minor: '1000',
    payout_reserved_minor: '6000',
    matched: true,
  });
  const attempts = await target.query(
    'SELECT count(*)::int AS n FROM piyre.payout_attempts WHERE tenant_id=$1 AND profile_id=$2 AND request_id=$3',
    scope,
  );
  assert.equal(attempts.rows[0].n, 0);
  // Default planner evidence with a tiny fixture, not a production latency guarantee.
  await target.query('ANALYZE');
  const plans: Record<string, unknown> = {};
  for (const [name, sql] of Object.entries({
    reservations:
      "SELECT id FROM piyre.inventory_reservations WHERE status='ACTIVE' AND expires_at<=now() ORDER BY expires_at,tenant_id,branch_id,id LIMIT 1",
    outbox:
      "SELECT id FROM piyre.outbox WHERE status='PENDING' AND available_at<=now() ORDER BY available_at,created_at,tenant_id,id LIMIT 1",
    payout:
      "SELECT id FROM piyre.payout_requests WHERE status='REVIEW_REQUIRED' ORDER BY next_check_at LIMIT 10",
    lots: "SELECT id FROM piyre.fund_lots WHERE tenant_id=$1 AND profile_id=$2 AND currency='MXN' AND remainder_minor>0 ORDER BY mandatory_payout_by,captured_at,id LIMIT 10",
  })) {
    plans[name] = (
      await target.query(
        'EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ' + sql,
        name === 'lots' ? scope.slice(0, 2) : [],
      )
    ).rows[0]['QUERY PLAN'];
  }
  // Catalog must include the actual indexes needed by the documented queries.
  const idx = await target.query<{ indexname: string }>(
    "SELECT indexname FROM pg_indexes WHERE schemaname='piyre'",
  );
  for (const name of [
    'reservation_active_expiry',
    'outbox_claim_due',
    'outbox_reclaim_due',
    'payout_due',
    'fund_lots_priority',
  ])
    assert.ok(
      idx.rows.some((r) => r.indexname === name),
      name,
    );
  await writeFile(evidence + 'catalog.json', JSON.stringify(restored, null, 2));
  await writeFile(evidence + 'restore-fingerprints.json', JSON.stringify(fingerprints, null, 2));
  await writeFile(evidence + 'query-plans.json', JSON.stringify(plans, null, 2));
  console.log(
    'PASS F02.07 restore: 84 table fingerprints, catalog, twenty-three SHA256 digests, RLS/ACL, indexes and open payout replay without new journal/outbox',
  );
} finally {
  await Promise.allSettled([source.end(), target.end()]);
}
