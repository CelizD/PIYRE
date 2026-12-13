import pg from 'pg';
import { sandboxDatabaseUrl } from './migrations';
import { assertExpiryRole, expiryTick } from './expiry-worker';

async function run(
  variable: 'EVENT_WORKER_DATABASE_URL' | 'RESERVATION_WORKER_DATABASE_URL',
  role: 'piyre_event_worker' | 'piyre_reservation_worker',
) {
  const url = sandboxDatabaseUrl({
    ...process.env,
    DATABASE_URL: process.env[variable],
  });
  const pool = new pg.Pool({
    connectionString: url,
    max: 1,
    connectionTimeoutMillis: 5000,
  });
  try {
    const identity = await pool.query<{ allowed: boolean }>(
      "SELECT NOT rolsuper AND NOT rolbypassrls AND pg_has_role(session_user,$1,'MEMBER') AS allowed FROM pg_roles WHERE rolname=session_user",
      [role],
    );
    if (!identity.rows[0]?.allowed) throw new Error('Worker role required');
    if (role === 'piyre_reservation_worker') {
      await assertExpiryRole(pool);
      await expiryTick(pool);
      return;
    }
    const { rows } = await pool.query<{
      tenant_id: string;
      event_id: string;
      lease_token: string;
    }>('SELECT tenant_id,event_id,lease_token FROM piyre_commands.claim_event()');
    const lease = rows[0];
    if (!lease) return;
    const args = [lease.tenant_id, lease.event_id, lease.lease_token];
    try {
      await pool.query('SELECT piyre_commands.deliver_sandbox_event($1,$2,$3)', args);
    } catch (error) {
      const unsupported =
        typeof error === 'object' && error !== null && 'code' in error && error.code === '22023';
      await pool.query('SELECT piyre_commands.fail_event($1,$2,$3,$4)', [
        ...args,
        unsupported ? 'UNSUPPORTED_EVENT' : 'HANDLER_FAILED',
      ]);
    }
  } finally {
    await pool.end();
  }
}
await run('RESERVATION_WORKER_DATABASE_URL', 'piyre_reservation_worker');
await run('EVENT_WORKER_DATABASE_URL', 'piyre_event_worker');
console.log('Sandbox jobs tick complete');
