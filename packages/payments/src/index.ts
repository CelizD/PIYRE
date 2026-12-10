import {
  payoutRequestSchema,
  payoutSchema,
  type PayoutRequest,
  type PayoutResult,
  type ProviderBalance,
} from '@piyre/contracts';
import { createHash } from 'node:crypto';
export interface PaymentProvider {
  readonly mode: 'sandbox';
  retrieveBalance(profileId: string): Promise<ProviderBalance>;
  createPayout(request: PayoutRequest): Promise<PayoutResult>;
  retrievePayout(profileId: string, providerRef: string): Promise<PayoutResult | null>;
}
type RecordEntry = { request: PayoutRequest; result: PayoutResult; signature: string };
/** In-memory deterministic mock, deliberately unavailable for real funds. */
export class FakeProvider implements PaymentProvider {
  readonly mode = 'sandbox' as const;
  private readonly accounts = new Map<string, bigint>();
  private readonly entries = new Map<string, RecordEntry>();
  constructor(fixtures: Readonly<Record<string, bigint>>) {
    for (const [id, balance] of Object.entries(fixtures)) {
      if (balance < 0n) throw new Error('negative fixture');
      this.accounts.set(id, balance);
    }
  }
  async retrieveBalance(profileId: string): Promise<ProviderBalance> {
    const v = this.accounts.get(profileId);
    if (v === undefined) throw new Error('Unknown fixture profile');
    return { currency: 'MXN', availableMinor: v.toString(), pendingMinor: '0' };
  }
  async createPayout(input: PayoutRequest): Promise<PayoutResult> {
    const request = payoutRequestSchema.parse(input);
    const key = request.profileId + ':' + request.idempotencyKey;
    const signature = JSON.stringify([
      request.profileId,
      request.destinationId,
      request.currency,
      request.amountMinor,
    ]);
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.signature !== signature) throw new Error('IDEMPOTENCY_CONFLICT');
      return { ...existing.result };
    }
    const v = this.accounts.get(request.profileId);
    const debit = BigInt(request.amountMinor);
    if (v === undefined || v < debit) throw new Error('INSUFFICIENT_FIXTURE_FUNDS');
    const result = payoutSchema.parse({
      providerRef: 'fake_' + createHash('sha256').update(key).digest('hex').slice(0, 32),
      status: 'SUBMITTED',
      amountMinor: request.amountMinor,
      currency: 'MXN',
    });
    this.accounts.set(request.profileId, v - debit);
    this.entries.set(key, { request, result, signature });
    return { ...result };
  }
  async retrievePayout(profileId: string, providerRef: string): Promise<PayoutResult | null> {
    const entry = [...this.entries.values()].find(
      (e) => e.request.profileId === profileId && e.result.providerRef === providerRef,
    );
    return entry ? { ...entry.result } : null;
  }
  advance(
    profileId: string,
    ref: string,
    status: 'IN_TRANSIT' | 'PAID' | 'FAILED_FINAL' | 'RETURNED',
  ): void {
    const entry = [...this.entries.values()].find(
      (e) => e.request.profileId === profileId && e.result.providerRef === ref,
    );
    if (!entry) throw new Error('Unknown fixture payout');
    if (entry.result.status === status) return;
    const current = entry.result.status;
    const permitted =
      (current === 'SUBMITTED' &&
        (status === 'IN_TRANSIT' || status === 'PAID' || status === 'FAILED_FINAL')) ||
      (current === 'IN_TRANSIT' && (status === 'PAID' || status === 'FAILED_FINAL')) ||
      (current === 'PAID' && status === 'RETURNED');
    if (!permitted) throw new Error('STATE_CONFLICT');
    if (status === 'FAILED_FINAL' || status === 'RETURNED')
      this.accounts.set(
        profileId,
        (this.accounts.get(profileId) ?? 0n) + BigInt(entry.result.amountMinor),
      );
    entry.result = { ...entry.result, status };
  }
}
