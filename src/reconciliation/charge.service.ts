import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import {
  allocateByLargestRemainder,
  parseDecimalToCents,
} from './domain/utils/money-allocation.util.js';
import { RateService } from './rate.service.js';
import { EventType, ProcessingStatus } from './reconciliation.types.js';
import type {
  ChargeRecord,
  ChargeSettledEvent,
  EventProcessingResult,
} from './reconciliation.types.js';

@Injectable()
export class ChargeService {
  private readonly logger = new Logger(ChargeService.name);

  constructor(
    private readonly rateService: RateService,
    private readonly redisService: RedisService,
  ) {}

  async processCharge(
    event: ChargeSettledEvent,
  ): Promise<EventProcessingResult> {
    const rateResult = this.rateService.resolveRate(
      event.plan_id,
      event.effective_date,
    );
    if (!rateResult.ok) {
      return {
        event_id: event.event_id,
        type: EventType.CHARGE_SETTLED,
        status: ProcessingStatus.REJECTED,
        reason: rateResult.reason,
      };
    }

    let amountCents: number;
    try {
      amountCents = parseDecimalToCents(event.amount);
    } catch {
      return {
        event_id: event.event_id,
        type: EventType.CHARGE_SETTLED,
        status: ProcessingStatus.REJECTED,
        reason: 'INVALID_AMOUNT',
      };
    }

    const allocation = allocateByLargestRemainder(
      amountCents,
      rateResult.schedule,
    );

    const now = new Date().toISOString();
    const chargeRecord: ChargeRecord = {
      charge_id: event.charge_id,
      original_event_id: event.event_id,
      plan_id: rateResult.planId,
      effective_date: event.effective_date,
      original_amount_cents: amountCents,
      seller_id: event.seller_id,
      referrer_id: event.referrer_id,
      seller_allocated_cents: allocation.seller_cents,
      referrer_allocated_cents: allocation.referrer_cents,
      platform_allocated_cents: allocation.platform_cents,
      seller_rate_bps: rateResult.schedule.seller_bps,
      referrer_rate_bps: rateResult.schedule.referrer_bps,
      platform_rate_bps: rateResult.schedule.platform_bps,
      total_refunded_cents: 0,
      cumulative_seller_refunded_cents: 0,
      cumulative_referrer_refunded_cents: 0,
      cumulative_platform_refunded_cents: 0,
      created_at: now,
      updated_at: now,
    };

    try {
      const saveStatus =
        await this.redisService.saveChargeAndCreditBalances(chargeRecord);

      if (saveStatus === 'ALREADY_EXISTS') {
        return {
          event_id: event.event_id,
          type: EventType.CHARGE_SETTLED,
          status: ProcessingStatus.SKIPPED,
          reason: 'DUPLICATE_CHARGE',
        };
      }

      return {
        event_id: event.event_id,
        type: EventType.CHARGE_SETTLED,
        status: ProcessingStatus.PROCESSED,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Failed to persist charge ${event.charge_id} for event ${event.event_id}: ${message}`,
      );
      return {
        event_id: event.event_id,
        type: EventType.CHARGE_SETTLED,
        status: ProcessingStatus.REJECTED,
        reason: 'REDIS_ERROR',
      };
    }
  }
}
