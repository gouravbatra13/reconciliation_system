import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { RedisService } from '../redis/redis.service.js';
import { ChargeService } from './charge.service.js';
import {
  allocateByLargestRemainder,
  formatCentsToDecimal,
} from './domain/utils/money-allocation.util.js';
import { RateService } from './rate.service.js';
import { EventType, ProcessingStatus } from './reconciliation.types.js';
import type {
  ChargeRecord,
  ChargeSettledEvent,
  PartnerBalanceRecord,
} from './reconciliation.types.js';

class InMemoryChargeRedisAdapter {
  private readonly charges = new Map<string, ChargeRecord>();
  private readonly balances = new Map<string, PartnerBalanceRecord>();
  private readonly partnerIds = new Set<string>();
  public shouldFail = false;

  async getCharge(chargeId: string): Promise<ChargeRecord | null> {
    if (this.shouldFail) {
      throw new Error('Redis unavailable');
    }
    const existing = this.charges.get(chargeId);
    return existing ? structuredClone(existing) : null;
  }

  async getPartnerBalance(
    partnerId: string,
  ): Promise<PartnerBalanceRecord | null> {
    if (this.shouldFail) {
      throw new Error('Redis unavailable');
    }
    const existing = this.balances.get(partnerId);
    return existing ? structuredClone(existing) : null;
  }

  getTrackedPartnerIds(): string[] {
    return [...this.partnerIds];
  }

