import { createHash } from 'node:crypto';
import { IdentityError, type VerifiedIdentity } from './index';

export type SessionProof = Readonly<{
  subject: string;
  sessionRef: string;
  assurance: 'aal1' | 'aal2';
  expiresAt: number;
  guest: boolean;
}>;

export function tokenDigest(token: string): string {
  if (typeof token !== 'string' || !token || token.length > 16384 || /\s/.test(token))
    throw new IdentityError('DENIED');
  return createHash('sha256').update(token).digest('hex');
}

/** Only call after the exact bearer has been authenticated by the trusted IdP.
 * Parsing alone is NOT token verification; the provider /user call must succeed.
 */
export function authenticatedClaims(
  token: string,
  identity: VerifiedIdentity,
  issuer: string,
  now = Date.now(),
): SessionProof {
  try {
    tokenDigest(token);
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part)))
      throw new Error();
    const c = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
    if (
      c.iss !== issuer.replace(/\/$/, '') ||
      c.aud !== 'authenticated' ||
      c.role !== 'authenticated' ||
      typeof c.sub !== 'string' ||
      !uuid.test(c.sub) ||
      typeof c.session_id !== 'string' ||
      !uuid.test(c.session_id) ||
      typeof c.exp !== 'number' ||
      !Number.isSafeInteger(c.exp) ||
      c.exp * 1000 <= now ||
      typeof c.iat !== 'number' ||
      !Number.isSafeInteger(c.iat) ||
      c.iat * 1000 > now + 60000 ||
      c.exp <= c.iat ||
      (c.aal !== 'aal1' && c.aal !== 'aal2') ||
      c.is_anonymous !== identity.guest ||
      (identity.guest && c.aal !== 'aal1') ||
      identity.subject !==
        'idp:v1:' +
          createHash('sha256')
            .update(JSON.stringify([issuer, c.sub.toLowerCase()]))
            .digest('hex')
    )
      throw new Error();
    return Object.freeze({
      subject: identity.subject,
      sessionRef: createHash('sha256')
        .update(JSON.stringify([issuer, c.session_id.toLowerCase()]))
        .digest('hex'),
      assurance: c.aal,
      expiresAt: c.exp * 1000,
      guest: identity.guest,
    });
  } catch {
    throw new IdentityError('DENIED');
  }
}

export function requireMfa(proof: SessionProof, now = Date.now()): void {
  if (proof.guest || proof.assurance !== 'aal2' || proof.expiresAt <= now)
    throw new IdentityError('DENIED');
}
