import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { RedisService } from '../redis/redis.service.js';
import { ChargeService } from './charge.service.js';
import {
  allocateCumulativeRefund,
  toPartnerBalanceResponse,
} from './domain/utils/money-allocation.util.js';
import { IdempotencyService } from './idempotency.service.js';
import { PayoutService } from './payout.service.js';
import { RateService } from './rate.service.js';
import { ReconciliationService } from './reconciliation.service.js';
import { EventType, ProcessingStatus } from './reconciliation.types.js';
import type {
  ChargeRecord,
  ChargeSettledEvent,
  IdempotencyRecord,
  PartnerBalanceRecord,
  PartialRefundEvent,
  PayoutDisbursedEvent,
  PayoutRecord,
  RefundRecord,
} from './reconciliation.types.js';
import { RefundService } from './refund.service.js';
import { ValidationService } from './validation.service.js';

class InMemoryLedgerRedisAdapter {
  private readonly idempotency = new Map<string, IdempotencyRecord>();
  private readonly charges = new Map<string, ChargeRecord>();
  private readonly refunds = new Map<string, RefundRecord>();
  private readonly payouts = new Map<string, PayoutRecord>();
  private readonly balances = new Map<string, PartnerBalanceRecord>();
  private readonly partnerIds = new Set<string>();
  public failNextPayoutCall = false;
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

  async getPartnerBalance(
    partnerId: string,
  ): Promise<PartnerBalanceRecord | null> {
    this.assertAvailable();
    const rec = this.balances.get(partnerId);
    return rec ? structuredClone(rec) : null;
  }

  async getPayout(payoutEventId: string): Promise<PayoutRecord | null> {
    this.assertAvailable();
    const rec = this.payouts.get(payoutEventId);
    return rec ? structuredClone(rec) : null;
  }

