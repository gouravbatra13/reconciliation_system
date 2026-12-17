import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { RedisService } from '../redis/redis.service.js';
import {
  ProcessingStatus,
  RedisKeys,
} from './reconciliation.types.js';
import type {
  EventProcessingResult,
  EventType,
  IdempotencyRecord,
} from './reconciliation.types.js';

export const PROCESSING_TTL_SECONDS = 30;
export const STALE_PROCESSING_MS = 30_000;

export type ReservationDecision =
  | {
      action: 'RESERVED';
      reservationToken: string;
      fingerprint: string;
    }
  | {
      action: 'DUPLICATE';
      existingRecord: IdempotencyRecord;
      payloadMismatch: boolean;
    }
  | {
      action: 'IN_PROGRESS';
      existingRecord: IdempotencyRecord;
    };

@Injectable()
export class IdempotencyService {
  private readonly logger = new Logger(IdempotencyService.name);

  constructor(private readonly redisService: RedisService) {}

  computeFingerprint(payload: unknown): string {
    const canonical = this.canonicalize(payload);
    return createHash('sha256')
      .update(JSON.stringify(canonical) ?? 'null')
      .digest('hex');
  }

  async checkAndReserve(
    eventId: string,
    rawPayload: unknown,
    eventType: EventType | 'UNKNOWN' = 'UNKNOWN',
  ): Promise<ReservationDecision> {
    const key = RedisKeys.idempotencyRecord(eventId);
    const fingerprint = this.computeFingerprint(rawPayload);
    const reservationToken = randomUUID();
    const now = new Date().toISOString();

    const pendingRecord: IdempotencyRecord = {
      event_id: eventId,
      payload_fingerprint: fingerprint,
      status: ProcessingStatus.PROCESSING,
      reservation_token: reservationToken,
      original_result: {
        event_id: eventId,
        type: eventType,
        status: ProcessingStatus.PROCESSING,
      },
      processed_at: now,
    };

    try {
      const reserved = await this.redisService.reserveIdempotency(
        key,
        pendingRecord,
        PROCESSING_TTL_SECONDS,
      );

      if (reserved) {
        return {
          action: 'RESERVED',
          reservationToken,
          fingerprint,
        };
      }

      const existing = await this.redisService.getIdempotency(key);
      if (!existing) {
        // Key expired between SET NX and GET; retry reservation once.
        const retried = await this.redisService.reserveIdempotency(
          key,
          pendingRecord,
          PROCESSING_TTL_SECONDS,
        );
        if (retried) {
          return {
            action: 'RESERVED',
            reservationToken,
            fingerprint,
          };
        }
        const afterRetry = await this.redisService.getIdempotency(key);
        if (afterRetry) {
          return this.classifyExistingRecord(
            key,
            afterRetry,
            fingerprint,
            pendingRecord,
            reservationToken,
          );
        }
      }

      if (!existing) {
        throw new Error(
          `Unable to reserve or read idempotency record for event ${eventId}`,
        );
      }

      return this.classifyExistingRecord(
        key,
        existing,
        fingerprint,
        pendingRecord,
        reservationToken,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Idempotency check failed for event ${eventId}: ${message}`,
      );
      throw error;
    }
  }

  async finalize(
    eventId: string,
    reservationToken: string,
    fingerprint: string,
    result: EventProcessingResult,
  ): Promise<boolean> {
    const key = RedisKeys.idempotencyRecord(eventId);
    const finalizedRecord: IdempotencyRecord = {
      event_id: eventId,
      payload_fingerprint: fingerprint,
      status: result.status,
      original_result: result,
      processed_at: new Date().toISOString(),
    };

    try {
      const finalized = await this.redisService.finalizeIdempotency(
        key,
        reservationToken,
        finalizedRecord,
      );
      if (!finalized) {
        this.logger.error(
          `Failed to finalize idempotency record for event ${eventId}: reservation token mismatch or missing record`,
        );
      }
      return finalized;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Idempotency finalization failed for event ${eventId}: ${message}`,
      );
      throw error;
    }
  }

  private async classifyExistingRecord(
    key: string,
    existing: IdempotencyRecord,
    fingerprint: string,
    pendingRecord: IdempotencyRecord,
    reservationToken: string,
  ): Promise<ReservationDecision> {
    if (existing.status === ProcessingStatus.PROCESSING) {
      const ageMs = Date.now() - Date.parse(existing.processed_at);
      if (Number.isNaN(ageMs) || ageMs >= STALE_PROCESSING_MS) {
        const recovered = await this.redisService.recoverStaleProcessing(
          key,
          existing.reservation_token,
          pendingRecord,
          PROCESSING_TTL_SECONDS,
        );
        if (recovered) {
          this.logger.warn(
            `Recovered stale PROCESSING idempotency record for event ${existing.event_id}`,
          );
          return {
            action: 'RESERVED',
            reservationToken,
            fingerprint,
          };
        }
      }

      return {
        action: 'IN_PROGRESS',
        existingRecord: existing,
      };
    }

    const payloadMismatch = existing.payload_fingerprint !== fingerprint;
    if (payloadMismatch) {
      this.logger.warn(
        `Duplicate event_id=${existing.event_id} received with different payload fingerprint`,
      );
    }

    return {
      action: 'DUPLICATE',
      existingRecord: existing,
      payloadMismatch,
    };
  }

  private canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) {
      return value.map((item) => this.canonicalize(item));
    }
    if (typeof value === 'object' && value !== null) {
      const obj = value as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(obj).sort()) {
        sorted[key] = this.canonicalize(obj[key]);
      }
      return sorted;
    }
    return value;
  }
}
