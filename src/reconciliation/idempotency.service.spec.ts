import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { RedisService } from '../redis/redis.service.js';
import { IdempotencyService } from './idempotency.service.js';
import { ReconciliationService } from './reconciliation.service.js';
import {
  EventType,
  ProcessingStatus,
  RedisKeys,
} from './reconciliation.types.js';
import type { IdempotencyRecord } from './reconciliation.types.js';
import { ValidationService } from './validation.service.js';

class InMemoryRedisAdapter {
  private readonly store = new Map<string, IdempotencyRecord>();
  public shouldFail = false;

  async getIdempotency(key: string): Promise<IdempotencyRecord | null> {
    if (this.shouldFail) {
      throw new Error('Redis connection unavailable');
    }
    const existing = this.store.get(key);
    return existing ? structuredClone(existing) : null;
  }

  async reserveIdempotency(
    key: string,
    record: IdempotencyRecord,
    _ttlSeconds: number,
  ): Promise<boolean> {
    if (this.shouldFail) {
      throw new Error('Redis connection unavailable');
    }
    if (this.store.has(key)) {
      return false;
    }
    this.store.set(key, structuredClone(record));
    return true;
  }

  async finalizeIdempotency(
    key: string,
    expectedToken: string,
    record: IdempotencyRecord,
  ): Promise<boolean> {
    if (this.shouldFail) {
      throw new Error('Redis connection unavailable');
    }
    const current = this.store.get(key);
    if (!current || current.reservation_token !== expectedToken) {
      return false;
    }
    this.store.set(key, structuredClone(record));
    return true;
  }

  async recoverStaleProcessing(
    key: string,
    expectedToken: string | undefined,
    newRecord: IdempotencyRecord,
    _ttlSeconds: number,
  ): Promise<boolean> {
    if (this.shouldFail) {
      throw new Error('Redis connection unavailable');
    }
    const current = this.store.get(key);
    if (!current) {
      this.store.set(key, structuredClone(newRecord));
      return true;
    }
    if (current.status !== ProcessingStatus.PROCESSING) {
      return false;
    }
    if (expectedToken && current.reservation_token !== expectedToken) {
      return false;
    }
    this.store.set(key, structuredClone(newRecord));
    return true;
  }

  seed(key: string, record: IdempotencyRecord): void {
    this.store.set(key, structuredClone(record));
  }
}