  async saveChargeAndCreditBalances(
    charge: ChargeRecord,
  ): Promise<'SAVED' | 'ALREADY_EXISTS'> {
    if (this.shouldFail) {
      throw new Error('Redis unavailable');
    }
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

  private creditPartner(
    partnerId: string,
    creditCents: number,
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

    existing.ledger_balance_cents += creditCents;
    existing.total_earnings_cents += creditCents;
    existing.updated_at = nowIso;
    this.balances.set(partnerId, existing);
  }
}

describe('ChargeService, RateService & Largest Remainder Allocation', () => {
  let redisAdapter: InMemoryChargeRedisAdapter;
  let chargeService: ChargeService;

  beforeEach(async () => {
    redisAdapter = new InMemoryChargeRedisAdapter();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RateService,
        ChargeService,
        {
          provide: RedisService,
          useValue: redisAdapter,
        },
      ],
    }).compile();

    chargeService = module.get<ChargeService>(ChargeService);
  });

  const makeChargeEvent = (
    overrides: Partial<ChargeSettledEvent> = {},
  ): ChargeSettledEvent => ({
    event_id: 'evt_charge_1',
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

  it('1. processes STANDARD charge before June 1, 2026 (70/15/15)', async () => {
    const result = await chargeService.processCharge(makeChargeEvent());
    expect(result.status).toBe(ProcessingStatus.PROCESSED);

    const charge = await redisAdapter.getCharge('chg_1');
    expect(charge).toMatchObject({
      seller_rate_bps: 7000,
      referrer_rate_bps: 1500,
      platform_rate_bps: 1500,
      original_amount_cents: 1999,
      seller_allocated_cents: 1399,
      referrer_allocated_cents: 300,
      platform_allocated_cents: 300,
    });
  });

  it('2. processes STANDARD charge on June 1, 2026 (65/20/15)', async () => {
    const result = await chargeService.processCharge(
      makeChargeEvent({
        event_id: 'evt_june_1',
        charge_id: 'chg_june_1',
        effective_date: '2026-06-01',
        amount: '100.00',
      }),
    );
    expect(result.status).toBe(ProcessingStatus.PROCESSED);

    const charge = await redisAdapter.getCharge('chg_june_1');
    expect(charge).toMatchObject({
      seller_rate_bps: 6500,
      referrer_rate_bps: 2000,
      platform_rate_bps: 1500,
      seller_allocated_cents: 6500,
      referrer_allocated_cents: 2000,
      platform_allocated_cents: 1500,
    });
  });

  it('3. processes STANDARD charge after June 1, 2026 (65/20/15)', async () => {
    const result = await chargeService.processCharge(
      makeChargeEvent({
        event_id: 'evt_aug_1',
        charge_id: 'chg_aug_1',
        effective_date: '2026-08-15',
        amount: '100.00',
      }),
    );
    expect(result.status).toBe(ProcessingStatus.PROCESSED);

    const charge = await redisAdapter.getCharge('chg_aug_1');
    expect(charge?.seller_rate_bps).toBe(6500);
    expect(charge?.referrer_rate_bps).toBe(2000);
    expect(charge?.platform_rate_bps).toBe(1500);
  });

  it('4. processes PROMO_3WAY charge (33.33/33.33/33.34)', async () => {
    const result = await chargeService.processCharge(
      makeChargeEvent({
        event_id: 'evt_promo_1',
        charge_id: 'chg_promo_1',
        plan_id: 'PROMO_3WAY',
        effective_date: '2026-02-01',
        amount: '100.00',
      }),
    );
    expect(result.status).toBe(ProcessingStatus.PROCESSED);

    const charge = await redisAdapter.getCharge('chg_promo_1');
    expect(charge).toMatchObject({
      seller_rate_bps: 3333,
      referrer_rate_bps: 3333,
      platform_rate_bps: 3334,
      seller_allocated_cents: 3333,
      referrer_allocated_cents: 3333,
      platform_allocated_cents: 3334,
    });
  });

  it('5. handles charge amount with fractional allocation accurately', () => {
    const allocation = allocateByLargestRemainder(1999, {
      effective_date: '2026-01-01',
      seller_bps: 7000,
      referrer_bps: 1500,
      platform_bps: 1500,
    });

    expect(formatCentsToDecimal(allocation.seller_cents)).toBe('13.99');
    expect(formatCentsToDecimal(allocation.referrer_cents)).toBe('3.00');
    expect(formatCentsToDecimal(allocation.platform_cents)).toBe('3.00');
  });

  it('6. handles one-cent charge allocation on PROMO_3WAY', async () => {
    const result = await chargeService.processCharge(
      makeChargeEvent({
        event_id: 'evt_one_cent',
        charge_id: 'chg_one_cent',
        plan_id: 'PROMO_3WAY',
        effective_date: '2026-01-10',
        amount: '0.01',
      }),
    );
    expect(result.status).toBe(ProcessingStatus.PROCESSED);

    const charge = await redisAdapter.getCharge('chg_one_cent');
    expect(charge).toMatchObject({
      seller_allocated_cents: 0,
      referrer_allocated_cents: 0,
      platform_allocated_cents: 1,
    });
  });

  it('7. breaks equal remainders using Seller > Referrer > Platform priority', () => {
    // 1 cent split 3333 / 3333 / 3334 -> platform wins (3334 > 3333)
    // 2 cents split 3333 / 3333 / 3334 -> remainders: 6666, 6666, 6668 -> platform (1) + seller (1)
    const twoCents = allocateByLargestRemainder(2, {
      effective_date: '2026-01-01',
      seller_bps: 3333,
      referrer_bps: 3333,
      platform_bps: 3334,
    });
    expect(twoCents).toEqual({
      seller_cents: 1,
      referrer_cents: 0,
      platform_cents: 1,
    });

    // 1 cent split 5000 / 5000 / 0 -> equal 5000 remainders -> seller wins
    const equalTwoWay = allocateByLargestRemainder(1, {
      effective_date: '2026-01-01',
      seller_bps: 5000,
      referrer_bps: 5000,
      platform_bps: 0,
    });
    expect(equalTwoWay).toEqual({
      seller_cents: 1,
      referrer_cents: 0,
      platform_cents: 0,
    });
  });

  it('8. guarantees allocation total always equals original charge amount', () => {
    const schedules = [
      {
        effective_date: '2026-01-01',
        seller_bps: 7000,
        referrer_bps: 1500,
        platform_bps: 1500,
      },
      {
        effective_date: '2026-06-01',
        seller_bps: 6500,
        referrer_bps: 2000,
        platform_bps: 1500,
      },
      {
        effective_date: '2026-01-01',
        seller_bps: 3333,
        referrer_bps: 3333,
        platform_bps: 3334,
      },
    ];

    for (const schedule of schedules) {
      for (const cents of [1, 2, 3, 7, 19, 99, 100, 1999, 12345, 999999]) {
        const alloc = allocateByLargestRemainder(cents, schedule);
        expect(
          alloc.seller_cents + alloc.referrer_cents + alloc.platform_cents,
        ).toBe(cents);
      }
    }
  });

  it('9. rejects unknown plan', async () => {
    const result = await chargeService.processCharge(
      makeChargeEvent({ plan_id: 'UNKNOWN_PLAN' }),
    );
    expect(result).toMatchObject({
      status: ProcessingStatus.REJECTED,
      reason: 'UNKNOWN_PLAN',
    });
    expect(await redisAdapter.getCharge('chg_1')).toBeNull();
  });

  it('10. rejects effective_date earlier than the first available rate', async () => {
    const result = await chargeService.processCharge(
      makeChargeEvent({ effective_date: '2025-12-31' }),
    );
    expect(result).toMatchObject({
      status: ProcessingStatus.REJECTED,
      reason: 'NO_APPLICABLE_RATE',
    });
    expect(await redisAdapter.getCharge('chg_1')).toBeNull();
  });

  it('11. updates seller and referrer balances correctly', async () => {
    await chargeService.processCharge(makeChargeEvent());

    const sellerBalance = await redisAdapter.getPartnerBalance('seller_1');
    const referrerBalance = await redisAdapter.getPartnerBalance('referrer_1');

    expect(sellerBalance).toMatchObject({
      partner_id: 'seller_1',
      ledger_balance_cents: 1399,
      total_earnings_cents: 1399,
      total_refunds_cents: 0,
      total_payouts_cents: 0,
    });
    expect(referrerBalance).toMatchObject({
      partner_id: 'referrer_1',
      ledger_balance_cents: 300,
      total_earnings_cents: 300,
      total_refunds_cents: 0,
      total_payouts_cents: 0,
    });
  });

  it('12. does not create a platform partner balance', async () => {
    await chargeService.processCharge(makeChargeEvent());

    expect(redisAdapter.getTrackedPartnerIds()).toEqual([
      'seller_1',
      'referrer_1',
    ]);
    expect(await redisAdapter.getPartnerBalance('platform')).toBeNull();
  });

  it('13. does not overwrite an existing charge record', async () => {
    await chargeService.processCharge(makeChargeEvent({ amount: '19.99' }));
    const second = await chargeService.processCharge(
      makeChargeEvent({ event_id: 'evt_charge_2', amount: '50.00' }),
    );

    expect(second).toMatchObject({
      status: ProcessingStatus.SKIPPED,
      reason: 'DUPLICATE_CHARGE',
    });

    const charge = await redisAdapter.getCharge('chg_1');
    expect(charge?.original_event_id).toBe('evt_charge_1');
    expect(charge?.original_amount_cents).toBe(1999);
  });

  it('14. handles Redis failure without reporting a successful charge', async () => {
    const loggerErrorSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    redisAdapter.shouldFail = true;

    try {
      const result = await chargeService.processCharge(makeChargeEvent());
      expect(result).toMatchObject({
        status: ProcessingStatus.REJECTED,
        reason: 'REDIS_ERROR',
      });
      expect(loggerErrorSpy).toHaveBeenCalled();
    } finally {
      loggerErrorSpy.mockRestore();
    }
  });

  it('15. ensures duplicate charge does not credit partner balances twice', async () => {
    await chargeService.processCharge(makeChargeEvent());
    await chargeService.processCharge(
      makeChargeEvent({ event_id: 'evt_charge_dup' }),
    );

    const sellerBalance = await redisAdapter.getPartnerBalance('seller_1');
    const referrerBalance = await redisAdapter.getPartnerBalance('referrer_1');

    expect(sellerBalance?.ledger_balance_cents).toBe(1399);
    expect(referrerBalance?.ledger_balance_cents).toBe(300);
  });
});
