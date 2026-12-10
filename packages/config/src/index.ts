import { z } from 'zod';
const forbidden = z.enum(['false', '0']).optional();
const schema = z.object({
  PIYRE_MODE: z.literal('sandbox').default('sandbox'),
  COLLECTION_LIVE: forbidden,
  PAYOUT_LIVE: forbidden,
  SCHEDULED_PAYOUTS: forbidden,
  DATABASE_URL: z.url().optional(),
});
export function loadConfig(env: Record<string, string | undefined> = process.env) {
  const parsed = schema.parse(env);
  if (parsed.DATABASE_URL && !/^postgres(ql)?:\/\//.test(parsed.DATABASE_URL))
    throw new Error('Invalid database protocol');
  return Object.freeze({
    mode: parsed.PIYRE_MODE,
    collectionLive: false,
    payoutLive: false,
    scheduledPayouts: false,
    databaseUrl: parsed.DATABASE_URL,
  });
}
