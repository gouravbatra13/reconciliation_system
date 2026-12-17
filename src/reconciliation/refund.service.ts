import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import { parseDecimalToCents } from './domain/utils/money-allocation.util.js';
import { EventType, ProcessingStatus } from './reconciliation.types.js';
import type {
  EventProcessingResult,
  PartialRefundEvent,
} from './reconciliation.types.js';

@Injectable()
export class RefundService {
  private readonly logger = new Logger(RefundService.name);

  constructor(private readonly redisService: RedisService) {}

  async processRefund(
    event: PartialRefundEvent,
  ): Promise<EventProcessingResult> {
    let refundAmountCents: number;
    try {
      refundAmountCents = parseDecimalToCents(event.amount);
    } catch {
      return {
        event_id: event.event_id,
        type: EventType.PARTIAL_REFUND,
        status: ProcessingStatus.REJECTED,
        reason: 'INVALID_AMOUNT',
      };
    }

    try {
      const outcome = await this.redisService.applyRefundAtomic({
        refundEventId: event.event_id,
        chargeId: event.charge_id,
        refundAmountCents,
        timestamp: event.timestamp,
        nowIso: new Date().toISOString(),
      });

      switch (outcome.status) {
        case 'OK':
          return {
            event_id: event.event_id,
            type: EventType.PARTIAL_REFUND,
            status: ProcessingStatus.PROCESSED,
          };
        case 'DUPLICATE_REFUND':
          return {
            event_id: event.event_id,
            type: EventType.PARTIAL_REFUND,
            status: ProcessingStatus.SKIPPED,
            reason: 'DUPLICATE_EVENT',
          };
        case 'CHARGE_NOT_FOUND':
          return {
            event_id: event.event_id,
            type: EventType.PARTIAL_REFUND,
            status: ProcessingStatus.REJECTED,
            reason: 'CHARGE_NOT_FOUND',
          };
        case 'OVER_REFUND':
          return {
            event_id: event.event_id,
            type: EventType.PARTIAL_REFUND,
            status: ProcessingStatus.REJECTED,
            reason: 'OVER_REFUND',
          };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Failed to process refund ${event.event_id} for charge ${event.charge_id}: ${message}`,
      );
      return {
        event_id: event.event_id,
        type: EventType.PARTIAL_REFUND,
        status: ProcessingStatus.REJECTED,
        reason: 'REDIS_ERROR',
      };
    }
  }
}
