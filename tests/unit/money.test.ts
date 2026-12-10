import { describe, it, expect } from 'vitest';
import {
  money,
  parseMoney,
  serializeMoney,
  addMoney,
  subtractMoney,
  basisPoints,
  withdrawable,
} from '../../packages/finance/src/index';
describe('Money exact', () => {
  it('roundtrips exact cents', () =>
    expect(
      serializeMoney(parseMoney({ amountMinor: '9007199254740993', currency: 'MXN' })).amountMinor,
    ).toBe('9007199254740993'));
  it.each(['-1', '1.2', '1e3', '01', 'NaN', '9223372036854775808'])('rejects %s', (v) =>
    expect(() => parseMoney({ amountMinor: v, currency: 'MXN' })).toThrow(),
  );
  it('rejects numeric wire and other currency', () => {
    expect(() => parseMoney({ amountMinor: 1, currency: 'MXN' })).toThrow();
    expect(() => parseMoney({ amountMinor: '1', currency: 'USD' })).toThrow();
  });
  it('adds and subtracts', () => {
    expect(addMoney(money(3n), money(2n)).amountMinor).toBe(5n);
    expect(subtractMoney(money(3n), money(2n)).amountMinor).toBe(1n);
    expect(() => subtractMoney(money(1n), money(2n))).toThrow();
  });
  it('rounds half up', () => expect(basisPoints(money(1n), 5000n).amountMinor).toBe(1n));
  it('AT-041 arithmetic reference, not integration', () => {
    expect(withdrawable(money(80n), money(90n), money(80n), false).amountMinor).toBe(10n);
    expect(withdrawable(money(80n), money(10n), money(0n), false).amountMinor).toBe(10n);
    expect(withdrawable(money(80n), money(90n), money(0n), true).amountMinor).toBe(0n);
  });
});
