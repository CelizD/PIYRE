import { validateIntent, type FinancialIntent } from './financial-authorization';
import type pg from 'pg';
import {
  IdentityError,
  type IdentitySession,
  type SupabaseIdentityProvider,
} from '../../auth/src/index';
import { requireMfa, tokenDigest, type SessionProof } from '../../auth/src/session';

/** Private backend boundary: only trusted login results, never request JSON.
 * Use an independent LOGIN member of piyre_session_service; never the migration owner.
 */
export class SessionRegistry {
  constructor(
    private readonly pool: pg.Pool,
    private readonly provider: SupabaseIdentityProvider,
  ) {}

  private async transaction<T>(
    subject: string,
    fn: (c: pg.PoolClient, user: string) => Promise<T>,
  ): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const user = (
        await c.query<{ id: string }>(
          "SELECT id FROM piyre.users WHERE auth_subject=$1 AND status='ACTIVE' FOR UPDATE",
          [subject],
        )
      ).rows[0]?.id;
      if (!user) throw new IdentityError('DENIED');
      const value = await fn(c, user);
      await c.query('COMMIT');
      return value;
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally {
      c.release();
    }
  }

  private async current(
    c: pg.PoolClient,
    user: string,
    proof: SessionProof,
    bearer: string,
    refresh?: string,
  ) {
    const row = await c.query(
      'SELECT 1 FROM piyre.auth_sessions WHERE session_ref=$1 AND user_id=$2 AND access_digest=$3 AND assurance=$4 AND revoked_at IS NULL AND NOT rotating AND expires_at>clock_timestamp() AND ($5::text IS NULL OR refresh_digest=$5)',
      [
        proof.sessionRef,
        user,
        tokenDigest(bearer),
        proof.assurance,
        refresh === undefined ? null : tokenDigest(refresh),
      ],
    );
    if (row.rowCount !== 1) throw new IdentityError('DENIED');
  }

  /** Call only immediately after successful OTP/guest login and identity persistence. */
  async registerLogin(session: IdentitySession): Promise<void> {
    const proof = await this.provider.inspectSession(session.accessToken);
    if (proof.subject !== session.identity.subject) throw new IdentityError('DENIED');
    await this.transaction(proof.subject, async (c, user) => {
      const result = await c.query(
        'INSERT INTO piyre.auth_sessions(session_ref,user_id,access_digest,refresh_digest,assurance,expires_at) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
        [
          proof.sessionRef,
          user,
          tokenDigest(session.accessToken),
          tokenDigest(session.refreshToken),
          proof.assurance,
          new Date(proof.expiresAt),
        ],
      );
      if (result.rowCount !== 1) throw new IdentityError('DENIED');
    });
  }

  async authorize(bearer: string, privileged: boolean): Promise<SessionProof> {
    const proof = await this.provider.inspectSession(bearer);
    if (privileged) requireMfa(proof);
    await this.transaction(proof.subject, (c, user) => this.current(c, user, proof, bearer));
    return proof;
  }

  private async rotate(
    bearer: string,
    refresh: string | undefined,
    operation: (proof: SessionProof) => Promise<IdentitySession>,
  ): Promise<IdentitySession> {
    const before = await this.provider.inspectSession(bearer);
    // Commit reservation before any remote side effect; a crash leaves the row blocked.
    await this.transaction(before.subject, async (c, user) => {
      await this.current(c, user, before, bearer, refresh);
      await c.query('UPDATE piyre.auth_sessions SET rotating=true WHERE session_ref=$1', [
        before.sessionRef,
      ]);
    });
    try {
      const issued = await operation(before);
      const after = await this.provider.inspectSession(issued.accessToken);
      if (
        after.subject !== before.subject ||
        after.sessionRef !== before.sessionRef ||
        after.guest !== before.guest
      )
        throw new IdentityError('DENIED');
      await this.transaction(before.subject, async (c, user) => {
        const updated = await c.query(
          'UPDATE piyre.auth_sessions SET access_digest=$2,refresh_digest=$3,assurance=$4,expires_at=$5,rotating=false WHERE session_ref=$1 AND user_id=$6 AND rotating AND revoked_at IS NULL',
          [
            after.sessionRef,
            tokenDigest(issued.accessToken),
            tokenDigest(issued.refreshToken),
            after.assurance,
            new Date(after.expiresAt),
            user,
          ],
        );
        if (updated.rowCount !== 1) throw new IdentityError('DENIED');
      });
      return issued;
    } catch {
      await this.transaction(before.subject, async (c, user) => {
        await c.query(
          'UPDATE piyre.auth_sessions SET revoked_at=coalesce(revoked_at,clock_timestamp()),rotating=false WHERE session_ref=$1',
          [before.sessionRef],
        );
        await c.query(
          "INSERT INTO piyre.auth_security_events(user_id,kind) VALUES($1,'SESSION_REVOKED')",
          [user],
        );
      });
      throw new IdentityError('DENIED');
    }
  }

  async refresh(bearer: string, refresh: string): Promise<IdentitySession> {
    return this.rotate(bearer, refresh, (proof) => this.provider.refreshSession(refresh, proof));
  }

  async verifyMfa(
    bearer: string,
    factor: string,
    challenge: string,
    code: string,
  ): Promise<IdentitySession> {
    return this.rotate(bearer, undefined, () =>
      this.provider.verifyTotp(bearer, factor, challenge, code),
    );
  }

  /** TOTP verification for the exact immutable intent; ordinary AAL2/refresh never stamps it. */
  async verifyFinancialMfa(
    bearer: string,
    factor: string,
    challenge: string,
    code: string,
    intent: FinancialIntent,
  ): Promise<IdentitySession> {
    validateIntent(intent);
    const issued = await this.verifyMfa(bearer, factor, challenge, code);
    const proof = await this.provider.inspectSession(issued.accessToken);
    requireMfa(proof);
    await this.transaction(proof.subject, async (c, user) => {
      await this.current(c, user, proof, issued.accessToken);
      await c.query('SELECT piyre_authz.record_financial_stepup($1,$2,$3,$4,$5,$6,$7)', [
        proof.sessionRef,
        tokenDigest(issued.accessToken),
        intent.tenant,
        intent.profile,
        intent.resource,
        intent.version,
        intent.purpose,
      ]);
    });
    return issued;
  }

  async revoke(bearer: string, scope: 'local' | 'global', recovery = false): Promise<void> {
    if ((scope !== 'local' && scope !== 'global') || (recovery && scope !== 'global'))
      throw new IdentityError('INVALID');
    const proof = await this.provider.inspectSession(bearer);
    if (recovery) requireMfa(proof);
    await this.transaction(proof.subject, async (c, user) => {
      await this.current(c, user, proof, bearer);
      await c.query(
        'UPDATE piyre.auth_sessions SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL AND ($2::text IS NULL OR session_ref=$2)',
        [user, scope === 'global' ? null : proof.sessionRef],
      );
      await c.query('INSERT INTO piyre.auth_security_events(user_id,kind) VALUES($1,$2)', [
        user,
        recovery
          ? 'RECOVERY_REVOKED'
          : scope === 'global'
            ? 'ALL_SESSIONS_REVOKED'
            : 'SESSION_REVOKED',
      ]);
    });
    // Local revocation remains committed even if provider is unreachable.
    await this.provider.signOut(bearer, scope);
  }
}
