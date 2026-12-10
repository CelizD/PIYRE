import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { SupabaseIdentityProvider } from '../../auth/src/index';
import { persistIdentity } from './identity';
import { sandboxDatabaseUrl } from './migrations';
const pool = new pg.Pool({ connectionString: sandboxDatabaseUrl(), max: 20 });
const uid = randomUUID();
const raw = {
  id: uid,
  aud: 'authenticated',
  is_anonymous: true,
  email: 'identity@example.invalid',
  email_confirmed_at: '2026-01-01T00:00:00Z',
};
const adapter = new SupabaseIdentityProvider(
  'https://fixture.supabase.co',
  'sb_publishable_fixture',
  new Uint8Array(32).fill(7),
  async () => Response.json(raw),
);
try {
  const guest = await adapter.authenticate('fixture');
  const ids = await Promise.all(Array.from({ length: 20 }, () => persistIdentity(pool, guest)));
  assert.equal(new Set(ids).size, 1);
  const id = ids[0]!;
  raw.is_anonymous = false;
  const permanent = await adapter.authenticate('fixture');
  assert.equal(await persistIdentity(pool, permanent), id);
  const rows = await pool.query(
    'SELECT kind,contact_ref,verified_at FROM piyre.contacts WHERE user_id=$1',
    [id],
  );
  assert.equal(rows.rowCount, 1);
  assert.match(rows.rows[0].contact_ref, /^idp:v1:[a-f0-9]{64}$/);
  assert.ok(rows.rows[0].verified_at);
  const memberships = await pool.query(
    'SELECT count(*)::int AS n FROM piyre.memberships WHERE user_id=$1',
    [id],
  );
  assert.equal(memberships.rows[0].n, 0);
  const principals = await pool.query(
    'SELECT count(*)::int AS n FROM piyre_authz.principals WHERE user_id=$1',
    [id],
  );
  assert.equal(principals.rows[0].n, 0);
  await assert.rejects(persistIdentity(pool, guest), /Identity denied/);
  raw.email = 'changed@example.invalid';
  const changed = await adapter.authenticate('fixture');
  assert.equal(await persistIdentity(pool, changed), id);
  const active = await pool.query(
    'SELECT contact_ref FROM piyre.contacts WHERE user_id=$1 AND verified_at IS NOT NULL',
    [id],
  );
  assert.equal(active.rowCount, 1);
  assert.equal(active.rows[0].contact_ref, changed.contacts[0]?.ref);
  await pool.query("UPDATE piyre.users SET status='SUSPENDED' WHERE id=$1", [id]);
  await assert.rejects(persistIdentity(pool, changed), /Identity denied/);
  console.log(
    'PASS F03.01 identity: 20 concurrent registrations, guest upgrade same subject, opaque verified contact, stale contact revoked, suspended denied, no memberships or principals',
  );
} finally {
  await pool.end();
}
