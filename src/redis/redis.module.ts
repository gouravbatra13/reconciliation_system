import { Module } from '@nestjs/common';
import { RedisHealthController } from './redis-health.controller.js';
import { RedisService } from './redis.service.js';

@Module({
  controllers: [RedisHealthController],
  providers: [RedisService],
  exports: [RedisService],
})
export class RedisModule {}
