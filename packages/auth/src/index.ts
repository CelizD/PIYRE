import { createHash, createHmac } from 'node:crypto';
import { authenticatedClaims, requireMfa, type SessionProof } from './session';

export const moduleDescription = 'Identidad gestionada; sin autorización implícita';
export type Contact = { kind: 'EMAIL' | 'PHONE'; value: string };
export type VerifiedIdentity = Readonly<{
  subject: string;
  guest: boolean;
  contacts: ReadonlyArray<{ kind: Contact['kind']; ref: string; verifiedAt: string }>;
}>;
export type IdentitySession = Readonly<{
  accessToken: string;
  refreshToken: string;
  identity: VerifiedIdentity;
}>;
export class IdentityError extends Error {
  constructor(public readonly code: 'INVALID' | 'DENIED' | 'UNAVAILABLE') {
    super(code);
  }
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new IdentityError('DENIED');
  return value as Record<string, unknown>;
}
function contact(value: Contact): Contact {
  if (value.kind === 'EMAIL') {
    const email = value.value.trim().toLowerCase();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      throw new IdentityError('INVALID');
    return { kind: 'EMAIL', value: email };
  }
  if (value.kind !== 'PHONE' || !/^\+[1-9]\d{7,14}$/.test(value.value))
    throw new IdentityError('INVALID');
  return value;
}
function date(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    !Number.isFinite(Date.parse(value)) ||
    Date.parse(value) > Date.now() + 60_000
  )
    return null;
  return new Date(value).toISOString();
}
function opaque(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 16384 || /\s/.test(value))
    throw new IdentityError('DENIED');
  return value;
}
export interface IdentityProvider {
  requestCode(input: Contact, register: boolean, captcha: string): Promise<void>;
  verifyCode(input: Contact, code: string): Promise<IdentitySession>;
  signInGuest(captcha: string): Promise<IdentitySession>;
  authenticate(accessToken: string): Promise<VerifiedIdentity>;
}
/** Server-side adapter; no credentials or user metadata are persisted or trusted. */
export class SupabaseIdentityProvider implements IdentityProvider {
  private readonly endpoint: URL;
  private readonly issuer: string;
  constructor(
    projectUrl: string,
    private readonly publishableKey: string,
    private readonly contactPepper: Uint8Array,
    private readonly transport: typeof fetch = fetch,
  ) {
    const url = new URL(projectUrl);
    if (
      url.protocol !== 'https:' ||
      !/^[a-z0-9-]+\.supabase\.co$/.test(url.hostname) ||
      url.port ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      !publishableKey.startsWith('sb_publishable_') ||
      contactPepper.byteLength < 32
    )
      throw new IdentityError('INVALID');
    this.endpoint = new URL('/auth/v1/', url);
    this.issuer = this.endpoint.href;
  }
  private async request(
    path: string,
    body?: Record<string, unknown>,
    token?: string,
    method?: 'PUT' | 'DELETE',
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      apikey: this.publishableKey,
      'Content-Type': 'application/json',
    };
    if (token !== undefined) headers.Authorization = 'Bearer ' + opaque(token);
    try {
      const response = await this.transport(new URL(path, this.endpoint), {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok)
        throw new IdentityError(
          response.status === 429 || response.status >= 500 ? 'UNAVAILABLE' : 'DENIED',
        );
      return response.status === 204 ? null : await response.json();
    } catch (e) {
      if (e instanceof IdentityError) throw e;
      throw new IdentityError('UNAVAILABLE');
    }
  }
  async requestCode(input: Contact, register: boolean, captcha: string): Promise<void> {
    const c = contact(input);
    if (!captcha || captcha.length > 8192) throw new IdentityError('INVALID');
    try {
      await this.request('otp', {
        [c.kind.toLowerCase()]: c.value,
        create_user: register,
        gotrue_meta_security: { captcha_token: captcha },
      });
    } catch (e) {
      // Uniform result on provider denial to avoid account enumeration.
      if (!(e instanceof IdentityError) || e.code !== 'DENIED') throw e;
    }
  }
  async verifyCode(input: Contact, code: string): Promise<IdentitySession> {
    const c = contact(input);
    if (!/^\d{6}$/.test(code)) throw new IdentityError('INVALID');
    const result = await this.session(
      await this.request('verify', {
        [c.kind.toLowerCase()]: c.value,
        token: code,
        type: c.kind === 'EMAIL' ? 'email' : 'sms',
      }),
    );
    const ref = this.contactRef(result.identity.subject, c);
    if (
      result.identity.guest ||
      !result.identity.contacts.some((x) => x.kind === c.kind && x.ref === ref)
    )
      throw new IdentityError('DENIED');
    return result;
  }
  async signInGuest(captcha: string): Promise<IdentitySession> {
    if (!captcha || captcha.length > 8192) throw new IdentityError('INVALID');
    const result = await this.session(
      await this.request('signup', { gotrue_meta_security: { captcha_token: captcha } }),
    );
    if (!result.identity.guest) throw new IdentityError('DENIED');
    return result;
  }
  /** Request linking a verified contact to the current anonymous identity.
   * The provider, not PIYRE, sends and verifies the challenge.
   */
  async requestGuestLink(accessToken: string, input: Contact): Promise<void> {
    const c = contact(input);
    const current = await this.authenticate(accessToken);
    if (!current.guest) throw new IdentityError('DENIED');
    await this.request('user', { [c.kind.toLowerCase()]: c.value }, accessToken, 'PUT');
  }

