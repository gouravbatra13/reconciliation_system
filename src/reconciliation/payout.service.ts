import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import { parseDecimalToCents } from './domain/utils/money-allocation.util.js';
import { EventType, ProcessingStatus } from './reconciliation.types.js';
import type {
  EventProcessingResult,
  PayoutDisbursedEvent,
} from './reconciliation.types.js';

@Injectable()
export class PayoutService {
  private readonly logger = new Logger(PayoutService.name);

  constructor(private readonly redisService: RedisService) {}

  async processPayout(
    event: PayoutDisbursedEvent,
  ): Promise<EventProcessingResult> {
    let payoutAmountCents: number;
    try {
      payoutAmountCents = parseDecimalToCents(event.amount);
    } catch {
      return {
        event_id: event.event_id,
        type: EventType.PAYOUT_DISBURSED,
        status: ProcessingStatus.REJECTED,
        reason: 'INVALID_AMOUNT',
      };
    }

    try {
      const outcome = await this.redisService.applyPayoutAtomic({
        payoutEventId: event.event_id,
        partnerId: event.partner_id,
        payoutAmountCents,
        nowIso: new Date().toISOString(),
      });

      switch (outcome) {
        case 'OK':
          return {
            event_id: event.event_id,
            type: EventType.PAYOUT_DISBURSED,
            status: ProcessingStatus.PROCESSED,
          };
        case 'DUPLICATE_PAYOUT':
          return {
            event_id: event.event_id,
            type: EventType.PAYOUT_DISBURSED,
            status: ProcessingStatus.SKIPPED,
            reason: 'DUPLICATE_EVENT',
          };
        case 'INSUFFICIENT_BALANCE':
          return {
            event_id: event.event_id,
            type: EventType.PAYOUT_DISBURSED,
            status: ProcessingStatus.SKIPPED,
            reason: 'INSUFFICIENT_BALANCE',
          };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Failed to process payout ${event.event_id} for partner ${event.partner_id}: ${message}`,
      );
      return {
        event_id: event.event_id,
        type: EventType.PAYOUT_DISBURSED,
        status: ProcessingStatus.REJECTED,
        reason: 'REDIS_ERROR',
      };
    }
  }
}
