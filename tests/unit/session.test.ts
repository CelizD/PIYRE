import { describe, expect, it, vi } from 'vitest';
import { SupabaseIdentityProvider } from '../../packages/auth/src/index';
import { requireMfa } from '../../packages/auth/src/session';
const uid = 'b5c5ee9b-ed1b-4b67-aa52-d104a08bacdb';
const sid = 'b5c5ee9b-ed1b-4b67-aa52-d104a08bacdc';
const issuer = 'https://fixture.supabase.co/auth/v1';
const user = {
  id: uid,
  aud: 'authenticated',
  is_anonymous: false,
  email: 'test@example.invalid',
  email_confirmed_at: '2026-01-01T00:00:00Z',
  factors: [],
};
function jwt(extra: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return (
    'eyJhbGciOiJFUzI1NiJ9.' +
    Buffer.from(
      JSON.stringify({
        iss: issuer,
        sub: uid,
        aud: 'authenticated',
        role: 'authenticated',
        session_id: sid,
        is_anonymous: false,
        aal: 'aal1',
        iat: now,
        exp: now + 300,
        ...extra,
      }),
    ).toString('base64url') +
    '.fixture'
  );
}
const setup = () => {
  const transport = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(user));
  const provider = new SupabaseIdentityProvider(
    'https://fixture.supabase.co',
    'sb_publishable_fixture',
    new Uint8Array(32).fill(1),
    transport,
  );
  return { provider, transport };
};
describe('session provider contract (synthetic, not live JWT verification)', () => {
  it('rejects AAL1 for privileged use and accepts AAL2 following provider validation', async () => {
    const { provider } = setup();
    const awaited = await provider.inspectSession(jwt());
    expect(() => requireMfa(awaited)).toThrow('DENIED');
    requireMfa(await provider.inspectSession(jwt({ aal: 'aal2' })));
  });
  it.each([
    { iss: 'https://other.invalid' },
    { sub: sid },
    { session_id: 'bad' },
    { exp: 1 },
    { aal: 'admin' },
    { is_anonymous: true },
  ])('rejects inconsistent claims %j', async (extra) => {
    await expect(setup().provider.inspectSession(jwt(extra))).rejects.toThrow('DENIED');
  });
  it('never accepts claims if provider refuses bearer', async () => {
    const { provider, transport } = setup();
    transport.mockResolvedValueOnce(Response.json({}, { status: 401 }));
    await expect(provider.inspectSession(jwt({ aal: 'aal2' }))).rejects.toThrow('DENIED');
  });
  it('requires existing MFA for additional factor', async () => {
    const { provider, transport } = setup();
    transport
      .mockResolvedValueOnce(Response.json(user))
      .mockResolvedValueOnce(Response.json({ ...user, factors: [{ status: 'verified' }] }));
    await expect(provider.enrollTotp(jwt())).rejects.toThrow('DENIED');
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it('rejects factor path injection and malformed OTP', async () => {
    const { provider } = setup();
    await expect(provider.challengeTotp(jwt(), '../user')).rejects.toThrow('INVALID');
    await expect(provider.verifyTotp(jwt(), sid, sid, 'x')).rejects.toThrow('INVALID');
  });
  it('signout accepts empty success and uses global scope', async () => {
    const { provider, transport } = setup();
    transport
      .mockResolvedValueOnce(Response.json(user))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await provider.signOut(jwt(), 'global');
    expect(String(transport.mock.calls[1]?.[0])).toContain('logout?scope=global');
  });
});
