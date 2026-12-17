import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { RedisService } from '../redis/redis.service.js';
import { ChargeService } from './charge.service.js';
import { allocateCumulativeRefund } from './domain/utils/money-allocation.util.js';
import { IdempotencyService } from './idempotency.service.js';
import { RateService } from './rate.service.js';
import { ReconciliationService } from './reconciliation.service.js';
import { EventType, ProcessingStatus } from './reconciliation.types.js';
import type {
  ChargeRecord,
  ChargeSettledEvent,
  IdempotencyRecord,
  PartnerBalanceRecord,
  PartialRefundEvent,
  RefundRecord,
} from './reconciliation.types.js';
import { RefundService } from './refund.service.js';
import { ValidationService } from './validation.service.js';

class InMemoryFullRedisAdapter {
  private readonly idempotency = new Map<string, IdempotencyRecord>();
  private readonly charges = new Map<string, ChargeRecord>();
  private readonly refunds = new Map<string, RefundRecord>();
  private readonly chargeRefundLists = new Map<string, string[]>();
  private readonly balances = new Map<string, PartnerBalanceRecord>();
  private readonly partnerIds = new Set<string>();
  public failNextRefundCall = false;
  public shouldFail = false;

  async getIdempotency(key: string): Promise<IdempotencyRecord | null> {
    this.assertAvailable();
    const rec = this.idempotency.get(key);
    return rec ? structuredClone(rec) : null;
  }

  async reserveIdempotency(
    key: string,
    record: IdempotencyRecord,
    _ttlSeconds: number,
  ): Promise<boolean> {
    this.assertAvailable();
    if (this.idempotency.has(key)) {
      return false;
    }
    this.idempotency.set(key, structuredClone(record));
    return true;
  }

  async finalizeIdempotency(
    key: string,
    expectedToken: string,
    record: IdempotencyRecord,
  ): Promise<boolean> {
    this.assertAvailable();
    const current = this.idempotency.get(key);
    if (!current || current.reservation_token !== expectedToken) {
      return false;
    }
    this.idempotency.set(key, structuredClone(record));
    return true;
  }

  async recoverStaleProcessing(
    key: string,
    expectedToken: string | undefined,
    newRecord: IdempotencyRecord,
    _ttlSeconds: number,
  ): Promise<boolean> {
    this.assertAvailable();
    const current = this.idempotency.get(key);
    if (!current) {
      this.idempotency.set(key, structuredClone(newRecord));
      return true;
    }
    if (current.status !== ProcessingStatus.PROCESSING) {
      return false;
    }
    if (expectedToken && current.reservation_token !== expectedToken) {
      return false;
    }
    this.idempotency.set(key, structuredClone(newRecord));
    return true;
  }

  async getCharge(chargeId: string): Promise<ChargeRecord | null> {
    this.assertAvailable();
    const rec = this.charges.get(chargeId);
    return rec ? structuredClone(rec) : null;
  }

  async getRefund(refundEventId: string): Promise<RefundRecord | null> {
    this.assertAvailable();
    const rec = this.refunds.get(refundEventId);
    return rec ? structuredClone(rec) : null;
  }

  async getPartnerBalance(
    partnerId: string,
  ): Promise<PartnerBalanceRecord | null> {
    this.assertAvailable();
    const rec = this.balances.get(partnerId);
    return rec ? structuredClone(rec) : null;
  }

  getTrackedPartnerIds(): string[] {
    return [...this.partnerIds];
  }

  seedPartnerBalance(balance: PartnerBalanceRecord): void {
    this.balances.set(balance.partner_id, structuredClone(balance));
    this.partnerIds.add(balance.partner_id);
  }

  async saveChargeAndCreditBalances(
    charge: ChargeRecord,
  ): Promise<'SAVED' | 'ALREADY_EXISTS'> {
    this.assertAvailable();
    if (this.charges.has(charge.charge_id)) {
      return 'ALREADY_EXISTS';
    }
    this.charges.set(charge.charge_id, structuredClone(charge));
    this.adjustPartner(
      charge.seller_id,
      charge.seller_allocated_cents,
      0,
      charge.updated_at,
    );
    this.adjustPartner(
      charge.referrer_id,
      charge.referrer_allocated_cents,
      0,
      charge.updated_at,
    );
    this.partnerIds.add(charge.seller_id);
    this.partnerIds.add(charge.referrer_id);
    return 'SAVED';
  }

