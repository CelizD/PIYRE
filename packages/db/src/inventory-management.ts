import type pg from 'pg';
import { IdentityError, type SupabaseIdentityProvider } from '../../auth/src/index';
import { requireMfa, tokenDigest } from '../../auth/src/session';

export type AdjustmentReason =
  | 'RECEIPT'
  | 'DAMAGE'
  | 'COUNT_CORRECTION'
  | 'ASSIGNMENT_INCREASE'
  | 'ASSIGNMENT_DECREASE';
type Scope = { tenant: string; branch: string; variant: string };
export type InventoryCommand =
  | (Scope & { kind: 'READ'; limit: number; before: string | null })
  | (Scope & {
      kind: 'ADJUST';
      key: string;
      version: string;
      delta: number;
      reason: AdjustmentReason;
      evidence: string;
      source: 'LOCAL' | 'ASSIGNED';
      assignment: string | null;
    });

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function id(value: string) {
  if (typeof value !== 'string' || !uuid.test(value)) throw new IdentityError('INVALID');
  return value;
}
function version(value: string) {
  if (
    typeof value !== 'string' ||
    !/^(0|[1-9][0-9]{0,18})$/.test(value) ||
    BigInt(value) >= 9223372036854775807n
  )
    throw new IdentityError('INVALID');
  return value;
}

/** Server-side sandbox gateway. Does not expose provider credentials, direct table writes or monetary operations. */
export class InventoryManagement {
  constructor(
    private readonly pool: pg.Pool,
    private readonly provider: SupabaseIdentityProvider,
  ) {}
  async execute(bearer: string, command: InventoryCommand): Promise<Record<string, unknown>[]> {
    const proof = await this.provider.inspectSession(bearer);
    requireMfa(proof);
    const scope = [id(command.tenant), id(command.branch), id(command.variant)];
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT piyre_authz.bind_request($1,$2,$3)', [
        proof.subject,
        proof.sessionRef,
        tokenDigest(bearer),
      ]);
      let result: pg.QueryResult<Record<string, unknown>>;
      switch (command.kind) {
        case 'ADJUST':
          if (
            !Number.isInteger(command.delta) ||
            command.delta === 0 ||
            command.delta < -2147483648 ||
            command.delta > 2147483647 ||
            !['LOCAL', 'ASSIGNED'].includes(command.source) ||
            ![
              'RECEIPT',
              'DAMAGE',
              'COUNT_CORRECTION',
              'ASSIGNMENT_INCREASE',
              'ASSIGNMENT_DECREASE',
            ].includes(command.reason)
          )
            throw new IdentityError('INVALID');
          result = await c.query(
            'SELECT * FROM piyre_authz.adjust_inventory($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
            [
              ...scope,
              id(command.key),
              version(command.version),
              command.delta,
              command.reason,
              id(command.evidence),
              command.source,
              command.assignment === null ? null : id(command.assignment),
            ],
          );
          break;
        case 'READ':
          if (!Number.isInteger(command.limit) || command.limit < 1 || command.limit > 100)
            throw new IdentityError('INVALID');
          result = await c.query('SELECT piyre_authz.read_inventory($1,$2,$3,$4,$5) AS inventory', [
            ...scope,
            command.limit,
            command.before === null ? null : id(command.before),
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
