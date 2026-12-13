import type pg from 'pg';
import { IdentityError, type SupabaseIdentityProvider } from '../../auth/src/index';
import { requireMfa, tokenDigest } from '../../auth/src/session';

type Scope = { tenant: string; branch: string };
type Line = { variant: string; quantity: number };
export type ReservationInput = Scope & { slot: string; key: string; lines: Line[] };
export type ReservationPolicy = Scope & {
  key: string;
  version: string;
  ttlMinutes: number;
  activeLimit: number;
};
export type ReservationState = {
  id: string;
  status: 'ACTIVE' | 'RELEASED' | 'EXPIRED' | 'CONSUMED';
  version: string;
  expires_at: Date;
  reserved_at: Date | null;
  policy_version: string | null;
  policy_ttl_minutes: number | null;
  policy_active_limit: number | null;
  slot_id: string;
};
export class ReservationError extends Error {
  constructor(public readonly code: 'CONFLICT' | 'UNAVAILABLE' | 'RATE_LIMITED') {
    super(code);
  }
}
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const id = (v: string) => {
  if (typeof v !== 'string' || !uuid.test(v)) throw new IdentityError('INVALID');
  return v;
};
const version = (v: string, zero = false) => {
  if (
    typeof v !== 'string' ||
    !/^(0|[1-9][0-9]{0,18})$/.test(v) ||
    (!zero && v === '0') ||
    BigInt(v) >= 9223372036854775807n
  )
    throw new IdentityError('INVALID');
  return v;
};
const bounded = (v: number, min: number, max: number) =>
  Number.isInteger(v) && v >= min && v <= max;

/** Internal broker, exactly one domain command per transaction. Never accepts a customer ID or TTL from reserve callers. */
export class ReservationManagement {
  constructor(
    private readonly pool: pg.Pool,
    private readonly provider: SupabaseIdentityProvider,
  ) {}

  async reserve(bearer: string, input: ReservationInput) {
    const scope = [id(input.tenant), id(input.branch)];
    if (!Array.isArray(input.lines) || input.lines.length < 1 || input.lines.length > 50)
      throw new IdentityError('INVALID');
    const variants = input.lines.map((l) => id(l.variant).toLowerCase());
    const quantities = input.lines.map((l) => l.quantity);
    if (new Set(variants).size !== variants.length || quantities.some((q) => !bounded(q, 1, 1000)))
      throw new IdentityError('INVALID');
    const args = [...scope, id(input.slot), id(input.key), variants, quantities];
    const admitted = await this.run(
      bearer,
      false,
      async (c) =>
        (
          await c.query<{ allowed: boolean }>(
            'SELECT piyre_authz.admit_reservation($1,$2) AS allowed',
            scope,
          )
        ).rows[0]!.allowed,
    );
    if (!admitted) throw new ReservationError('RATE_LIMITED');
    return this.run(bearer, false, async (c) => {
      const r = await c.query<{ id: string }>(
        'SELECT piyre_commands.reserve($1,$2,$3,$4,$5::uuid[],$6::integer[]) AS id',
        args,
      );
      return this.state(c, input, r.rows[0]!.id);
    });
  }

  async read(bearer: string, scope: Scope, reservation: string) {
    id(scope.tenant);
    id(scope.branch);
    id(reservation);
    return this.run(bearer, false, (c) => this.state(c, scope, reservation));
  }

  async release(bearer: string, scope: Scope, reservation: string, expected: string) {
    const args = [id(scope.tenant), id(scope.branch), id(reservation), version(expected)];
    return this.run(bearer, false, async (c) => {
      await c.query('SELECT piyre_commands.release_own_reservation($1,$2,$3,$4)', args);
      return this.state(c, scope, reservation);
    });
  }

  async configure(bearer: string, input: ReservationPolicy) {
    if (!bounded(input.ttlMinutes, 1, 30) || !bounded(input.activeLimit, 1, 10))
      throw new IdentityError('INVALID');
    const args = [
      id(input.tenant),
      id(input.branch),
      id(input.key),
      version(input.version, true),
      input.ttlMinutes,
      input.activeLimit,
    ];
    return this.run(
      bearer,
      true,
      async (c) =>
        (
          await c.query(
            'SELECT piyre_authz.configure_reservation_policy($1,$2,$3,$4,$5,$6) AS result',
            args,
          )
        ).rows[0]!.result as Record<string, unknown>,
    );
  }

  async policy(bearer: string, scope: Scope) {
    const args = [id(scope.tenant), id(scope.branch)];
    return this.run(
      bearer,
      true,
      async (c) =>
        (await c.query('SELECT piyre_authz.read_reservation_policy($1,$2) AS result', args))
          .rows[0]!.result as Record<string, unknown>,
    );
  }

  private async state(c: pg.PoolClient, scope: Scope, reservation: string) {
    const result = await c.query<ReservationState>(
      `SELECT r.id,r.status,r.version,r.expires_at,r.reserved_at,r.policy_version,
       r.policy_ttl_minutes,r.policy_active_limit,s.slot_id
       FROM piyre.inventory_reservations r JOIN piyre.slot_reservations s
       ON (s.tenant_id,s.branch_id,s.reservation_id)=(r.tenant_id,r.branch_id,r.id)
       WHERE (r.tenant_id,r.branch_id,r.id)=($1,$2,$3) AND r.customer_id=piyre_authz.actor_id()`,
      [scope.tenant, scope.branch, reservation],
    );
    if (!result.rows[0]) throw new IdentityError('DENIED');
    return result.rows[0];
  }

  private async run<T>(
    bearer: string,
    privileged: boolean,
    action: (c: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const proof = await this.provider.inspectSession(bearer);
    if (privileged) requireMfa(proof);
    let c: pg.PoolClient;
    try {
      c = await this.pool.connect();
    } catch {
      throw new ReservationError('UNAVAILABLE');
    }
    let discard = false;
    try {
      await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await c.query("SET LOCAL lock_timeout='5s'");
      await c.query("SET LOCAL statement_timeout='15s'");
      await c.query('SELECT piyre_authz.bind_request($1,$2,$3)', [
        proof.subject,
        proof.sessionRef,
        tokenDigest(bearer),
      ]);
      const result = await action(c);
      await c.query('SELECT piyre_authz.clear_request()');
      await c.query('COMMIT');
      return result;
    } catch (e) {
      try {
        await c.query('ROLLBACK');
      } catch {
        discard = true;
      }
      if (e instanceof IdentityError) throw e;
      const code = typeof e === 'object' && e !== null && 'code' in e ? e.code : undefined;
      if (code === '42501') throw new IdentityError('DENIED');
      if (code === '22023' || code === '22P02') throw new IdentityError('INVALID');
      if (code === 'P0001' || code === '23505' || code === '40001')
        throw new ReservationError('CONFLICT');
      // Includes ambiguous COMMIT: caller repeats the same key, never a fresh key.
      throw new ReservationError('UNAVAILABLE');
    } finally {
      c.release(discard);
    }
  }
}
