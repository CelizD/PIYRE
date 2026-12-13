import type pg from 'pg';
import { IdentityError, type SupabaseIdentityProvider } from '../../auth/src/index';
import { tokenDigest } from '../../auth/src/session';

type Scope = { tenant: string; branch: string };
export type QuotePolicy = {
  version: string;
  ttlMinutes: number;
  discountBps: number;
  taxBps: number;
  taxMode: 'INCLUDED' | 'EXCLUSIVE';
  mode: 'sandbox';
};
export type QuoteCommand = Scope & {
  cart: string;
  key: string;
  cartVersion: string;
  slot: string;
  policyVersion: string;
};
export type QuoteLine = {
  id: string;
  product: string;
  productName: string;
  variant: string;
  variantName: string;
  sku: string;
  priceId: string;
  baseUnitMinor: string;
  unitMinor: string;
  quantity: number;
  modifiers: { id: string; name: string; quantity: number; unitMinor: string }[];
  subtotalMinor: string;
  discountMinor: string;
  taxMinor: string;
  totalMinor: string;
};
export type Quote = Scope & {
  id: string;
  cart: string;
  cartVersion: string;
  version: string;
  slot: string;
  createdAt: string;
  expiresAt: string;
  currency: 'MXN';
  subtotalMinor: string;
  discountMinor: string;
  taxMinor: string;
  totalMinor: string;
  policy: QuotePolicy & { approvalRef: string };
  lines: QuoteLine[];
};
export class QuoteError extends Error {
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
const version = (x: string) => {
  if (typeof x !== 'string' || !/^[1-9][0-9]{0,18}$/.test(x) || BigInt(x) > 9223372036854775807n)
    throw new IdentityError('INVALID');
  return x;
};
export class QuoteManagement {
  constructor(
    private readonly pool: pg.Pool,
    private readonly provider: SupabaseIdentityProvider,
  ) {}
  async policy(bearer: string, scope: Scope): Promise<QuotePolicy> {
    return this.run(bearer, 'SELECT piyre_authz.quote_policy($1,$2) AS result', [
      id(scope.tenant),
      id(scope.branch),
    ]);
  }
  async read(bearer: string, scope: Scope, quote: string): Promise<Quote> {
    return this.run(bearer, 'SELECT piyre_authz.quote_read($1,$2,$3) AS result', [
      id(scope.tenant),
      id(scope.branch),
      id(quote),
    ]);
  }
  async create(bearer: string, cmd: QuoteCommand): Promise<Quote> {
    if (!keys(cmd, ['tenant', 'branch', 'cart', 'key', 'cartVersion', 'slot', 'policyVersion']))
      throw new IdentityError('INVALID');
    return this.run(bearer, 'SELECT piyre_authz.quote_create($1,$2,$3,$4,$5,$6,$7) AS result', [
      id(cmd.tenant),
      id(cmd.branch),
      id(cmd.cart),
      id(cmd.key),
      version(cmd.cartVersion),
      id(cmd.slot),
      version(cmd.policyVersion),
    ]);
  }
  private async run<T>(bearer: string, sql: string, args: unknown[]): Promise<T> {
    const proof = await this.provider.inspectSession(bearer);
    let c: pg.PoolClient;
    try {
      c = await this.pool.connect();
    } catch {
      throw new QuoteError('UNAVAILABLE');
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
      if (code === 'P0001' || code === '23505' || code === '40001')
        throw new QuoteError('CONFLICT');
      throw new QuoteError('UNAVAILABLE');
    } finally {
      c.release(discard);
    }
  }
}
