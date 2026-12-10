import { z } from 'zod';
const amountPattern = /^(0|[1-9][0-9]{0,18})$/;
export const minorUnitsSchema = z
  .string()
  .regex(amountPattern)
  .refine((v) => amountPattern.test(v) && BigInt(v) <= 9223372036854775807n);
export const currencySchema = z.literal('MXN');
export const moneySchema = z
  .object({ amountMinor: minorUnitsSchema, currency: currencySchema })
  .strict();
export type MoneyWire = z.infer<typeof moneySchema>;
export const eventSchema = z
  .object({
    event_id: z.uuid(),
    schema_version: z.literal(1),
    aggregate_id: z.uuid(),
    tenant_id: z.uuid(),
    occurred_at: z.iso.datetime(),
    correlation_id: z.uuid(),
    type: z.string().regex(/^[a-z][a-z0-9_.]+$/),
    payload: z.record(z.string(), z.unknown()),
  })
  .strict();
export const errorSchema = z
  .object({
    code: z.string().regex(/^[A-Z][A-Z0-9_]+$/),
    message: z.string().min(1),
    correlationId: z.uuid(),
  })
  .strict();
export const payoutRequestSchema = z
  .object({
    profileId: z.uuid(),
    destinationId: z.uuid(),
    amountMinor: minorUnitsSchema.refine((v) => v !== '0'),
    currency: currencySchema,
    idempotencyKey: z.string().min(16).max(128),
  })
  .strict();
export const payoutStates = [
  'SUBMITTED',
  'IN_TRANSIT',
  'PAID',
  'FAILED_FINAL',
  'RETURNED',
  'UNKNOWN',
] as const;
export const payoutSchema = z
  .object({
    providerRef: z.string(),
    status: z.enum(payoutStates),
    amountMinor: minorUnitsSchema,
    currency: currencySchema,
  })
  .strict();
export type PayoutRequest = z.infer<typeof payoutRequestSchema>;
export type PayoutResult = z.infer<typeof payoutSchema>;
export const balanceSchema = z
  .object({
    pendingMinor: minorUnitsSchema,
    availableMinor: minorUnitsSchema,
    currency: currencySchema,
  })
  .strict();
export type ProviderBalance = z.infer<typeof balanceSchema>;
