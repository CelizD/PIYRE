import { describe, expect, it } from 'vitest';
import { sandboxDatabaseUrl } from '../../packages/db/src/migrations';
describe('sandbox migration target', () => {
  const local = 'postgresql://fake:fake@127.0.0.1:55432/piyre_sandbox';
  it('permits local sandbox only', () =>
    expect(sandboxDatabaseUrl({ DATABASE_URL: local })).toBe(local));
  it.each([
    'postgresql://fake:fake@db.example.test/piyre_sandbox',
    'postgresql://fake:fake@127.0.0.1:55432/production',
    local + '?options=unsafe',
  ])('rejects non-local or non-sandbox target %s', (DATABASE_URL) =>
    expect(() => sandboxDatabaseUrl({ DATABASE_URL })).toThrow(),
  );
  it('rejects live flags', () =>
    expect(() => sandboxDatabaseUrl({ DATABASE_URL: local, PAYOUT_LIVE: 'true' })).toThrow());
});
