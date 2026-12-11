import type pg from 'pg';
import { IdentityError, type SupabaseIdentityProvider } from '../../auth/src/index';
import { requireMfa, tokenDigest } from '../../auth/src/session';

export type BranchWindow = { start: number; end: number };
export type BranchCommand =
  | { kind: 'CREATE'; tenant: string; key: string; name: string; timezone: string }
  | {
      kind: 'CONFIGURE';
      tenant: string;
      branch: string;
      version: string;
      name: string;
      timezone: string;
      status: 'DRAFT' | 'ACTIVE' | 'SUSPENDED' | 'CLOSED';
      weekly: readonly (BranchWindow & { day: number })[];
      exceptions: Readonly<Record<string, readonly BranchWindow[]>>;
      lead: number;
      advance: number;
      contact: string | null;
    }
  | { kind: 'GET'; tenant: string; branch: string }
  | {
      kind: 'STAFF';
      tenant: string;
      branch: string;
      version: string;
      user: string;
      role: 'MANAGER' | 'PREPARER';
      enabled: boolean;
    };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function id(v: string) {
  if (typeof v !== 'string' || !uuid.test(v)) throw new IdentityError('INVALID');
  return v;
}
function version(v: string) {
  if (typeof v !== 'string' || !/^[1-9][0-9]{0,18}$/.test(v) || BigInt(v) > 9223372036854775807n)
    throw new IdentityError('INVALID');
  return v;
}
export class BranchManagement {
  constructor(
    private readonly pool: pg.Pool,
    private readonly provider: SupabaseIdentityProvider,
  ) {}
  async execute(
    bearer: string,
    cmd: BranchCommand,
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
        case 'CREATE':
          result = await c.query('SELECT piyre_authz.create_branch($1,$2,$3,$4) AS branch_id', [
            id(cmd.tenant),
            id(cmd.key),
            cmd.name,
            cmd.timezone,
          ]);
          break;
        case 'CONFIGURE': {
          const weekly = JSON.stringify(cmd.weekly),
            exceptions = JSON.stringify(cmd.exceptions);
          if (
            !weekly ||
            !exceptions ||
            weekly.length > 8192 ||
            exceptions.length > 131072 ||
            !Number.isSafeInteger(cmd.lead) ||
            !Number.isSafeInteger(cmd.advance)
          )
            throw new IdentityError('INVALID');
          result = await c.query(
            'SELECT piyre_authz.configure_branch($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11) AS version',
            [
              id(cmd.tenant),
              id(cmd.branch),
              version(cmd.version),
              cmd.name,
              cmd.timezone,
              cmd.status,
              weekly,
              exceptions,
              cmd.lead,
              cmd.advance,
              cmd.contact,
            ],
          );
          break;
        }
        case 'GET':
          result = await c.query('SELECT * FROM piyre_authz.get_branch_configuration($1,$2)', [
            id(cmd.tenant),
            id(cmd.branch),
          ]);
          break;
        case 'STAFF':
          if (typeof cmd.enabled !== 'boolean') throw new IdentityError('INVALID');
          result = await c.query(
            'SELECT piyre_authz.set_branch_staff($1,$2,$3,$4,$5,$6) AS version',
            [
              id(cmd.tenant),
              id(cmd.branch),
              version(cmd.version),
              id(cmd.user),
              cmd.role,
              cmd.enabled,
            ],
          );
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
