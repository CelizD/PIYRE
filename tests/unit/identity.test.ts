import { describe, expect, it, vi } from 'vitest';
import { SupabaseIdentityProvider } from '../../packages/auth/src/index';
const user = {
  id: 'b5c5ee9b-ed1b-4b67-aa52-d104a08bacdb',
  aud: 'authenticated',
  is_anonymous: false,
  email: 'test@example.invalid',
  email_confirmed_at: '2026-01-01T00:00:00Z',
  user_metadata: { role: 'OWNER', email_verified: true },
};
const key = 'sb_publishable_fixture';
const pepper = new Uint8Array(32).fill(7);
const make = (response: unknown = user) => {
  const transport = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(response));
  return {
    transport,
    adapter: new SupabaseIdentityProvider('https://fixture.supabase.co', key, pepper, transport),
  };
};
describe('managed identity boundary', () => {
  it('trusts /user not client metadata; returns only opaque subject and contact', async () => {
    const { adapter, transport } = make();
    const id = await adapter.authenticate('fixture-access');
    expect(id.guest).toBe(false);
    expect(id.contacts).toHaveLength(1);
    expect(JSON.stringify(id)).not.toContain(user.email);
    expect(JSON.stringify(id)).not.toContain('OWNER');
    expect(transport.mock.calls[0]?.[1]?.headers).toMatchObject({
      Authorization: 'Bearer fixture-access',
    });
  });
  it('rejects unconfirmed permanent account and forged metadata', async () => {
    const { adapter } = make({ ...user, email_confirmed_at: null });
    await expect(adapter.authenticate('fixture')).rejects.toThrow('DENIED');
  });
  it('supports genuine guest without contacts and separates issuer identity', async () => {
    const { adapter } = make({ ...user, is_anonymous: true });
    const guest = await adapter.authenticate('fixture');
    expect(guest.guest).toBe(true);
    expect(guest.contacts).toEqual([]);
    const transport = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(user));
    const other = new SupabaseIdentityProvider('https://other.supabase.co', key, pepper, transport);
    expect((await other.authenticate('fixture')).subject).not.toBe(guest.subject);
  });
  it('rejects provider error without exposing raw error', async () => {
    const { adapter, transport } = make();
    transport.mockResolvedValueOnce(Response.json({ message: 'private details' }, { status: 401 }));
    await expect(adapter.authenticate('fixture')).rejects.toThrow('DENIED');
  });
  it('registration and login use explicit create_user and uniform denial', async () => {
    const { adapter, transport } = make();
    transport.mockResolvedValueOnce(Response.json({}, { status: 400 }));
    await adapter.requestCode(
      { kind: 'EMAIL', value: 'TEST@example.invalid' },
      false,
      'captcha-fixture',
    );
    expect(JSON.parse(String(transport.mock.calls[0]?.[1]?.body))).toMatchObject({
      email: 'test@example.invalid',
      create_user: false,
    });
    await adapter.requestCode(
      { kind: 'EMAIL', value: 'test@example.invalid' },
      true,
      'captcha-fixture',
    );
    expect(JSON.parse(String(transport.mock.calls[1]?.[1]?.body))).toMatchObject({
      create_user: true,
    });
  });
  it('OTP response is authenticated again and mismatched contact denied', async () => {
    const { adapter, transport } = make();
    transport.mockResolvedValueOnce(
      Response.json({
        access_token: 'fixture-access',
        refresh_token: 'fixture-refresh',
        user: { ...user, email: 'wrong@example.invalid' },
      }),
    );
    await expect(
      adapter.verifyCode({ kind: 'EMAIL', value: user.email }, '123456'),
    ).resolves.toMatchObject({ identity: { guest: false } });
    transport.mockResolvedValueOnce(
      Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh' }),
    );
    await expect(
      adapter.verifyCode({ kind: 'EMAIL', value: 'wrong@example.invalid' }, '123456'),
    ).rejects.toThrow('DENIED');
  });
  it('guest sign-in requires captcha and verified guest result', async () => {
    const { adapter, transport } = make({ ...user, is_anonymous: true });
    await expect(adapter.signInGuest('')).rejects.toThrow('INVALID');
    transport.mockResolvedValueOnce(
      Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh' }),
    );
    await expect(adapter.signInGuest('captcha-fixture')).resolves.toMatchObject({
      identity: { guest: true, contacts: [] },
    });
  });
  it('denies unsafe endpoint, secret key and malformed token', async () => {
    expect(() => new SupabaseIdentityProvider('http://fixture.supabase.co', key, pepper)).toThrow(
      'INVALID',
    );
    expect(
      () => new SupabaseIdentityProvider('https://fixture.supabase.co', 'private', pepper),
    ).toThrow('INVALID');
    const { adapter } = make();
    await expect(adapter.authenticate('bad\nheader')).rejects.toThrow('DENIED');
  });

  it('links guest contact using authenticated PUT and verifies same subject', async () => {
    const { adapter, transport } = make();
    transport.mockResolvedValueOnce(Response.json({ ...user, is_anonymous: true }));
    transport.mockResolvedValueOnce(Response.json({}));
    await adapter.requestGuestLink('guest-fixture', { kind: 'EMAIL', value: user.email });
    expect(transport.mock.calls[1]?.[1]).toMatchObject({
      method: 'PUT',
      headers: { Authorization: 'Bearer guest-fixture' },
    });
    transport.mockResolvedValueOnce(Response.json({ ...user, is_anonymous: true }));
    transport.mockResolvedValueOnce(
      Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh' }),
    );
    await expect(
      adapter.verifyGuestLink('guest-fixture', { kind: 'EMAIL', value: user.email }, '123456'),
    ).resolves.toMatchObject({ identity: { guest: false } });
  });
  it('denies linking to another subject or to an existing permanent account', async () => {
    const { adapter, transport } = make();
    await expect(
      adapter.requestGuestLink('fixture', { kind: 'EMAIL', value: user.email }),
    ).rejects.toThrow('DENIED');
    transport.mockResolvedValueOnce(
      Response.json({ ...user, is_anonymous: true, id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' }),
    );
    transport.mockResolvedValueOnce(
      Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh' }),
    );
    await expect(
      adapter.verifyGuestLink('fixture', { kind: 'EMAIL', value: user.email }, '123456'),
    ).rejects.toThrow('DENIED');
  });
});
