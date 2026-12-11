import type pg from 'pg';
import { IdentityError, type SupabaseIdentityProvider } from '../../auth/src/index';
import { requireMfa, tokenDigest } from '../../auth/src/session';

export type MerchantCommand =
  | { kind: 'REGISTER'; key: string; name: string }
  | {
      kind: 'REVIEW';
      tenant: string;
      version: string;
      decision: 'APPROVED' | 'REJECTED' | 'SUSPENDED';
      evidence: string;
    }
  | { kind: 'STATUS'; tenant: string }
  | { kind: 'OPEN_ORDERS'; tenant: string; branch: string };

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function id(value: string) {
  if (typeof value !== 'string' || !uuid.test(value)) throw new IdentityError('INVALID');
  return value;
}

/** Server-side sandbox boundary; no public endpoint or hosted provider activation. */
export class MerchantOnboarding {
  constructor(
    private readonly pool: pg.Pool,
    private readonly provider: SupabaseIdentityProvider,
  ) {}
  async execute(
    bearer: string,
    cmd: MerchantCommand,
  ): Promise<ReadonlyArray<Record<string, unknown>>> {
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
        case 'REGISTER':
          if (
            typeof cmd.name !== 'string' ||
            cmd.name !== cmd.name.trim() ||
            cmd.name.length < 2 ||
            cmd.name.length > 120
          )
            throw new IdentityError('INVALID');
          result = await c.query('SELECT piyre_authz.register_merchant($1,$2) AS tenant_id', [
            id(cmd.key),
            cmd.name,
          ]);
          break;
        case 'REVIEW':
          if (
            typeof cmd.version !== 'string' ||
            !/^[1-9][0-9]{0,18}$/.test(cmd.version) ||
            BigInt(cmd.version) > 9223372036854775807n ||
            !['APPROVED', 'REJECTED', 'SUSPENDED'].includes(cmd.decision) ||
            typeof cmd.evidence !== 'string' ||
            !/^[a-zA-Z0-9_-]{8,80}$/.test(cmd.evidence)
          )
            throw new IdentityError('INVALID');
          result = await c.query('SELECT piyre_authz.review_merchant($1,$2,$3,$4) AS version', [
            id(cmd.tenant),
            cmd.version,
            cmd.decision,
            cmd.evidence,
          ]);
          break;
        case 'STATUS':
          result = await c.query('SELECT * FROM piyre_authz.onboarding_status($1)', [
            id(cmd.tenant),
          ]);
          break;
        case 'OPEN_ORDERS':
          result = await c.query('SELECT * FROM piyre_authz.suspended_orders($1,$2)', [
            id(cmd.tenant),
            id(cmd.branch),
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