  async applyRefundAtomic(params: {
    refundEventId: string;
    chargeId: string;
    refundAmountCents: number;
    timestamp: string;
    nowIso: string;
  }): Promise<
    | {
        status: 'OK';
        sellerReversalCents: number;
        referrerReversalCents: number;
        platformReversalCents: number;
        cumulativeRefundedCents: number;
      }
    | { status: 'DUPLICATE_REFUND' | 'CHARGE_NOT_FOUND' | 'OVER_REFUND' }
  > {
    this.assertAvailable();
    if (this.failNextRefundCall) {
      this.failNextRefundCall = false;
      throw new Error('Transient Redis timeout during refund');
    }

    if (this.refunds.has(params.refundEventId)) {
      return { status: 'DUPLICATE_REFUND' };
    }

    const charge = this.charges.get(params.chargeId);
    if (!charge) {
      return { status: 'CHARGE_NOT_FOUND' };
    }

    if (
      charge.total_refunded_cents + params.refundAmountCents >
      charge.original_amount_cents
    ) {
      return { status: 'OVER_REFUND' };
    }

    const alloc = allocateCumulativeRefund({
      original_amount_cents: charge.original_amount_cents,
      seller_allocated_cents: charge.seller_allocated_cents,
      referrer_allocated_cents: charge.referrer_allocated_cents,
      platform_allocated_cents: charge.platform_allocated_cents,
      previous_refunded_cents: charge.total_refunded_cents,
      previous_seller_refunded_cents: charge.cumulative_seller_refunded_cents,
      previous_referrer_refunded_cents:
        charge.cumulative_referrer_refunded_cents,
      previous_platform_refunded_cents:
        charge.cumulative_platform_refunded_cents,
      refund_amount_cents: params.refundAmountCents,
    });

    charge.total_refunded_cents = alloc.cumulative_refunded_cents;
    charge.cumulative_seller_refunded_cents =
      alloc.cumulative_seller_refunded_cents;
    charge.cumulative_referrer_refunded_cents =
      alloc.cumulative_referrer_refunded_cents;
    charge.cumulative_platform_refunded_cents =
      alloc.cumulative_platform_refunded_cents;
    charge.updated_at = params.nowIso;

    this.adjustPartner(
      charge.seller_id,
      -alloc.seller_reversal_cents,
      alloc.seller_reversal_cents,
      params.nowIso,
    );
    this.adjustPartner(
      charge.referrer_id,
      -alloc.referrer_reversal_cents,
      alloc.referrer_reversal_cents,
      params.nowIso,
    );

    const refundRecord: RefundRecord = {
      refund_event_id: params.refundEventId,
      charge_id: charge.charge_id,
      refund_amount_cents: params.refundAmountCents,
      cumulative_refunded_cents: alloc.cumulative_refunded_cents,
      seller_reversal_cents: alloc.seller_reversal_cents,
      referrer_reversal_cents: alloc.referrer_reversal_cents,
      platform_reversal_cents: alloc.platform_reversal_cents,
      status: ProcessingStatus.PROCESSED,
      timestamp: params.timestamp,
    };
    this.refunds.set(params.refundEventId, refundRecord);

    const list = this.chargeRefundLists.get(charge.charge_id) ?? [];
    list.push(params.refundEventId);
    this.chargeRefundLists.set(charge.charge_id, list);
    this.partnerIds.add(charge.seller_id);
    this.partnerIds.add(charge.referrer_id);

    return {
      status: 'OK',
      sellerReversalCents: alloc.seller_reversal_cents,
      referrerReversalCents: alloc.referrer_reversal_cents,
      platformReversalCents: alloc.platform_reversal_cents,
      cumulativeRefundedCents: alloc.cumulative_refunded_cents,
    };
  }

  private assertAvailable(): void {
    if (this.shouldFail) {
      throw new Error('Redis connection unavailable');
    }
  }

