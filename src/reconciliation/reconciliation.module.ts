import { Module } from '@nestjs/common';
import { RedisModule } from '../redis/redis.module.js';
import { ChargeService } from './charge.service.js';
import { IdempotencyService } from './idempotency.service.js';
import { PayoutService } from './payout.service.js';
import { RateService } from './rate.service.js';
import { ReconciliationService } from './reconciliation.service.js';
import { RefundService } from './refund.service.js';
import { ValidationService } from './validation.service.js';

@Module({
  imports: [RedisModule],
  providers: [
    ValidationService,
    IdempotencyService,
    RateService,
    ChargeService,
    RefundService,
    PayoutService,
    ReconciliationService,
  ],
  exports: [
    ValidationService,
    IdempotencyService,
    RateService,
    ChargeService,
    RefundService,
    PayoutService,
    ReconciliationService,
  ],
})
export class ReconciliationModule {}
