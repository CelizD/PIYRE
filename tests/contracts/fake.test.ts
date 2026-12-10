import { describe, it, expect } from 'vitest';
import { FakeProvider } from '../../packages/payments/src/index';
import { loadConfig } from '../../packages/config/src/index';
import { eventSchema, errorSchema } from '../../packages/contracts/src/index';
const profile = '00000000-0000-4000-8000-000000000001',
  destination = '00000000-0000-4000-8000-000000000002';
const request = {
  profileId: profile,
  destinationId: destination,
  currency: 'MXN' as const,
  amountMinor: '100',
  idempotencyKey: 'test-key-00000000001',
};
describe('sandbox contracts', () => {
  it('idempotent replay and changed body conflict', async () => {
    const p = new FakeProvider({ [profile]: 1000n });
    const a = await p.createPayout(request);
    expect(await p.createPayout(request)).toEqual(a);
    expect((await p.retrieveBalance(profile)).availableMinor).toBe('900');
    await expect(p.createPayout({ ...request, amountMinor: '101' })).rejects.toThrow(
      'IDEMPOTENCY_CONFLICT',
    );
  });
  it('returns only once', async () => {
    const p = new FakeProvider({ [profile]: 1000n });
    const a = await p.createPayout(request);
    p.advance(profile, a.providerRef, 'PAID');
    p.advance(profile, a.providerRef, 'RETURNED');
    p.advance(profile, a.providerRef, 'RETURNED');
    expect((await p.retrieveBalance(profile)).availableMinor).toBe('1000');
    expect(await p.retrievePayout(destination, a.providerRef)).toBeNull();
  });
  it('rejects insufficient funds', async () => {
    const p = new FakeProvider({ [profile]: 99n });
    await expect(p.createPayout(request)).rejects.toThrow('INSUFFICIENT_FIXTURE_FUNDS');
  });
  it('failure final restores once', async () => {
    const p = new FakeProvider({ [profile]: 100n });
    const a = await p.createPayout(request);
    p.advance(profile, a.providerRef, 'FAILED_FINAL');
    p.advance(profile, a.providerRef, 'FAILED_FINAL');
    expect((await p.retrieveBalance(profile)).availableMinor).toBe('100');
  });
  it('live mode denied', () => {
    expect(() => loadConfig({ PAYOUT_LIVE: 'true' })).toThrow();
    expect(() => loadConfig({ COLLECTION_LIVE: '1' })).toThrow();
    expect(() => loadConfig({ PIYRE_MODE: 'live' })).toThrow();
    expect(loadConfig({}).payoutLive).toBe(false);
  });
  it('event and error strict', () => {
    expect(eventSchema.safeParse({ event_id: profile }).success).toBe(false);
    expect(
      errorSchema.safeParse({ code: 'INVALID_REQUEST', message: 'Invalid', correlationId: profile })
        .success,
    ).toBe(true);
  });
});
