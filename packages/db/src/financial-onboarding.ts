import type pg from 'pg';
import { IdentityError, type SupabaseIdentityProvider } from '../../auth/src/index';
import { requireMfa, tokenDigest } from '../../auth/src/session';

export type OnboardingCommand =
  | {
      kind: 'BEGIN';
      tenant: string;
      key: string;
      version: string;
      operation: 'ACCOUNT' | 'DESTINATION';
    }
  | { kind: 'AUTHORIZE'; tenant: string; profile: string; key: string; version: string }
  | { kind: 'STATUS'; tenant: string };

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function id(value: string) {
  if (typeof value !== 'string' || !uuid.test(value)) throw new IdentityError('INVALID');
  return value;
}
function revision(value: string, allowZero: boolean) {
  if (
    typeof value !== 'string' ||
    !/^(0|[1-9][0-9]{0,18})$/.test(value) ||
    BigInt(value) > 9223372036854775806n ||
    (!allowZero && value === '0')
  )
    throw new IdentityError('INVALID');
  return value;
}

/** Trusted sandbox service; never accepts bank details or provider results from consumers. */
export class FinancialOnboarding {
  constructor(
    private readonly pool: pg.Pool,
    private readonly provider: SupabaseIdentityProvider,
  ) {}
  async execute(bearer: string, cmd: OnboardingCommand): Promise<Record<string, unknown>[]> {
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
      let result: pg.QueryResult<Record<string, unknown>>;
      switch (cmd.kind) {
        case 'BEGIN':
          if (!['ACCOUNT', 'DESTINATION'].includes(cmd.operation))
            throw new IdentityError('INVALID');
          result = await c.query(
            'SELECT * FROM piyre_authz.begin_financial_onboarding($1,$2,$3,$4)',
            [id(cmd.tenant), id(cmd.key), revision(cmd.version, true), cmd.operation],
          );
          break;
        case 'AUTHORIZE':
          result = await c.query(
            'SELECT piyre_authz.authorize_destination_onboarding($1,$2,$3,$4) AS destination_version',
            [id(cmd.tenant), id(cmd.profile), id(cmd.key), revision(cmd.version, false)],
          );
          break;
        case 'STATUS':
          result = await c.query('SELECT piyre_authz.financial_onboarding_status($1) AS status', [
            id(cmd.tenant),
          ]);
          break;
        default:
          throw new IdentityError('INVALID');
      }
      await c.query('SELECT piyre_authz.clear_request()');
      await c.query('COMMIT');
      return result.rows;
    } catch {
      await c.query('ROLLBACK');
      throw new IdentityError('DENIED');
    } finally {
      c.release();
    }
  }
}

export type FakeOutcome = 'VERIFIED' | 'RESTRICTED' | 'REJECTED' | 'WRONG_OWNER' | 'WRONG_CURRENCY';

/** Separate database login; no HTTP callback, live provider or raw account information. */
export class FakePspOnboarding {
  constructor(private readonly pool: pg.Pool) {}
  async complete(tenant: string, key: string, event: string, outcome: FakeOutcome) {
    if (!['VERIFIED', 'RESTRICTED', 'REJECTED', 'WRONG_OWNER', 'WRONG_CURRENCY'].includes(outcome))
      throw new IdentityError('INVALID');
    try {
      const result = await this.pool.query<{ outcome: FakeOutcome }>(
        'SELECT piyre_authz.complete_fake_onboarding($1,$2,$3,$4) AS outcome',
        [id(tenant), id(key), id(event), outcome],
      );
      return result.rows[0]!.outcome;
    } catch {
      throw new IdentityError('DENIED');
    }
  }
}