  async verifyGuestLink(
    accessToken: string,
    input: Contact,
    code: string,
  ): Promise<IdentitySession> {
    const c = contact(input);
    if (!/^\d{6}$/.test(code)) throw new IdentityError('INVALID');
    const before = await this.authenticate(accessToken);
    if (!before.guest) throw new IdentityError('DENIED');
    const result = await this.session(
      await this.request(
        'verify',
        {
          [c.kind.toLowerCase()]: c.value,
          token: code,
          type: c.kind === 'EMAIL' ? 'email_change' : 'phone_change',
        },
        accessToken,
      ),
    );
    if (
      result.identity.guest ||
      result.identity.subject !== before.subject ||
      !result.identity.contacts.some(
        (x) => x.kind === c.kind && x.ref === this.contactRef(before.subject, c),
      )
    ) {
      throw new IdentityError('DENIED');
    }
    return result;
  }

  /** Provider validates the exact bearer before using its signed session claims. */
  async inspectSession(accessToken: string): Promise<SessionProof> {
    return authenticatedClaims(accessToken, await this.authenticate(accessToken), this.issuer);
  }

  async refreshSession(refreshToken: string, before: SessionProof): Promise<IdentitySession> {
    const result = await this.session(
      await this.request('token?grant_type=refresh_token', {
        refresh_token: opaque(refreshToken),
      }),
    );
    const after = await this.inspectSession(result.accessToken);
    if (
      after.subject !== before.subject ||
      after.sessionRef !== before.sessionRef ||
      after.assurance !== before.assurance ||
      after.guest !== before.guest ||
      result.refreshToken === refreshToken
    )
      throw new IdentityError('DENIED');
    return result;
  }

  async signOut(accessToken: string, scope: 'local' | 'global'): Promise<void> {
    if (scope !== 'local' && scope !== 'global') throw new IdentityError('INVALID');
    await this.inspectSession(accessToken);
    await this.request('logout?scope=' + scope, {}, accessToken);
  }

  async enrollTotp(accessToken: string): Promise<{ factorId: string; uri: string }> {
    const proof = await this.inspectSession(accessToken);
    if (proof.guest) throw new IdentityError('DENIED');
    const user = object(await this.request('user', undefined, accessToken));
    if (!Array.isArray(user.factors)) throw new IdentityError('DENIED');
    // Adding a factor to an account with an existing factor requires AAL2.
    if (user.factors.some((f) => object(f).status === 'verified')) requireMfa(proof);
    const data = object(await this.request('factors', { factor_type: 'totp' }, accessToken));
    const uri = object(data.totp).uri;
    if (typeof uri !== 'string' || !uri.startsWith('otpauth://totp/') || uri.length > 4096)
      throw new IdentityError('DENIED');
    return { factorId: this.factorId(data.id), uri };
  }

  private factorId(id: unknown): string {
    if (
      typeof id !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)
    )
      throw new IdentityError('INVALID');
    return id;
  }

  async challengeTotp(accessToken: string, factorId: string): Promise<string> {
    const proof = await this.inspectSession(accessToken);
    if (proof.guest) throw new IdentityError('DENIED');
    const data = object(
      await this.request('factors/' + this.factorId(factorId) + '/challenge', {}, accessToken),
    );
    return this.factorId(data.id);
  }

  async verifyTotp(
    accessToken: string,
    factorId: string,
    challengeId: string,
    code: string,
  ): Promise<IdentitySession> {
    if (!/^\d{6}$/.test(code)) throw new IdentityError('INVALID');
    const before = await this.inspectSession(accessToken);
    if (before.guest) throw new IdentityError('DENIED');
    const result = await this.session(
      await this.request(
        'factors/' + this.factorId(factorId) + '/verify',
        {
          challenge_id: this.factorId(challengeId),
          code,
        },
        accessToken,
      ),
    );
    const after = await this.inspectSession(result.accessToken);
    requireMfa(after);
    if (after.subject !== before.subject || after.sessionRef !== before.sessionRef)
      throw new IdentityError('DENIED');
    return result;
  }

  private async session(raw: unknown): Promise<IdentitySession> {
    const data = object(raw);
    const accessToken = opaque(data.access_token);
    const refreshToken = opaque(data.refresh_token);
    return { accessToken, refreshToken, identity: await this.authenticate(accessToken) };
  }
  private contactRef(subject: string, c: Contact): string {
    return (
      'idp:v1:' +
      createHmac('sha256', this.contactPepper)
        .update(JSON.stringify([subject, c.kind, c.value]))
        .digest('hex')
    );
  }
  async authenticate(accessToken: string): Promise<VerifiedIdentity> {
    const user = object(await this.request('user', undefined, accessToken));
    if (
      typeof user.id !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(user.id) ||
      user.aud !== 'authenticated' ||
      typeof user.is_anonymous !== 'boolean'
    )
      throw new IdentityError('DENIED');
    const subject =
      'idp:v1:' +
      createHash('sha256')
        .update(JSON.stringify([this.issuer, user.id.toLowerCase()]))
        .digest('hex');
    const contacts: Array<{ kind: Contact['kind']; ref: string; verifiedAt: string }> = [];
    if (!user.is_anonymous) {
      for (const [kind, value, confirmed] of [
        ['EMAIL', user.email, user.email_confirmed_at],
        ['PHONE', user.phone, user.phone_confirmed_at],
      ] as const) {
        const verifiedAt = date(confirmed);
        if (typeof value === 'string' && value && verifiedAt) {
          const c = contact({
            kind,
            value: kind === 'PHONE' && !value.startsWith('+') ? '+' + value : value,
          });
          contacts.push({ kind, ref: this.contactRef(subject, c), verifiedAt });
        }
      }
      if (!contacts.length) throw new IdentityError('DENIED');
    }
    return Object.freeze({
      subject,
      guest: user.is_anonymous,
      contacts: Object.freeze(contacts.map((c) => Object.freeze(c))),
    });
  }
}
