import type pg from 'pg';
import { IdentityError, type SupabaseIdentityProvider } from '../../auth/src/index';
import { requireMfa, tokenDigest } from '../../auth/src/session';

export type CatalogMutation =
  | { op: 'CATEGORY'; body: { id: string; parent: string | null; name: string; archived: boolean } }
  | {
      op: 'PRODUCT';
      body: {
        id: string;
        category: string;
        name: string;
        description: string;
        status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
      };
    }
  | {
      op: 'VARIANT';
      body: {
        id: string;
        product: string;
        name: string;
        sku: string;
        barcode: string | null;
        status: 'ACTIVE' | 'ARCHIVED';
      };
    }
  | {
      op: 'MODIFIER';
      body: {
        id: string;
        product: string;
        name: string;
        amount: string;
        maxQty: number;
        archived: boolean;
      };
    }
  | { op: 'MEDIA'; body: { id: string; product: string; published: boolean } }
  | { op: 'OFFER'; body: { id: string; branch: string; amount: string; enabled: boolean } };

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function id(value: string) {
  if (typeof value !== 'string' || !uuid.test(value)) throw new IdentityError('INVALID');
  return value;
}

export class CatalogManagement {
  constructor(
    private readonly pool: pg.Pool,
    private readonly provider: SupabaseIdentityProvider,
  ) {}
  async execute(
    bearer: string,
    tenant: string,
    command?: CatalogMutation & { key: string; version: string },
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
      if (command) {
        const body = JSON.stringify(command.body);
        if (
          !body ||
          Buffer.byteLength(body) > 16384 ||
          typeof command.version !== 'string' ||
          !/^(0|[1-9][0-9]{0,18})$/.test(command.version) ||
          BigInt(command.version) > 9223372036854775807n
        )
          throw new IdentityError('INVALID');
        result = await c.query(
          'SELECT piyre_authz.catalog_mutate($1,$2,$3,$4,$5::jsonb) AS version',
          [id(tenant), id(command.key), command.version, command.op, body],
        );
      } else {
        result = await c.query('SELECT piyre_authz.catalog_read($1) AS result', [id(tenant)]);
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
