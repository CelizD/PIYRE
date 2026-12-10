import { moneySchema, type MoneyWire } from '@piyre/contracts';
export type Money = Readonly<{ amountMinor: bigint; currency: 'MXN' }>;
export function money(amountMinor: bigint): Money {
  moneySchema.parse({ amountMinor: amountMinor.toString(), currency: 'MXN' });
  return Object.freeze({ amountMinor, currency: 'MXN' });
}
export function parseMoney(value: unknown): Money {
  const v = moneySchema.parse(value);
  return money(BigInt(v.amountMinor));
}
export function serializeMoney(v: Money): MoneyWire {
  return moneySchema.parse({ amountMinor: v.amountMinor.toString(), currency: v.currency });
}
export function addMoney(a: Money, b: Money): Money {
  if (a.currency !== b.currency) throw new Error('Currency mismatch');
  return money(a.amountMinor + b.amountMinor);
}
export function subtractMoney(a: Money, b: Money): Money {
  if (a.currency !== b.currency) throw new Error('Currency mismatch');
  return money(a.amountMinor - b.amountMinor);
}
export function basisPoints(a: Money, bps: bigint): Money {
  if (bps < 0n || bps > 10000n) throw new RangeError('Invalid bps');
  return money((a.amountMinor * bps + 5000n) / 10000n);
}
// Pure F00 reference only. No persistence, concurrency or real provider assertions.
export function withdrawable(
  local: Money,
  provider: Money,
  unreflected: Money,
  blocked: boolean,
): Money {
  const coverage =
    provider.amountMinor > unreflected.amountMinor
      ? provider.amountMinor - unreflected.amountMinor
      : 0n;
  return money(blocked ? 0n : local.amountMinor < coverage ? local.amountMinor : coverage);
}
