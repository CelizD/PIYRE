import type pg from 'pg';
import { IdentityError, type SupabaseIdentityProvider } from '../../auth/src/index';
import { requireMfa, tokenDigest } from '../../auth/src/session';

export type Request =
  | { permission: 'CUSTOMER_ORDER'; tenant: string; branch: string; order: string }
  | { permission: 'MERCHANT_ORDERS'; tenant: string; branch: string }
  | { permission: 'MERCHANT_STOCK'; tenant: string; branch: string }
  | { permission: 'FINANCE_READ'; tenant: string }
  | { permission: 'SUPPORT_SUMMARY'; tenant: string; branch: string; grant: string };

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function id(value: string): string {
  if (typeof value !== 'string' || !uuid.test(value)) throw new IdentityError('INVALID');
  return value;
}
const branchRoles = {
  MERCHANT_ORDERS: ['OWNER', 'MANAGER', 'PREPARER'],
  MERCHANT_STOCK: ['OWNER', 'MANAGER'],
} as const;

/** Fixed, parameterized operations only. Never accept SQL, roles or actor IDs from HTTP.
 * Pool must use an independent LOGIN member of piyre_request_broker, never owner.
 */
export class AuthorizationGateway {
  constructor(
    private readonly pool: pg.Pool,
    private readonly provider: SupabaseIdentityProvider,
  ) {}

  async execute(bearer: string, request: Request): Promise<ReadonlyArray<Record<string, unknown>>> {
    const tenant = id(request.tenant);
    const proof = await this.provider.inspectSession(bearer);
    if (request.permission !== 'CUSTOMER_ORDER') requireMfa(proof);
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const actor = (
        await c.query<{ actor: string }>('SELECT piyre_authz.bind_request($1,$2,$3) AS actor', [
          proof.subject,
          proof.sessionRef,
          tokenDigest(bearer),
        ])
      ).rows[0]?.actor;
      if (!actor) throw new IdentityError('DENIED');
      let result: pg.QueryResult<Record<string, unknown>>;
      switch (request.permission) {
        case 'CUSTOMER_ORDER': {
          const branch = id(request.branch);
          const order = id(request.order);
          const allowed = await c.query('SELECT piyre_authz.owns_order($1,$2,$3) AS allowed', [
            tenant,
            branch,
            order,
          ]);
          if (allowed.rows[0]?.allowed !== true) throw new IdentityError('DENIED');
          result = await c.query(
            'SELECT id,public_code,state,version FROM piyre.orders WHERE tenant_id=$1 AND branch_id=$2 AND id=$3',
            [tenant, branch, order],
          );
          break;
        }
        case 'MERCHANT_ORDERS':
        case 'MERCHANT_STOCK': {
          const branch = id(request.branch);
          const allowed = await c.query('SELECT piyre_authz.branch_role($1,$2,$3) AS allowed', [
            tenant,
            branch,
            branchRoles[request.permission],
          ]);
          if (allowed.rows[0]?.allowed !== true) throw new IdentityError('DENIED');
          result =
            request.permission === 'MERCHANT_ORDERS'
              ? await c.query(
                  'SELECT id,public_code,state,version FROM piyre.orders WHERE tenant_id=$1 AND branch_id=$2 ORDER BY id LIMIT 100',
                  [tenant, branch],
                )
              : await c.query(
                  'SELECT variant_id,on_hand,reserved FROM piyre.stock_balances WHERE tenant_id=$1 AND branch_id=$2 ORDER BY variant_id LIMIT 100',
                  [tenant, branch],
                );
          break;
        }
        case 'FINANCE_READ': {
          const allowed = await c.query('SELECT piyre_authz.tenant_role($1,$2) AS allowed', [
            tenant,
            ['OWNER', 'FINANCE_VIEW'],
          ]);
          if (allowed.rows[0]?.allowed !== true) throw new IdentityError('DENIED');
          result = await c.query(
            'SELECT profile_id,currency,available_minor FROM piyre.balance_projection WHERE tenant_id=$1 ORDER BY profile_id LIMIT 100',
            [tenant],
          );
          break;
        }
        case 'SUPPORT_SUMMARY':
          result = await c.query('SELECT * FROM piyre_authz.support_summary($1,$2,$3)', [
            id(request.grant),
            tenant,
            id(request.branch),
          ]);
          break;
        default:
          throw new IdentityError('DENIED');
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
