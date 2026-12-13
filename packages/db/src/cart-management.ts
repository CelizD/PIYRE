import type pg from 'pg';
import { IdentityError, type SupabaseIdentityProvider } from '../../auth/src/index';
import { tokenDigest } from '../../auth/src/session';

type Scope = { tenant: string; branch: string };
export type CartLine = {
  id: string;
  variant: string;
  quantity: number;
  modifiers: { id: string; quantity: number }[];
};
export type Cart = Scope & {
  id: string;
  version: string;
  currency: 'MXN';
  archived: boolean;
  updatedAt: string;
  lines: CartLine[];
};
export type CartCommand = Scope & {
  cart: string;
  key: string;
  version: string;
  op: 'OPEN' | 'REPLACE' | 'ARCHIVE';
  lines: CartLine[];
};
export class CartError extends Error {
  constructor(public readonly code: 'CONFLICT' | 'UNAVAILABLE') {
    super(code);
  }
}
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const id = (x: string) => {
  if (typeof x !== 'string' || !uuid.test(x)) throw new IdentityError('INVALID');
  return x;
};
const keys = (x: object, allowed: string[]) =>
  x !== null &&
  typeof x === 'object' &&
  !Array.isArray(x) &&
  Object.keys(x).length === allowed.length &&
  Object.keys(x).every((k) => allowed.includes(k));
const quantity = (x: number, max: number) => Number.isInteger(x) && x >= 1 && x <= max;
export class CartManagement {
  constructor(
    private readonly pool: pg.Pool,
    private readonly provider: SupabaseIdentityProvider,
  ) {}
  async read(bearer: string, scope: Scope, cart?: string): Promise<Cart | null> {
    return this.run(bearer, 'SELECT piyre_authz.cart_read($1,$2,$3) AS result', [
      id(scope.tenant),
      id(scope.branch),
      cart === undefined ? null : id(cart),
    ]);
  }
  async mutate(bearer: string, cmd: CartCommand): Promise<Cart> {
    if (
      !keys(cmd, ['tenant', 'branch', 'cart', 'key', 'version', 'op', 'lines']) ||
      !['OPEN', 'REPLACE', 'ARCHIVE'].includes(cmd.op) ||
      typeof cmd.version !== 'string' ||
      !/^(0|[1-9][0-9]{0,18})$/.test(cmd.version) ||
      BigInt(cmd.version) >= 9223372036854775807n ||
      !Array.isArray(cmd.lines) ||
      cmd.lines.length > 50 ||
      (cmd.op !== 'REPLACE' && cmd.lines.length !== 0)
    )
      throw new IdentityError('INVALID');
    const lines = cmd.lines.map((l) => {
      if (
        !keys(l, ['id', 'variant', 'quantity', 'modifiers']) ||
        !quantity(l.quantity, 1000) ||
        !Array.isArray(l.modifiers) ||
        l.modifiers.length > 20
      )
        throw new IdentityError('INVALID');
      const modifiers = l.modifiers.map((m) => {
        if (!keys(m, ['id', 'quantity']) || !quantity(m.quantity, 100))
          throw new IdentityError('INVALID');
        return { id: id(m.id), quantity: m.quantity };
      });
      return { id: id(l.id), variant: id(l.variant), quantity: l.quantity, modifiers };
    });
    return this.run(
      bearer,
      'SELECT piyre_authz.cart_mutate($1,$2,$3,$4,$5,$6,$7::jsonb) AS result',
      [
        id(cmd.tenant),
        id(cmd.branch),
        id(cmd.cart),
        id(cmd.key),
        cmd.version,
        cmd.op,
        JSON.stringify(lines),
      ],
    );
  }
  private async run<T>(bearer: string, sql: string, args: unknown[]): Promise<T> {
    const proof = await this.provider.inspectSession(bearer);
    let c: pg.PoolClient;
    try {
      c = await this.pool.connect();
    } catch {
      throw new CartError('UNAVAILABLE');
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
      const result = (await c.query<{ result: T }>(sql, args)).rows[0]!.result;
      await c.query('SELECT piyre_authz.clear_request()');
      await c.query('COMMIT');
      return result;
    } catch (e) {
      try {
        await c.query('ROLLBACK');
      } catch {
        discard = true;
      }
      const code = typeof e === 'object' && e !== null && 'code' in e ? e.code : undefined;
      if (code === '42501') throw new IdentityError('DENIED');
      if (code === '22023' || code === '22P02') throw new IdentityError('INVALID');
      if (code === 'P0001' || code === '23505' || code === '40001') throw new CartError('CONFLICT');
      throw new CartError('UNAVAILABLE');
    } finally {
      c.release(discard);
    }
  }
}
