export const REDIS_KEY_PREFIX = 'reconciliation' as const;

export const RedisKeys = {
  idempotencyRecord: (eventId: string): string =>
    `${REDIS_KEY_PREFIX}:idempotency:${eventId}`,

  charge: (chargeId: string): string =>
    `${REDIS_KEY_PREFIX}:charge:${chargeId}`,

  refund: (refundEventId: string): string =>
    `${REDIS_KEY_PREFIX}:refund:${refundEventId}`,

  chargeRefunds: (chargeId: string): string =>
    `${REDIS_KEY_PREFIX}:charge:${chargeId}:refunds`,

  payout: (payoutEventId: string): string =>
    `${REDIS_KEY_PREFIX}:payout:${payoutEventId}`,

  partnerBalance: (partnerId: string): string =>
    `${REDIS_KEY_PREFIX}:partner:${partnerId}:balance`,

  partnerIds: (): string => `${REDIS_KEY_PREFIX}:partners`,

  batchResult: (batchId: string): string =>
    `${REDIS_KEY_PREFIX}:batch:${batchId}`,
} as const;
