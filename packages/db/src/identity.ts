import type pg from 'pg';
import type { VerifiedIdentity } from '../../auth/src/index';

/**
 * Private server boundary. Input must originate from a successful provider /user
 * call, never from HTTP request JSON. No memberships or principals are provisioned.
 * Use an independent LOGIN member of piyre_identity_service; never the migration owner.
 */
export async function persistIdentity(pool: pg.Pool, identity: VerifiedIdentity): Promise<string> {
  if (
    !/^idp:v1:[a-f0-9]{64}$/.test(identity.subject) ||
    (!identity.guest && !identity.contacts.length) ||
    (identity.guest && identity.contacts.length)
  )
    throw new Error('Invalid verified identity');
  for (const c of identity.contacts)
    if (
      !/^idp:v1:[a-f0-9]{64}$/.test(c.ref) ||
      !['EMAIL', 'PHONE'].includes(c.kind) ||
      !Number.isFinite(Date.parse(c.verifiedAt))
    )
      throw new Error('Invalid verified contact');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO piyre.users(auth_subject) VALUES($1) ON CONFLICT(auth_subject) DO NOTHING',
      [identity.subject],
    );
    const user = await client.query<{ id: string; status: string }>(
      'SELECT id,status FROM piyre.users WHERE auth_subject=$1 FOR UPDATE',
      [identity.subject],
    );
    const row = user.rows[0];
    if (!row || row.status !== 'ACTIVE') throw new Error('Identity denied');
    // Do not downgrade a formerly permanent identity into a guest.
    const old = await client.query(
      'SELECT id FROM piyre.contacts WHERE user_id=$1 AND contact_ref LIKE $2 AND verified_at IS NOT NULL',
      [row.id, 'idp:v1:%'],
    );
    if (identity.guest && old.rowCount) throw new Error('Identity denied');
    for (const c of identity.contacts)
      await client.query(
        `INSERT INTO piyre.contacts(user_id,kind,contact_ref,verified_at) VALUES($1,$2,$3,$4)
      ON CONFLICT(user_id,kind,contact_ref) DO UPDATE SET verified_at=excluded.verified_at`,
        [row.id, c.kind, c.ref, c.verifiedAt],
      );
    if (!identity.guest)
      await client.query(
        "UPDATE piyre.contacts SET verified_at=NULL WHERE user_id=$1 AND contact_ref LIKE 'idp:v1:%' AND NOT(contact_ref=ANY($2::text[]))",
        [row.id, identity.contacts.map((c) => c.ref)],
      );
    await client.query('COMMIT');
    return row.id;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