  seedBalance(balance: PartnerBalanceRecord): void {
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
    this.creditPartner(
      charge.seller_id,
      charge.seller_allocated_cents,
      charge.updated_at,
    );
    this.creditPartner(
      charge.referrer_id,
      charge.referrer_allocated_cents,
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

    this.debitRefund(charge.seller_id, alloc.seller_reversal_cents, params.nowIso);
    this.debitRefund(
      charge.referrer_id,
      alloc.referrer_reversal_cents,
      params.nowIso,
    );

    this.refunds.set(params.refundEventId, {
      refund_event_id: params.refundEventId,
      charge_id: charge.charge_id,
      refund_amount_cents: params.refundAmountCents,
      cumulative_refunded_cents: alloc.cumulative_refunded_cents,
      seller_reversal_cents: alloc.seller_reversal_cents,
      referrer_reversal_cents: alloc.referrer_reversal_cents,
      platform_reversal_cents: alloc.platform_reversal_cents,
      status: ProcessingStatus.PROCESSED,
      timestamp: params.timestamp,
    });

    return {
      status: 'OK',
      sellerReversalCents: alloc.seller_reversal_cents,
      referrerReversalCents: alloc.referrer_reversal_cents,
      platformReversalCents: alloc.platform_reversal_cents,
      cumulativeRefundedCents: alloc.cumulative_refunded_cents,
    };
  }

  async applyPayoutAtomic(params: {
    payoutEventId: string;
    partnerId: string;
    payoutAmountCents: number;
    nowIso: string;
  }): Promise<'OK' | 'DUPLICATE_PAYOUT' | 'INSUFFICIENT_BALANCE'> {
    this.assertAvailable();
    if (this.failNextPayoutCall) {
      this.failNextPayoutCall = false;
      throw new Error('Transient Redis timeout during payout');
    }

    if (this.payouts.has(params.payoutEventId)) {
      return 'DUPLICATE_PAYOUT';
    }

    const bal = this.balances.get(params.partnerId);
    if (!bal) {
      return 'INSUFFICIENT_BALANCE';
    }

    const available = Math.max(bal.ledger_balance_cents, 0);
    if (params.payoutAmountCents > available) {
      return 'INSUFFICIENT_BALANCE';
    }

    bal.ledger_balance_cents -= params.payoutAmountCents;
    bal.total_payouts_cents += params.payoutAmountCents;
    bal.updated_at = params.nowIso;

    this.payouts.set(params.payoutEventId, {
      payout_event_id: params.payoutEventId,
      partner_id: params.partnerId,
      payout_amount_cents: params.payoutAmountCents,
      processing_status: ProcessingStatus.PROCESSED,
      created_at: params.nowIso,
      updated_at: params.nowIso,
    });
    this.partnerIds.add(params.partnerId);

    return 'OK';
  }

  private assertAvailable(): void {
    if (this.shouldFail) {
      throw new Error('Redis connection unavailable');
    }
  }

  private creditPartner(
    partnerId: string,
    creditCents: number,
    nowIso: string,
  ): void {
    const bal = this.balances.get(partnerId) ?? {
      partner_id: partnerId,
      ledger_balance_cents: 0,
      total_earnings_cents: 0,
      total_refunds_cents: 0,
      total_payouts_cents: 0,
      updated_at: nowIso,
    };
    bal.ledger_balance_cents += creditCents;
    bal.total_earnings_cents += creditCents;
    bal.updated_at = nowIso;
    this.balances.set(partnerId, bal);
  }

  private debitRefund(
    partnerId: string,
    reversalCents: number,
    nowIso: string,
  ): void {
    const bal = this.balances.get(partnerId) ?? {
      partner_id: partnerId,
      ledger_balance_cents: 0,
      total_earnings_cents: 0,
      total_refunds_cents: 0,
      total_payouts_cents: 0,
      updated_at: nowIso,
    };
    bal.ledger_balance_cents -= reversalCents;
    bal.total_refunds_cents += reversalCents;
    bal.updated_at = nowIso;
    this.balances.set(partnerId, bal);
  }
}

describe('PayoutService & Clawback Recovery', () => {
  let redis: InMemoryLedgerRedisAdapter;
  let chargeService: ChargeService;
  let refundService: RefundService;
  let payoutService: PayoutService;
  let reconciliationService: ReconciliationService;

  beforeEach(async () => {
    redis = new InMemoryLedgerRedisAdapter();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ValidationService,
        IdempotencyService,
        RateService,
        ChargeService,
        RefundService,
        PayoutService,
        ReconciliationService,
        {
          provide: RedisService,
          useValue: redis,
        },
      ],
    }).compile();

    chargeService = module.get<ChargeService>(ChargeService);
    refundService = module.get<RefundService>(RefundService);
    payoutService = module.get<PayoutService>(PayoutService);
    reconciliationService = module.get<ReconciliationService>(
      ReconciliationService,
    );
  });

  const seedPartnerCents = (partnerId: string, ledgerCents: number) => {
    redis.seedBalance({
      partner_id: partnerId,
      ledger_balance_cents: ledgerCents,
      total_earnings_cents: Math.max(ledgerCents, 0),
      total_refunds_cents: ledgerCents < 0 ? -ledgerCents : 0,
      total_payouts_cents: 0,
      updated_at: '2026-01-01T00:00:00Z',
    });
  };

  const makePayout = (
    overrides: Partial<PayoutDisbursedEvent> = {},
  ): PayoutDisbursedEvent => ({
    event_id: 'evt_pay_1',
    type: EventType.PAYOUT_DISBURSED,
    timestamp: '2026-06-01T12:00:00Z',
    partner_id: 'seller_1',
    amount: '80.00',
    ...overrides,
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
    amount: '100.00',
    seller_id: 'seller_1',
    referrer_id: 'referrer_1',
    ...overrides,
  });

  const makeRefund = (
    overrides: Partial<PartialRefundEvent> = {},
  ): PartialRefundEvent => ({
    event_id: 'evt_ref_1',
    type: EventType.PARTIAL_REFUND,
    timestamp: '2026-05-20T10:00:00Z',
    charge_id: 'chg_1',
    amount: '50.00',
    ...overrides,
  });

  it('1. processes a successful payout within available balance', async () => {
    seedPartnerCents('seller_1', 10000);
    const result = await payoutService.processPayout(makePayout({ amount: '80.00' }));

    expect(result.status).toBe(ProcessingStatus.PROCESSED);
    expect(await redis.getPartnerBalance('seller_1')).toMatchObject({
      ledger_balance_cents: 2000,
      total_payouts_cents: 8000,
    });
    expect(await redis.getPayout('evt_pay_1')).toMatchObject({
      payout_event_id: 'evt_pay_1',
      partner_id: 'seller_1',
      payout_amount_cents: 8000,
      processing_status: ProcessingStatus.PROCESSED,
    });
  });

  it('2. processes payout equal to available balance', async () => {
    seedPartnerCents('seller_1', 10000);
    const result = await payoutService.processPayout(makePayout({ amount: '100.00' }));

    expect(result.status).toBe(ProcessingStatus.PROCESSED);
    expect((await redis.getPartnerBalance('seller_1'))?.ledger_balance_cents).toBe(0);
  });

  it('3. skips payout exceeding available balance without modifying state', async () => {
    seedPartnerCents('seller_1', 10000);
    const result = await payoutService.processPayout(makePayout({ amount: '120.00' }));

    expect(result).toMatchObject({
      status: ProcessingStatus.SKIPPED,
      reason: 'INSUFFICIENT_BALANCE',
    });
    expect((await redis.getPartnerBalance('seller_1'))?.ledger_balance_cents).toBe(10000);
    expect(await redis.getPayout('evt_pay_1')).toBeNull();
  });

  it('4 & 5. skips payout when balance is zero or negative', async () => {
    seedPartnerCents('seller_zero', 0);
    seedPartnerCents('seller_neg', -4000);

    const zeroRes = await payoutService.processPayout(
      makePayout({ event_id: 'evt_z', partner_id: 'seller_zero', amount: '10.00' }),
    );
    expect(zeroRes).toMatchObject({
      status: ProcessingStatus.SKIPPED,
      reason: 'INSUFFICIENT_BALANCE',
    });

    const negRes = await payoutService.processPayout(
      makePayout({ event_id: 'evt_n', partner_id: 'seller_neg', amount: '10.00' }),
    );
    expect(negRes).toMatchObject({
      status: ProcessingStatus.SKIPPED,
      reason: 'INSUFFICIENT_BALANCE',
    });
    expect((await redis.getPartnerBalance('seller_neg'))?.ledger_balance_cents).toBe(-4000);
  });

  it('6. rejects invalid payout amount', async () => {
    seedPartnerCents('seller_1', 10000);
    const batch = await reconciliationService.processBatch([
      makePayout({ event_id: 'evt_zero_amt', amount: '0.00' }),
      makePayout({ event_id: 'evt_neg_amt', amount: '-5.00' }),
    ]);

    expect(batch.batch.rejected_count).toBe(2);
    expect(batch.batch.anomalies).toEqual([
      { event_id: 'evt_zero_amt', reason: 'INVALID_AMOUNT' },
      { event_id: 'evt_neg_amt', reason: 'INVALID_AMOUNT' },
    ]);
  });

  it('7. skips payout when partner balance does not exist', async () => {
    const result = await payoutService.processPayout(
      makePayout({ partner_id: 'unknown_partner', amount: '10.00' }),
    );
    expect(result).toMatchObject({
      status: ProcessingStatus.SKIPPED,
      reason: 'INSUFFICIENT_BALANCE',
    });
  });

  it('8, 9, 10, 11, 12, 13 & 14. handles clawback creation, partial/full recovery, and payable_now/clawback_owed projections', async () => {
    // 1. Earn 100.00 via seed or charge
    seedPartnerCents('seller_1', 10000);
    // 2. Payout 100.00 -> 0.00
    await payoutService.processPayout(makePayout({ event_id: 'evt_p1', amount: '100.00' }));

    // 3. Refund reversal of 40.00 -> -40.00
    await chargeService.processCharge(
      makeCharge({
        event_id: 'evt_c_base',
        charge_id: 'chg_base',
        amount: '100.00',
        seller_id: 'seller_other',
        referrer_id: 'ref_other',
      }),
    );
    // Direct refund on a charge belonging to seller_1:
    // Let's seed a charge for seller_1 and refund so seller_1 loses 40.00
    seedPartnerCents('seller_claw', 0);
    await chargeService.processCharge(
      makeCharge({
        event_id: 'evt_c_claw',
        charge_id: 'chg_claw',
        amount: '100.00', // seller_claw gets 70.00
        seller_id: 'seller_claw',
        referrer_id: 'ref_claw',
      }),
    );
    await payoutService.processPayout(
      makePayout({ event_id: 'evt_p_claw', partner_id: 'seller_claw', amount: '70.00' }),
    );
    // Full refund of 100.00 reverses 70.00 from seller_claw -> -70.00
    await refundService.processRefund(
      makeRefund({ event_id: 'evt_r_claw', charge_id: 'chg_claw', amount: '100.00' }),
    );

    const negativeBal = (await redis.getPartnerBalance('seller_claw'))!;
    expect(toPartnerBalanceResponse(negativeBal)).toEqual({
      partner_id: 'seller_claw',
      ledger_balance: '-70.00',
      payable_now: '0.00',
      clawback_owed: '70.00',
    });

    // Partial recovery: +35.00 (70% of 50.00) -> -35.00
    await chargeService.processCharge(
      makeCharge({
        event_id: 'evt_c_rec1',
        charge_id: 'chg_rec1',
        amount: '50.00',
        seller_id: 'seller_claw',
        referrer_id: 'ref_claw',
      }),
    );
    const partialRecBal = (await redis.getPartnerBalance('seller_claw'))!;
    expect(toPartnerBalanceResponse(partialRecBal)).toEqual({
      partner_id: 'seller_claw',
      ledger_balance: '-35.00',
      payable_now: '0.00',
      clawback_owed: '35.00',
    });

    // Exact full recovery: +35.00 (70% of 50.00) -> 0.00
    await chargeService.processCharge(
      makeCharge({
        event_id: 'evt_c_rec2',
        charge_id: 'chg_rec2',
        amount: '50.00',
        seller_id: 'seller_claw',
        referrer_id: 'ref_claw',
      }),
    );
    const zeroRecBal = (await redis.getPartnerBalance('seller_claw'))!;
    expect(toPartnerBalanceResponse(zeroRecBal)).toEqual({
      partner_id: 'seller_claw',
      ledger_balance: '0.00',
      payable_now: '0.00',
      clawback_owed: '0.00',
    });

    // Exceed clawback: +7.00 (70% of 10.00) -> +7.00
    await chargeService.processCharge(
      makeCharge({
        event_id: 'evt_c_rec3',
        charge_id: 'chg_rec3',
        amount: '10.00',
        seller_id: 'seller_claw',
        referrer_id: 'ref_claw',
      }),
    );
    const positiveRecBal = (await redis.getPartnerBalance('seller_claw'))!;
    expect(toPartnerBalanceResponse(positiveRecBal)).toEqual({
      partner_id: 'seller_claw',
      ledger_balance: '7.00',
      payable_now: '7.00',
      clawback_owed: '0.00',
    });
  });

  it('15, 16, 17 & 18. handles duplicate payout, payload mismatch, and replay of skipped insufficient payout', async () => {
    seedPartnerCents('seller_1', 10000);

    const first = await reconciliationService.processBatch([
      makePayout({ event_id: 'evt_dup_p', amount: '40.00' }),
    ]);
    expect(first.batch.processed_count).toBe(1);

    const dup = await reconciliationService.processBatch([
      makePayout({ event_id: 'evt_dup_p', amount: '40.00' }),
    ]);
    expect(dup.batch.skipped_events).toEqual([
      { event_id: 'evt_dup_p', reason: 'DUPLICATE_EVENT' },
    ]);
    expect((await redis.getPartnerBalance('seller_1'))?.ledger_balance_cents).toBe(6000);

    const mismatch = await reconciliationService.processBatch([
      makePayout({ event_id: 'evt_dup_p', amount: '10.00' }),
    ]);
    expect(mismatch.replayed_results[0]).toMatchObject({
      event_id: 'evt_dup_p',
      status: ProcessingStatus.PROCESSED,
      idempotent_replay: true,
      payload_mismatch: true,
    });

    // Previously skipped insufficient payout
    const insFirst = await reconciliationService.processBatch([
      makePayout({ event_id: 'evt_ins_p', amount: '90.00' }),
    ]);
    expect(insFirst.batch.skipped_events).toEqual([
      { event_id: 'evt_ins_p', reason: 'INSUFFICIENT_BALANCE' },
    ]);

    // Even if balance later increases, replaying the same event_id returns original SKIPPED result
    seedPartnerCents('seller_1', 20000);
    const insReplay = await reconciliationService.processBatch([
      makePayout({ event_id: 'evt_ins_p', amount: '90.00' }),
    ]);
    expect(insReplay.replayed_results[0]).toMatchObject({
      event_id: 'evt_ins_p',
      status: ProcessingStatus.SKIPPED,
      reason: 'INSUFFICIENT_BALANCE',
      idempotent_replay: true,
    });
    expect((await redis.getPartnerBalance('seller_1'))?.ledger_balance_cents).toBe(20000);
  });

  it('19 & 20. handles concurrent payouts against the same balance without going negative', async () => {
    seedPartnerCents('seller_1', 10000);

    const [resA, resB] = await Promise.all([
      payoutService.processPayout(makePayout({ event_id: 'evt_conc_a', amount: '80.00' })),
      payoutService.processPayout(makePayout({ event_id: 'evt_conc_b', amount: '50.00' })),
    ]);

    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([ProcessingStatus.PROCESSED, ProcessingStatus.SKIPPED]);
    expect((await redis.getPartnerBalance('seller_1'))?.ledger_balance_cents).toBe(2000);
  });

  it('21 & 22. handles Redis failure during payout and allows safe retry', async () => {
    const loggerErrorSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    seedPartnerCents('seller_1', 10000);
    redis.failNextPayoutCall = true;

    try {
      const failed = await reconciliationService.processBatch([
        makePayout({ event_id: 'evt_pay_retry', amount: '30.00' }),
      ]);
      expect(failed.batch.rejected_count).toBe(1);
      expect(failed.batch.anomalies).toEqual([
        { event_id: 'evt_pay_retry', reason: 'REDIS_ERROR' },
      ]);
      expect(loggerErrorSpy).toHaveBeenCalled();

      // Safe retry succeeds once Redis recovers
      const retried = await payoutService.processPayout(
        makePayout({ event_id: 'evt_pay_retry', amount: '30.00' }),
      );
      expect(retried.status).toBe(ProcessingStatus.PROCESSED);
      expect((await redis.getPartnerBalance('seller_1'))?.ledger_balance_cents).toBe(7000);
    } finally {
      loggerErrorSpy.mockRestore();
    }
  });

  it('23, 24, 25, 26, 27 & 28. end-to-end charge, payout, refund, recovery, and same-partner integration', async () => {
    // Charge where seller and referrer are the same partner: 70% + 15% = 85% -> 85.00
    await chargeService.processCharge(
      makeCharge({
        event_id: 'evt_c_int',
        charge_id: 'chg_int',
        amount: '100.00',
        seller_id: 'partner_combo',
        referrer_id: 'partner_combo',
      }),
    );
    expect((await redis.getPartnerBalance('partner_combo'))?.ledger_balance_cents).toBe(8500);

    // Payout 85.00 via ReconciliationService -> 0.00
    const payoutBatch = await reconciliationService.processBatch([
      makePayout({
        event_id: 'evt_p_int',
        partner_id: 'partner_combo',
        amount: '85.00',
      }),
    ]);
    expect(payoutBatch.batch.processed_count).toBe(1);
    expect((await redis.getPartnerBalance('partner_combo'))?.ledger_balance_cents).toBe(0);

    // Refund 50.00 via ReconciliationService -> reverses 85% of 50.00 = 42.50 -> -42.50
    const refundBatch = await reconciliationService.processBatch([
      makeRefund({
        event_id: 'evt_r_int',
        charge_id: 'chg_int',
        amount: '50.00',
      }),
    ]);
    expect(refundBatch.batch.processed_count).toBe(1);

    const balAfterRefund = (await redis.getPartnerBalance('partner_combo'))!;
    expect(toPartnerBalanceResponse(balAfterRefund)).toEqual({
      partner_id: 'partner_combo',
      ledger_balance: '-42.50',
      payable_now: '0.00',
      clawback_owed: '42.50',
    });

    // New charge of 100.00 -> +85.00 -> +42.50 net
    await chargeService.processCharge(
      makeCharge({
        event_id: 'evt_c_int2',
        charge_id: 'chg_int2',
        amount: '100.00',
        seller_id: 'partner_combo',
        referrer_id: 'partner_combo',
      }),
    );
    const balFinal = (await redis.getPartnerBalance('partner_combo'))!;
    expect(toPartnerBalanceResponse(balFinal)).toEqual({
      partner_id: 'partner_combo',
      ledger_balance: '42.50',
      payable_now: '42.50',
      clawback_owed: '0.00',
    });
  });
});
