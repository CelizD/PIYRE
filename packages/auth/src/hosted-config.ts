import { SupabaseIdentityProvider } from './index';

/** Explicit opt-in for a dedicated sandbox IdP. Never fall back to an unrelated project. */
export function hostedIdentity(
  env: Record<string, string | undefined> = process.env,
): SupabaseIdentityProvider {
  if (
    env.PIYRE_MODE !== 'sandbox' ||
    env.PIYRE_AUTH_HOSTED !== 'true' ||
    env.COLLECTION_LIVE !== 'false' ||
    env.PAYOUT_LIVE !== 'false'
  )
    throw new Error('Hosted sandbox identity disabled');
  const ref = env.PIYRE_AUTH_PROJECT_REF;
  const key = env.PIYRE_AUTH_PUBLISHABLE_KEY;
  const pepper = env.PIYRE_AUTH_CONTACT_PEPPER;
  if (!ref || !/^[a-z0-9]{20}$/.test(ref) || !key || !pepper || !/^[a-f0-9]{64}$/.test(pepper))
    throw new Error('Invalid hosted identity configuration');
  return new SupabaseIdentityProvider(
    'https://' + ref + '.supabase.co',
    key,
    Buffer.from(pepper, 'hex'),
  );
}
