import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import pg from 'pg';
import { sandboxDatabaseUrl } from './migrations';

const sha = process.env.GITHUB_SHA ?? 'local';
assert.equal(process.env.PIYRE_MODE, 'sandbox');
for (const flag of ['COLLECTION_LIVE', 'PAYOUT_LIVE', 'SCHEDULED_PAYOUTS'])
  assert.equal(process.env[flag], 'false', flag);
const evidence = async (path: string) => {
  const content = await readFile(path, 'utf8');
  const result = JSON.parse(content) as Record<string, unknown>;
  assert.equal(result.sha, sha, path);
  assert.ok(result.mode === 'sandbox' || result.sandbox === true, path);
  return { path, digest: createHash('sha256').update(content).digest('hex'), result };
};
const inventory = await evidence('artifacts/f05/inventory.json');
const capacity = await evidence('artifacts/f05/pickup-capacity.json');
const reservations = await evidence('artifacts/f05/atomic-reservations.json');
const expiry = await evidence('artifacts/f05/expiry-abuse.json');
const finance = await evidence('artifacts/f05-05-financial-isolation.json');
const mixed = await evidence('artifacts/f05/mixed-lifecycle.json');
for (const e of [inventory, capacity, reservations, expiry])
  assert.equal(e.result.financialWrites, 0, e.path);
assert.deepEqual(reservations.result.AT001, { attempts: 50, distinctBuyers: 10, winners: 1 });
assert.deepEqual(capacity.result.AT002, { attempts: 12, winners: 1 });
assert.deepEqual(expiry.result.AT003, {
  terminalMovements: 1,
  terminalAudits: 1,
  terminalEvents: 1,
});
assert.deepEqual(capacity.result.AT016, {
  spring: 46,
  fall: 50,
  exceptionSlots: 2,
  closedAvailability: 0,
});
assert.equal(finance.result.financialMutationOnExpiryCollectionNoShow, false);
assert.equal(mixed.result.deadlocksDelta, 0);
assert.equal(mixed.result.blockedBeforeExpiry, true);
assert.deepEqual(mixed.result.final, {
  pending_minor: '7200',
  available_minor: '300',
  held_minor: '200',
  payout_reserved_minor: '100',
  matched: true,
  captures: 8,
  eligible: 0,
  receipts: 1,
  imbalance: '0',
});
const pool = new pg.Pool({ connectionString: sandboxDatabaseUrl(), max: 1 });
try {
  const manifest = (await readFile('docs/F06_MIGRATIONS.sha256', 'utf8')).trim().split('\n');
  const recorded = (
    await pool.query<{ name: string; digest: string }>(
      'SELECT name,digest FROM piyre_meta.migrations ORDER BY name',
    )
  ).rows;
  assert.equal(manifest.length, 25);
  const f05Manifest = (await readFile('docs/F05_MIGRATIONS.sha256', 'utf8')).trim().split('\n');
  assert.equal(f05Manifest.length, 23);
  assert.deepEqual(manifest.slice(0, 23), f05Manifest);
  assert.equal(recorded.length, manifest.length);
  for (const [i, line] of manifest.entries()) {
    const [digest, path] = line.split('  ');
    assert.ok(digest);
    assert.ok(path);
    assert.ok(path.startsWith('packages/db/migrations/'));
    assert.equal(
      createHash('sha256')
        .update(await readFile(path))
        .digest('hex'),
      digest,
    );
    assert.deepEqual(recorded[i], { name: path.split('/').at(-1), digest });
  }
  const rls = (
    await pool.query(`SELECT count(*)::int AS tables,count(*) FILTER(WHERE c.relrowsecurity)::int AS secured
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='piyre' AND c.relkind='r'`)
  ).rows[0]!;
  assert.deepEqual(rls, { tables: 86, secured: 86 });
  const criteria = [
    { id: 'AT-001', evidence: reservations.path, result: reservations.result.AT001 },
    { id: 'AT-002', evidence: capacity.path, result: capacity.result.AT002 },
    { id: 'AT-003', evidence: expiry.path, result: expiry.result.AT003 },
    { id: 'AT-016', evidence: capacity.path, result: capacity.result.AT016 },
  ];
  await mkdir('artifacts/f05', { recursive: true });
  await writeFile(
    'artifacts/f05/closure.json',
    JSON.stringify(
      {
        sha,
        mode: 'sandbox',
        criteria,
        criticalCriteriaPassed: criteria.length,
        criticalCriteriaTotal: 4,
        migrations: recorded.length,
        rls,
        evidence: [inventory, capacity, reservations, expiry, finance, mixed].map(
          ({ path, digest }) => ({ path, digest }),
        ),
        mixedLifecycle: mixed.result,
        financialLive: false,
        scope:
          'Local synthetic database and IdP; not hosted, real PSP, production load or external audit',
      },
      null,
      2,
    ) + '\n',
  );
  console.log(
    'PASS F05.06 closure: 4/4 critical reservation AT, six evidence hashes, 25 migration digests, 86 RLS tables, mixed lifecycle and financial gates',
  );
} finally {
  await pool.end();
}
