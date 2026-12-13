import type pg from 'pg';
import { IdentityError, type SupabaseIdentityProvider } from '../../auth/src/index';
import { requireMfa, tokenDigest } from '../../auth/src/session';

export type FinancialIntent = Readonly<{
  tenant: string;
  profile: string;
  resource: string;
  version: string;
  purpose: 'REQUEST' | 'APPROVE' | 'MANDATE' | 'DESTINATION';
}>;
export function validateIntent(intent: FinancialIntent): void {
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  if (
    !intent ||
    ![intent.tenant, intent.profile, intent.resource].every(
      (x) => typeof x === 'string' && uuid.test(x),
    ) ||
    typeof intent.version !== 'string' ||
    !/^[1-9][0-9]{0,18}$/.test(intent.version) ||
    BigInt(intent.version) > 9223372036854775807n ||
    !['REQUEST', 'APPROVE', 'MANDATE', 'DESTINATION'].includes(intent.purpose)
  )
    throw new IdentityError('INVALID');
}
/** Trusted server only. Runtime HTTP financial mutations deliberately not exposed in F03. */
export class FinancialAuthorization {
  constructor(
    private readonly pool: pg.Pool,
    private readonly provider: SupabaseIdentityProvider,
  ) {}
  async execute(bearer: string, intent: FinancialIntent, bodyHash?: string): Promise<void> {
    validateIntent(intent);
    if (
      intent.purpose === 'REQUEST' &&
      (typeof bodyHash !== 'string' || !/^[a-f0-9]{64}$/.test(bodyHash))
    )
      throw new IdentityError('INVALID');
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
      const values = [intent.tenant, intent.profile, intent.resource, intent.version];
      switch (intent.purpose) {
        case 'REQUEST':
          await c.query('SELECT piyre_authz.request_financial_payout($1,$2,$3,$4,$5)', [
            ...values,
            bodyHash,
          ]);
          break;
        case 'APPROVE':
          await c.query('SELECT piyre_authz.approve_financial_payout($1,$2,$3,$4)', values);
          break;
        case 'MANDATE':
          await c.query('SELECT piyre_authz.authorize_financial_mandate($1,$2,$3,$4)', values);
          break;
        default:
          throw new IdentityError('DENIED');
      }
      await c.query('SELECT piyre_authz.clear_request()');
      await c.query('COMMIT');
    } catch {
      await c.query('ROLLBACK');
      throw new IdentityError('DENIED');
    } finally {
      c.release();
    }
  }
  async revoke(bearer: string, intent: FinancialIntent): Promise<void> {
    validateIntent(intent);
    const proof = await this.provider.inspectSession(bearer);
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT piyre_authz.bind_request($1,$2,$3)', [
        proof.subject,
        proof.sessionRef,
        tokenDigest(bearer),
      ]);
      await c.query('SELECT piyre_authz.revoke_financial_stepups($1,$2,$3)', [
        intent.tenant,
        intent.profile,
        intent.resource,
      ]);
      await c.query('SELECT piyre_authz.clear_request()');
      await c.query('COMMIT');
    } catch {
      await c.query('ROLLBACK');
      throw new IdentityError('DENIED');
    } finally {
      c.release();
    }
  }
}
