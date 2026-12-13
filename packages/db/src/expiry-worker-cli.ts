import pg from 'pg';
import { setTimeout as delay } from 'node:timers/promises';
import { sandboxDatabaseUrl } from './migrations';
import { assertExpiryRole, expiryTick } from './expiry-worker';

const url = sandboxDatabaseUrl({
  ...process.env,
  DATABASE_URL: process.env.RESERVATION_WORKER_DATABASE_URL,
});
const pool = new pg.Pool({
  connectionString: url,
  max: 1,
  connectionTimeoutMillis: 5000,
  statement_timeout: 15000,
  lock_timeout: 5000,
});
let stopping = false;
let nextMaintenance = 0;
const stop = () => {
  stopping = true;
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
pool.on('error', () => console.error('expiry_worker: connection interrupted'));
try {
  await assertExpiryRole(pool);
  let retryDelay = 1000;
  while (!stopping) {
    try {
      if (Date.now() >= nextMaintenance) {
        await pool.query('SELECT piyre_commands.prune_reservation_admission()');
        const metrics = await pool.query('SELECT piyre_commands.expiry_metrics() AS metrics');
        const admission = await pool.query(
          'SELECT piyre_commands.reservation_admission_metrics() AS metrics',
        );
        console.log(
          JSON.stringify({
            event: 'expiry_worker.metrics',
            ...metrics.rows[0]?.metrics,
            ...admission.rows[0]?.metrics,
          }),
        );
        nextMaintenance = Date.now() + 60000;
      }
      const result = await expiryTick(pool);
      retryDelay = 1000;
      if (result === 'IDLE') await delay(1000);
      else if (result === 'RETRY') await delay(250);
    } catch {
      console.error('expiry_worker: retrying after transient database failure');
      await delay(retryDelay);
      retryDelay = Math.min(30000, retryDelay * 2);
    }
  }
} finally {
  await pool.end();
}
