import { describe, expect, it } from 'vitest';
import { hostedIdentity } from '../../packages/auth/src/hosted-config';
const valid = {
  PIYRE_MODE: 'sandbox',
  PIYRE_AUTH_HOSTED: 'true',
  COLLECTION_LIVE: 'false',
  PAYOUT_LIVE: 'false',
  PIYRE_AUTH_PROJECT_REF: 'abcdefghijklmnopqrst',
  PIYRE_AUTH_PUBLISHABLE_KEY: 'sb_publishable_fixture',
  PIYRE_AUTH_CONTACT_PEPPER: 'a'.repeat(64),
};
describe('hosted auth configuration', () => {
  it('requires explicit sandbox and project', () => {
    expect(() => hostedIdentity(valid)).not.toThrow();
    expect(() => hostedIdentity({ ...valid, PIYRE_AUTH_HOSTED: 'false' })).toThrow();
    expect(() => hostedIdentity({ ...valid, PAYOUT_LIVE: 'true' })).toThrow();
    expect(() =>
      hostedIdentity({ ...valid, PIYRE_AUTH_PROJECT_REF: 'https://other.example' }),
    ).toThrow();
    expect(() => hostedIdentity({ ...valid, PIYRE_AUTH_CONTACT_PEPPER: 'short' })).toThrow();
  });
});