  private adjustPartner(
    partnerId: string,
    ledgerDeltaCents: number,
    refundIncrementCents: number,
    nowIso: string,
  ): void {
    const existing = this.balances.get(partnerId) ?? {
      partner_id: partnerId,
      ledger_balance_cents: 0,
      total_earnings_cents: 0,
      total_refunds_cents: 0,
      total_payouts_cents: 0,
      updated_at: nowIso,
    };
    existing.ledger_balance_cents += ledgerDeltaCents;
    if (ledgerDeltaCents > 0) {
      existing.total_earnings_cents += ledgerDeltaCents;
    }
    existing.total_refunds_cents += refundIncrementCents;
    existing.updated_at = nowIso;
    this.balances.set(partnerId, existing);
  }
}

describe('RefundService & Cumulative Refund Reconciliation', () => {
  let redis: InMemoryFullRedisAdapter;
  let chargeService: ChargeService;
  let refundService: RefundService;
  let reconciliationService: ReconciliationService;

  beforeEach(async () => {
    redis = new InMemoryFullRedisAdapter();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ValidationService,
        IdempotencyService,
        RateService,
        ChargeService,
        RefundService,
        ReconciliationService,
        {
          provide: RedisService,
          useValue: redis,
        },
      ],
    }).compile();

    chargeService = module.get<ChargeService>(ChargeService);
    refundService = module.get<RefundService>(RefundService);
    reconciliationService = module.get<ReconciliationService>(
      ReconciliationService,
    );
  });

  const makeCharge = (
    overrides: Partial<ChargeSettledEvent> = {},
  ): ChargeSettledEvent => ({
    event_id: 'evt_chg_1',
    type: EventType.CHARGE_SETTLED,
    timestamp: '2026-05-15T10:00:00Z',
    charge_id: 'chg_1',
    effective_date: '2026-05-15',
    plan_id: 'STANDARD',
    amount: '19.99',
    seller_id: 'seller_1',
    referrer_id: 'referrer_1',
    ...overrides,
  });

  const makeRefund = (
    overrides: Partial<PartialRefundEvent> = {},
  ): PartialRefundEvent => ({
    event_id: 'evt_ref_1',
    type: EventType.PARTIAL_REFUND,
    timestamp: '2026-06-15T10:00:00Z',
    charge_id: 'chg_1',
    amount: '10.00',
    ...overrides,
  });

  it('1. processes a successful partial refund', async () => {
    await chargeService.processCharge(makeCharge());
    const result = await refundService.processRefund(makeRefund());

    expect(result).toMatchObject({
      event_id: 'evt_ref_1',
      status: ProcessingStatus.PROCESSED,
    });

    const refund = await redis.getRefund('evt_ref_1');
    expect(refund).toMatchObject({
      refund_event_id: 'evt_ref_1',
      charge_id: 'chg_1',
      refund_amount_cents: 1000,
      cumulative_refunded_cents: 1000,
      seller_reversal_cents: 700,
      referrer_reversal_cents: 150,
      platform_reversal_cents: 150,
      status: ProcessingStatus.PROCESSED,
    });
  });

  it('2 & 11. full refund reverses exact original allocations', async () => {
    await chargeService.processCharge(makeCharge());
    const result = await refundService.processRefund(
      makeRefund({ amount: '19.99' }),
    );

    expect(result.status).toBe(ProcessingStatus.PROCESSED);
    const charge = await redis.getCharge('chg_1');
    expect(charge).toMatchObject({
      total_refunded_cents: 1999,
      cumulative_seller_refunded_cents: 1399,
      cumulative_referrer_refunded_cents: 300,
      cumulative_platform_refunded_cents: 300,
    });

    expect((await redis.getPartnerBalance('seller_1'))?.ledger_balance_cents).toBe(0);
    expect((await redis.getPartnerBalance('referrer_1'))?.ledger_balance_cents).toBe(0);
  });

  it('3 & 4. uses original charge rates even when refund occurs after rate schedule change', async () => {
    // May 15 STANDARD = 70/15/15; June 1 STANDARD changed to 65/20/15
    await chargeService.processCharge(makeCharge({ amount: '100.00' }));
    await refundService.processRefund(
      makeRefund({ timestamp: '2026-06-15T10:00:00Z', amount: '20.00' }),
    );

    const refund = await redis.getRefund('evt_ref_1');
    expect(refund).toMatchObject({
      seller_reversal_cents: 1400, // 70% of 20.00, NOT 65%
      referrer_reversal_cents: 300, // 15% of 20.00, NOT 20%
      platform_reversal_cents: 300,
    });
  });

  it('5 & 16. rejects refund referencing missing/unknown charge', async () => {
    const batch = await reconciliationService.processBatch([
      makeRefund({ charge_id: 'chg_missing' }),
    ]);

    expect(batch.batch.rejected_count).toBe(1);
    expect(batch.batch.anomalies).toEqual([
      { event_id: 'evt_ref_1', reason: 'CHARGE_NOT_FOUND' },
    ]);
    expect(await redis.getRefund('evt_ref_1')).toBeNull();
  });

  it('6, 8, 9 & 10. handles two consecutive partial refunds with cumulative proportional allocation and no drift', async () => {
    await chargeService.processCharge(makeCharge({ amount: '19.99' }));

    await refundService.processRefund(
      makeRefund({ event_id: 'evt_ref_1', amount: '10.00' }),
    );
    await refundService.processRefund(
      makeRefund({ event_id: 'evt_ref_2', amount: '5.00' }),
    );

    const r1 = await redis.getRefund('evt_ref_1');
    expect(r1).toMatchObject({
      seller_reversal_cents: 700,
      referrer_reversal_cents: 150,
      platform_reversal_cents: 150,
    });

    const r2 = await redis.getRefund('evt_ref_2');
    expect(r2).toMatchObject({
      cumulative_refunded_cents: 1500,
      seller_reversal_cents: 350,
      referrer_reversal_cents: 75,
      platform_reversal_cents: 75,
    });

    const charge = await redis.getCharge('chg_1');
    expect(charge).toMatchObject({
      total_refunded_cents: 1500,
      cumulative_seller_refunded_cents: 1050,
      cumulative_referrer_refunded_cents: 225,
      cumulative_platform_refunded_cents: 225,
    });
  });

  it('7 & 12. handles three partial refunds summing to full charge without exceeding original allocations', async () => {
    await chargeService.processCharge(makeCharge({ amount: '19.99' }));

    await refundService.processRefund(
      makeRefund({ event_id: 'evt_ref_1', amount: '10.00' }),
    );
    await refundService.processRefund(
      makeRefund({ event_id: 'evt_ref_2', amount: '5.00' }),
    );
    await refundService.processRefund(
      makeRefund({ event_id: 'evt_ref_3', amount: '4.99' }),
    );

    const charge = await redis.getCharge('chg_1');
    expect(charge).toMatchObject({
      total_refunded_cents: 1999,
      cumulative_seller_refunded_cents: 1399,
      cumulative_referrer_refunded_cents: 300,
      cumulative_platform_refunded_cents: 300,
    });
    expect(charge!.cumulative_seller_refunded_cents).toBeLessThanOrEqual(
      charge!.seller_allocated_cents,
    );
    expect(charge!.cumulative_referrer_refunded_cents).toBeLessThanOrEqual(
      charge!.referrer_allocated_cents,
    );
    expect(charge!.cumulative_platform_refunded_cents).toBeLessThanOrEqual(
      charge!.platform_allocated_cents,
    );
  });

  it('13 & 14. rejects over-refund and preserves existing charge and balances', async () => {
    await chargeService.processCharge(makeCharge({ amount: '19.99' }));
    await reconciliationService.processBatch([
      makeRefund({ event_id: 'evt_ref_1', amount: '10.00' }),
      makeRefund({ event_id: 'evt_ref_2', amount: '5.00' }),
    ]);

    const overBatch = await reconciliationService.processBatch([
      makeRefund({ event_id: 'evt_ref_over', amount: '5.00' }),
    ]);

    expect(overBatch.batch.rejected_count).toBe(1);
    expect(overBatch.batch.anomalies).toEqual([
      { event_id: 'evt_ref_over', reason: 'OVER_REFUND' },
    ]);

    const charge = await redis.getCharge('chg_1');
    expect(charge?.total_refunded_cents).toBe(1500);
    expect(await redis.getRefund('evt_ref_over')).toBeNull();
  });

  it('15. rejects zero or invalid refund amount', async () => {
    await chargeService.processCharge(makeCharge());

    const batch = await reconciliationService.processBatch([
      makeRefund({ event_id: 'evt_zero', amount: '0.00' }),
      makeRefund({ event_id: 'evt_neg', amount: '-1.00' }),
    ]);

    expect(batch.batch.rejected_count).toBe(2);
    expect(batch.batch.anomalies).toEqual([
      { event_id: 'evt_zero', reason: 'INVALID_AMOUNT' },
      { event_id: 'evt_neg', reason: 'INVALID_AMOUNT' },
    ]);
  });

  it('17, 18 & 19. handles duplicate refund event and same ID with different payload without double-deducting', async () => {
    await chargeService.processCharge(makeCharge());

    const first = await reconciliationService.processBatch([
      makeRefund({ event_id: 'evt_ref_dup', amount: '10.00' }),
    ]);
    expect(first.batch.processed_count).toBe(1);

    const replaySame = await reconciliationService.processBatch([
      makeRefund({ event_id: 'evt_ref_dup', amount: '10.00' }),
    ]);
    expect(replaySame.batch.skipped_events).toEqual([
      { event_id: 'evt_ref_dup', reason: 'DUPLICATE_EVENT' },
    ]);

    const replayDifferent = await reconciliationService.processBatch([
      makeRefund({ event_id: 'evt_ref_dup', amount: '5.00' }),
    ]);
    expect(replayDifferent.batch.skipped_events).toEqual([
      { event_id: 'evt_ref_dup', reason: 'DUPLICATE_EVENT' },
    ]);
    expect(replayDifferent.replayed_results[0]).toMatchObject({
      event_id: 'evt_ref_dup',
      status: ProcessingStatus.PROCESSED,
      idempotent_replay: true,
      payload_mismatch: true,
    });

    // Seller balance should only be deducted once (1399 - 700 = 699)
    expect((await redis.getPartnerBalance('seller_1'))?.ledger_balance_cents).toBe(699);
    expect((await redis.getPartnerBalance('referrer_1'))?.ledger_balance_cents).toBe(150);
  });

  it('20. returns original rejection for previously rejected refund', async () => {
    await chargeService.processCharge(makeCharge());
    const overEvent = makeRefund({ event_id: 'evt_over_replay', amount: '25.00' });

    const first = await reconciliationService.processBatch([overEvent]);
    expect(first.batch.anomalies).toEqual([
      { event_id: 'evt_over_replay', reason: 'OVER_REFUND' },
    ]);

    const second = await reconciliationService.processBatch([overEvent]);
    expect(second.batch.skipped_events).toEqual([
      { event_id: 'evt_over_replay', reason: 'DUPLICATE_EVENT' },
    ]);
    expect(second.replayed_results[0]).toMatchObject({
      event_id: 'evt_over_replay',
      status: ProcessingStatus.REJECTED,
      reason: 'OVER_REFUND',
      idempotent_replay: true,
    });
  });

  it('21, 22 & 23. updates seller and referrer balances and excludes platform from partner balances', async () => {
    await chargeService.processCharge(makeCharge());
    await refundService.processRefund(makeRefund({ amount: '10.00' }));

    const seller = await redis.getPartnerBalance('seller_1');
    const referrer = await redis.getPartnerBalance('referrer_1');

    expect(seller).toMatchObject({
      ledger_balance_cents: 699,
      total_earnings_cents: 1399,
      total_refunds_cents: 700,
    });
    expect(referrer).toMatchObject({
      ledger_balance_cents: 150,
      total_earnings_cents: 300,
      total_refunds_cents: 150,
    });
    expect(redis.getTrackedPartnerIds()).toEqual(['seller_1', 'referrer_1']);
    expect(await redis.getPartnerBalance('platform')).toBeNull();
  });

  it('24. allows refund after payout to produce a negative ledger balance', async () => {
    await chargeService.processCharge(makeCharge());
    // Simulate prior payout leaving seller_1 with 0 ledger balance
    redis.seedPartnerBalance({
      partner_id: 'seller_1',
      ledger_balance_cents: 0,
      total_earnings_cents: 1399,
      total_refunds_cents: 0,
      total_payouts_cents: 1399,
      updated_at: '2026-06-01T00:00:00Z',
    });

    const result = await refundService.processRefund(makeRefund({ amount: '10.00' }));
    expect(result.status).toBe(ProcessingStatus.PROCESSED);

    const seller = await redis.getPartnerBalance('seller_1');
    expect(seller?.ledger_balance_cents).toBe(-700);
    expect(seller?.total_refunds_cents).toBe(700);
  });

  it('25. handles seller and referrer having the same partner ID', async () => {
    await chargeService.processCharge(
      makeCharge({
        seller_id: 'partner_same',
        referrer_id: 'partner_same',
        amount: '100.00',
      }),
    );

    // 70% + 15% = 85% -> 8500 cents earned
    expect(
      (await redis.getPartnerBalance('partner_same'))?.ledger_balance_cents,
    ).toBe(8500);

    await refundService.processRefund(makeRefund({ amount: '10.00' }));

    // 700 + 150 = 850 cents reversed -> 8500 - 850 = 7650 cents
    const bal = await redis.getPartnerBalance('partner_same');
    expect(bal?.ledger_balance_cents).toBe(7650);
    expect(bal?.total_refunds_cents).toBe(850);
  });

  it('26. handles concurrent refund requests safely', async () => {
    await chargeService.processCharge(makeCharge({ amount: '100.00' }));

    // Concurrent identical event_id
    const sameIdBatches = await Promise.all([
      reconciliationService.processBatch([
        makeRefund({ event_id: 'evt_conc_1', amount: '10.00' }),
      ]),
      reconciliationService.processBatch([
        makeRefund({ event_id: 'evt_conc_1', amount: '10.00' }),
      ]),
    ]);
    const processedTotal = sameIdBatches.reduce(
      (sum, b) => sum + b.batch.processed_count,
      0,
    );
    expect(processedTotal).toBe(1);

    // Concurrent distinct refund events on same charge
    await Promise.all([
      refundService.processRefund(
        makeRefund({ event_id: 'evt_conc_2', amount: '20.00' }),
      ),
      refundService.processRefund(
        makeRefund({ event_id: 'evt_conc_3', amount: '30.00' }),
      ),
    ]);

    const charge = await redis.getCharge('chg_1');
    expect(charge?.total_refunded_cents).toBe(6000);
  });

  it('27. handles Redis failure and allows safe retry without double-reversing', async () => {
    const loggerErrorSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    await chargeService.processCharge(makeCharge({ amount: '19.99' }));
    redis.failNextRefundCall = true;

    try {
      const failedBatch = await reconciliationService.processBatch([
        makeRefund({ event_id: 'evt_retry_1', amount: '10.00' }),
      ]);
      expect(failedBatch.batch.rejected_count).toBe(1);
      expect(failedBatch.batch.anomalies).toEqual([
        { event_id: 'evt_retry_1', reason: 'REDIS_ERROR' },
      ]);
      expect(loggerErrorSpy).toHaveBeenCalled();

      // Note: simulate PROCESSING TTL expiry so retry can reserve again
      // (In real Redis, EX 30 expires; here we use a new batch or fresh idempotency)
      const retryResult = await refundService.processRefund(
        makeRefund({ event_id: 'evt_retry_1', amount: '10.00' }),
      );
      expect(retryResult.status).toBe(ProcessingStatus.PROCESSED);
      expect((await redis.getCharge('chg_1'))?.total_refunded_cents).toBe(1000);
      expect(
        (await redis.getPartnerBalance('seller_1'))?.ledger_balance_cents,
      ).toBe(699);
    } finally {
      loggerErrorSpy.mockRestore();
    }
  });
});
