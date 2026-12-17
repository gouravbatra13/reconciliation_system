import { Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { IdempotencyService } from './idempotency.service.js';
import { PayoutService } from './payout.service.js';
import { EventType, ProcessingStatus } from './reconciliation.types.js';
import type {
  Anomaly,
  BatchReconciliationResult,
  EventProcessingResult,
  LedgerEvent,
  SkippedEvent,
} from './reconciliation.types.js';
import { RefundService } from './refund.service.js';
import { ValidationService } from './validation.service.js';

export interface ValidatedEventItem {
  event: LedgerEvent;
  amountCents: number;
}

export interface BatchIntakeResult {
  batch: BatchReconciliationResult;
  accepted_events: ValidatedEventItem[];
  replayed_results: EventProcessingResult[];
}

@Injectable()
export class ReconciliationService {
  private readonly logger = new Logger(ReconciliationService.name);

  constructor(
    private readonly validationService: ValidationService,
    private readonly idempotencyService: IdempotencyService,
    @Optional() private readonly refundService?: RefundService,
    @Optional() private readonly payoutService?: PayoutService,
  ) {}

  async processBatch(
    rawEvents: unknown[],
    batchId: string = randomUUID(),
  ): Promise<BatchIntakeResult> {
    const processedEvents: EventProcessingResult[] = [];
    const skippedEvents: SkippedEvent[] = [];
    const anomalies: Anomaly[] = [];
    const acceptedEvents: ValidatedEventItem[] = [];
    const replayedResults: EventProcessingResult[] = [];

    let rejectedCount = 0;

    for (const rawEvent of rawEvents) {
      const eventId = this.extractEventId(rawEvent);

      if (!eventId) {
        const validation = this.validationService.validate(rawEvent);
        const reason = validation.valid ? 'INVALID_EVENT' : validation.reason;
        anomalies.push({
          event_id: 'UNKNOWN',
          reason,
        });
        rejectedCount += 1;
        continue;
      }

      try {
        const decision = await this.idempotencyService.checkAndReserve(
          eventId,
          rawEvent,
        );

        if (decision.action === 'DUPLICATE') {
          skippedEvents.push({
            event_id: eventId,
            reason: 'DUPLICATE_EVENT',
          });
          replayedResults.push({
            ...decision.existingRecord.original_result,
            idempotent_replay: true,
            ...(decision.payloadMismatch ? { payload_mismatch: true } : {}),
          });
          continue;
        }

        if (decision.action === 'IN_PROGRESS') {
          skippedEvents.push({
            event_id: eventId,
            reason: 'EVENT_IN_PROGRESS',
          });
          continue;
        }

        const validation = this.validationService.validate(rawEvent);
        if (!validation.valid) {
          const rejectedResult: EventProcessingResult = {
            event_id: eventId,
            type: validation.type,
            status: ProcessingStatus.REJECTED,
            reason: validation.reason,
          };

          await this.idempotencyService.finalize(
            eventId,
            decision.reservationToken,
            decision.fingerprint,
            rejectedResult,
          );

          anomalies.push({
            event_id: eventId,
            reason: validation.reason,
          });
          rejectedCount += 1;
          continue;
        }

        if (
          this.refundService &&
          validation.event.type === EventType.PARTIAL_REFUND
        ) {
          const refundResult = await this.refundService.processRefund(
            validation.event,
          );

          if (refundResult.reason === 'REDIS_ERROR') {
            anomalies.push({
              event_id: eventId,
              reason: 'REDIS_ERROR',
            });
            rejectedCount += 1;
            continue;
          }

          const finalized = await this.idempotencyService.finalize(
            eventId,
            decision.reservationToken,
            decision.fingerprint,
            refundResult,
          );

          if (!finalized) {
            anomalies.push({
              event_id: eventId,
              reason: 'IDEMPOTENCY_CONFLICT',
            });
            rejectedCount += 1;
            continue;
          }

          if (refundResult.status === ProcessingStatus.REJECTED) {
            anomalies.push({
              event_id: eventId,
              reason: refundResult.reason ?? 'REFUND_REJECTED',
            });
            rejectedCount += 1;
          } else if (refundResult.status === ProcessingStatus.SKIPPED) {
            skippedEvents.push({
              event_id: eventId,
              reason: refundResult.reason ?? 'DUPLICATE_EVENT',
            });
          } else {
            processedEvents.push(refundResult);
          }
          continue;
        }

        if (
          this.payoutService &&
          validation.event.type === EventType.PAYOUT_DISBURSED
        ) {
          const payoutResult = await this.payoutService.processPayout(
            validation.event,
          );

          if (payoutResult.reason === 'REDIS_ERROR') {
            anomalies.push({
              event_id: eventId,
              reason: 'REDIS_ERROR',
            });
            rejectedCount += 1;
            continue;
          }

          const finalized = await this.idempotencyService.finalize(
            eventId,
            decision.reservationToken,
            decision.fingerprint,
            payoutResult,
          );

          if (!finalized) {
            anomalies.push({
              event_id: eventId,
              reason: 'IDEMPOTENCY_CONFLICT',
            });
            rejectedCount += 1;
            continue;
          }

          if (payoutResult.status === ProcessingStatus.REJECTED) {
            anomalies.push({
              event_id: eventId,
              reason: payoutResult.reason ?? 'PAYOUT_REJECTED',
            });
            rejectedCount += 1;
          } else if (payoutResult.status === ProcessingStatus.SKIPPED) {
            skippedEvents.push({
              event_id: eventId,
              reason: payoutResult.reason ?? 'SKIPPED',
            });
          } else {
            processedEvents.push(payoutResult);
          }
          continue;
        }

        const acceptedResult: EventProcessingResult = {
          event_id: validation.event.event_id,
          type: validation.event.type,
          status: ProcessingStatus.ACCEPTED,
        };

        const finalized = await this.idempotencyService.finalize(
          eventId,
          decision.reservationToken,
          decision.fingerprint,
          acceptedResult,
        );

        if (!finalized) {
          anomalies.push({
            event_id: eventId,
            reason: 'IDEMPOTENCY_CONFLICT',
          });
          rejectedCount += 1;
          continue;
        }

        processedEvents.push(acceptedResult);
        acceptedEvents.push({
          event: validation.event,
          amountCents: validation.amountCents,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(
          `Failed processing event ${eventId} in batch ${batchId}: ${message}`,
        );
        anomalies.push({
          event_id: eventId,
          reason: 'IDEMPOTENCY_UNAVAILABLE',
        });
        rejectedCount += 1;
      }
    }

    return {
      batch: {
        batch_id: batchId,
        processed_count: processedEvents.length,
        skipped_count: skippedEvents.length,
        rejected_count: rejectedCount,
        processed_events: processedEvents,
        skipped_events: skippedEvents,
        anomalies,
        completed_at: new Date().toISOString(),
      },
      accepted_events: acceptedEvents,
      replayed_results: replayedResults,
    };
  }

  private extractEventId(rawEvent: unknown): string | null {
    if (
      typeof rawEvent !== 'object' ||
      rawEvent === null ||
      Array.isArray(rawEvent)
    ) {
      return null;
    }

    const candidate = (rawEvent as Record<string, unknown>).event_id;
    if (typeof candidate !== 'string') {
      return null;
    }

    const trimmed = candidate.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
}
