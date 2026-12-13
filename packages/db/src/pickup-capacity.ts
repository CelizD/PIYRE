import type pg from 'pg';
import { IdentityError, type SupabaseIdentityProvider } from '../../auth/src/index';
import { requireMfa, tokenDigest } from '../../auth/src/session';

type Generation = {
  op: 'GENERATE';
  firstDay: string;
  lastDay: string;
  duration: 15 | 30 | 60;
  capacity: number;
  scheduleVersion: string;
};
type Edit = {
  op: 'EDIT';
  slot: string;
  version: string;
  capacity: number;
  enabled: boolean;
};
export type PickupMutation = Generation | Edit;
type Read = { firstDay: string; lastDay: string };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const date = /^\d{4}-\d{2}-\d{2}$/;
const validVersion = (v: string) =>
  typeof v === 'string' && /^[1-9][0-9]{0,18}$/.test(v) && BigInt(v) < 9223372036854775807n;

/** Internal authenticated service; no direct table mutations or PSP calls. */
export class PickupCapacity {
  constructor(
    private readonly pool: pg.Pool,
    private readonly provider: SupabaseIdentityProvider,
  ) {}

  async mutate(bearer: string, tenant: string, branch: string, key: string, body: PickupMutation) {
    if (
      !uuid.test(key) ||
      !Number.isInteger(body.capacity) ||
      body.capacity < 0 ||
      body.capacity > 1000 ||
      (body.op === 'GENERATE'
        ? !date.test(body.firstDay) ||
          !date.test(body.lastDay) ||
          ![15, 30, 60].includes(body.duration) ||
          !validVersion(body.scheduleVersion)
        : body.op !== 'EDIT' ||
          !uuid.test(body.slot) ||
          !validVersion(body.version) ||
          typeof body.enabled !== 'boolean')
    )
      throw new IdentityError('INVALID');
    return this.run(
      bearer,
      tenant,
      branch,
      'SELECT piyre_authz.manage_pickup_capacity($1,$2,$3,$4) AS result',
      [key, JSON.stringify(body)],
    );
  }

  async read(bearer: string, tenant: string, branch: string, range: Read) {
    if (!date.test(range.firstDay) || !date.test(range.lastDay)) throw new IdentityError('INVALID');
    return this.run(
      bearer,
      tenant,
      branch,
      'SELECT piyre_authz.read_pickup_capacity($1,$2,$3,$4) AS result',
      [range.firstDay, range.lastDay],
    );
  }

  private async run(bearer: string, tenant: string, branch: string, sql: string, args: string[]) {
    if (!uuid.test(tenant) || !uuid.test(branch)) throw new IdentityError('INVALID');
    const proof = await this.provider.inspectSession(bearer);
    requireMfa(proof);
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT piyre_authz.bind_request($1,$2,$3)', [
        proof.subject,
        proof.sessionRef,
        tokenDigest(bearer),
      ]);
      const response = await c.query(sql, [tenant, branch, ...args]);
      await c.query('SELECT piyre_authz.clear_request()');
      await c.query('COMMIT');
      return response.rows[0]!.result as Record<string, unknown>;
    } catch {
      await c.query('ROLLBACK');
      throw new IdentityError('DENIED');
    } finally {
      c.release();
    }
  }
}