describe('IdempotencyService & ReconciliationService Intake', () => {
  let redisAdapter: InMemoryRedisAdapter;
  let idempotencyService: IdempotencyService;
  let reconciliationService: ReconciliationService;
  let validationService: ValidationService;

  beforeEach(async () => {
    redisAdapter = new InMemoryRedisAdapter();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ValidationService,
        IdempotencyService,
        ReconciliationService,
        {
          provide: RedisService,
          useValue: redisAdapter,
        },
      ],
    }).compile();

    idempotencyService = module.get<IdempotencyService>(IdempotencyService);
    reconciliationService = module.get<ReconciliationService>(
      ReconciliationService,
    );
    validationService = module.get<ValidationService>(ValidationService);
  });

  const sampleEvent = (overrides: Record<string, unknown> = {}) => ({
    event_id: 'evt_100',
    type: EventType.PARTIAL_REFUND,
    timestamp: '2026-01-16T12:00:00Z',
    charge_id: 'chg_100',
    amount: '25.00',
    ...overrides,
  });

  it('1. reserves the first event successfully', async () => {
    const decision = await idempotencyService.checkAndReserve(
      'evt_100',
      sampleEvent(),
    );

    expect(decision.action).toBe('RESERVED');
    const stored = await redisAdapter.getIdempotency(
      RedisKeys.idempotencyRecord('evt_100'),
    );
    expect(stored?.status).toBe(ProcessingStatus.PROCESSING);
  });

  it('2 & 3. detects duplicate event ID and returns original stored result', async () => {
    const event = sampleEvent();
    const first = await reconciliationService.processBatch([event], 'batch_1');
    expect(first.batch.processed_count).toBe(1);
    expect(first.accepted_events).toHaveLength(1);

    const second = await reconciliationService.processBatch([event], 'batch_2');
    expect(second.batch.processed_count).toBe(0);
    expect(second.batch.skipped_count).toBe(1);
    expect(second.batch.skipped_events).toEqual([
      { event_id: 'evt_100', reason: 'DUPLICATE_EVENT' },
    ]);
    expect(second.replayed_results[0]).toMatchObject({
      event_id: 'evt_100',
      status: ProcessingStatus.ACCEPTED,
      idempotent_replay: true,
    });
    expect(second.accepted_events).toHaveLength(0);
  });

  it('4. handles same ID with different payload as duplicate without overwriting', async () => {
    const original = sampleEvent({ amount: '25.00' });
    const mutated = sampleEvent({ amount: '99.99' });

    await reconciliationService.processBatch([original], 'batch_1');
    const replay = await reconciliationService.processBatch(
      [mutated],
      'batch_2',
    );

    expect(replay.batch.skipped_events).toEqual([
      { event_id: 'evt_100', reason: 'DUPLICATE_EVENT' },
    ]);
    expect(replay.replayed_results[0]).toMatchObject({
      event_id: 'evt_100',
      status: ProcessingStatus.ACCEPTED,
      idempotent_replay: true,
      payload_mismatch: true,
    });

    const stored = await redisAdapter.getIdempotency(
      RedisKeys.idempotencyRecord('evt_100'),
    );
    expect(stored?.payload_fingerprint).toBe(
      idempotencyService.computeFingerprint(original),
    );
  });

  it('5 & 6. stores rejection for invalid first event and replays original rejection without re-validating', async () => {
    const invalidEvent = sampleEvent({
      event_id: 'evt_bad_1',
      amount: '-5.00',
    });

    const first = await reconciliationService.processBatch(
      [invalidEvent],
      'batch_1',
    );
    expect(first.batch.rejected_count).toBe(1);
    expect(first.batch.anomalies).toEqual([
      { event_id: 'evt_bad_1', reason: 'INVALID_AMOUNT' },
    ]);

    const validateSpy = vi.spyOn(validationService, 'validate');
    const second = await reconciliationService.processBatch(
      [invalidEvent],
      'batch_2',
    );

    expect(validateSpy).not.toHaveBeenCalled();
    expect(second.batch.skipped_events).toEqual([
      { event_id: 'evt_bad_1', reason: 'DUPLICATE_EVENT' },
    ]);
    expect(second.replayed_results[0]).toMatchObject({
      event_id: 'evt_bad_1',
      status: ProcessingStatus.REJECTED,
      reason: 'INVALID_AMOUNT',
      idempotent_replay: true,
    });
  });

  it('7. allows only one reservation for concurrent requests with the same event ID', async () => {
    const event = sampleEvent({ event_id: 'evt_concurrent' });

    const decisions = await Promise.all([
      idempotencyService.checkAndReserve('evt_concurrent', event),
      idempotencyService.checkAndReserve('evt_concurrent', event),
      idempotencyService.checkAndReserve('evt_concurrent', event),
    ]);

    const reservedCount = decisions.filter(
      (d) => d.action === 'RESERVED',
    ).length;
    const inProgressCount = decisions.filter(
      (d) => d.action === 'IN_PROGRESS',
    ).length;

    expect(reservedCount).toBe(1);
    expect(inProgressCount).toBe(2);
  });

  it('8. recovers stale PROCESSING record safely', async () => {
    const key = RedisKeys.idempotencyRecord('evt_stale');
    const staleTime = new Date(Date.now() - 60_000).toISOString();

    redisAdapter.seed(key, {
      event_id: 'evt_stale',
      payload_fingerprint: 'old_fp',
      status: ProcessingStatus.PROCESSING,
      reservation_token: 'old_token',
      original_result: {
        event_id: 'evt_stale',
        type: EventType.PARTIAL_REFUND,
        status: ProcessingStatus.PROCESSING,
      },
      processed_at: staleTime,
    });

    const decision = await idempotencyService.checkAndReserve(
      'evt_stale',
      sampleEvent({ event_id: 'evt_stale' }),
    );

    expect(decision.action).toBe('RESERVED');
    if (decision.action === 'RESERVED') {
      expect(decision.reservationToken).not.toBe('old_token');
    }
  });

  it('9. handles Redis failure appropriately', async () => {
    const loggerErrorSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    redisAdapter.shouldFail = true;

    try {
      await expect(
        idempotencyService.checkAndReserve('evt_fail', sampleEvent()),
      ).rejects.toThrow('Redis connection unavailable');

      const batchResult = await reconciliationService.processBatch([
        sampleEvent({ event_id: 'evt_fail' }),
      ]);
      expect(batchResult.batch.rejected_count).toBe(1);
      expect(batchResult.batch.anomalies).toEqual([
        { event_id: 'evt_fail', reason: 'IDEMPOTENCY_UNAVAILABLE' },
      ]);
      expect(loggerErrorSpy).toHaveBeenCalled();
    } finally {
      loggerErrorSpy.mockRestore();
    }
  });
});
