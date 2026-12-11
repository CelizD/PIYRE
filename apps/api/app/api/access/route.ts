import { createPool } from '@piyre/db';
import { hostedIdentity } from '../../../../../packages/auth/src/hosted-config';
import { securityConfig } from '../../../../../packages/auth/src/http-security';
import { AuthorizationGateway } from '../../../../../packages/db/src/authorization';
import { secureAccess } from '../../../../../packages/db/src/http-access';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
let cached: { url: string; pool: ReturnType<typeof createPool> } | undefined;
export async function POST(req: Request) {
  try {
    const config = securityConfig(process.env);
    const provider = hostedIdentity();
    if (!cached) cached = { url: config.databaseUrl, pool: createPool(config.databaseUrl) };
    if (cached.url !== config.databaseUrl) throw new Error('Restart required');
    const pool = cached.pool;
    // Reject owner/superuser and mixed-role login even if erroneously configured.
    const gateway = new AuthorizationGateway(pool, provider);
    return await secureAccess(req, {
      origin: config.origin,
      keys: config.keys,
      admit: async (digest) => {
        const check = await pool.query(
          "SELECT NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb AND pg_has_role(session_user,'piyre_request_broker','MEMBER') AND NOT pg_has_role(session_user,'piyre_identity_service','MEMBER') AND NOT pg_has_role(session_user,'piyre_session_service','MEMBER') AS allowed FROM pg_roles WHERE rolname=session_user",
        );
        if (check.rows[0]?.allowed !== true) throw new Error('Denied');
        return (
          (await pool.query('SELECT piyre_authz.admit_http($1) AS allowed', [digest])).rows[0]
            ?.allowed === true
        );
      },
      execute: (bearer, scope) => gateway.execute(bearer, scope),
      audit: (event) => console.info(JSON.stringify(event)),
    });
  } catch {
    return Response.json(
      { error: 'UNAVAILABLE' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
