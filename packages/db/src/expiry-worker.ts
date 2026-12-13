import type pg from 'pg';

type Lease = { tenant_id: string; branch_id: string; reservation_id: string; lease_token: string };
export type ExpiryTick = 'IDLE' | 'DONE' | 'STALE' | 'RETRY';

/** Separate autocommit statements deliberately persist the lease before handling. */
export async function expiryTick(pool: pg.Pool): Promise<ExpiryTick> {
  const { rows } = await pool.query<Lease>('SELECT * FROM piyre_commands.claim_expiry()');
  const lease = rows[0];
  if (!lease) return 'IDLE';
  const args = [lease.tenant_id, lease.branch_id, lease.reservation_id, lease.lease_token];
  try {
    const result = await pool.query<{ ok: boolean }>(
      'SELECT piyre_commands.finish_expiry($1,$2,$3,$4) AS ok',
      args,
    );
    return result.rows[0]?.ok ? 'DONE' : 'STALE';
  } catch {
    // If commit was ambiguous, the token is already invalid; no duplicate terminal transition.
    const result = await pool.query<{ ok: boolean }>(
      "SELECT piyre_commands.fail_expiry($1,$2,$3,$4,'HANDLER_FAILED') AS ok",
      args,
    );
    return result.rows[0]?.ok ? 'RETRY' : 'STALE';
  }
}
export async function assertExpiryRole(pool: pg.Pool) {
  const result = await pool.query<{ allowed: boolean }>(
    "SELECT NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication AND pg_has_role(session_user,'piyre_reservation_worker','MEMBER') AND NOT pg_has_role(session_user,'piyre_event_worker','MEMBER') AND NOT pg_has_role(session_user,'piyre_request_broker','MEMBER') AND NOT pg_has_role(session_user,'piyre_actor','MEMBER') AND NOT pg_has_role(session_user,'piyre_identity_service','MEMBER') AND NOT pg_has_role(session_user,'piyre_session_service','MEMBER') AND NOT pg_has_role(session_user,'piyre_fake_psp_service','MEMBER') AS allowed FROM pg_roles WHERE rolname=session_user",
  );
  if (!result.rows[0]?.allowed) throw new Error('Dedicated expiry worker role required');
}
