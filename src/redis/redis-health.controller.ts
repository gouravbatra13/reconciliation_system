import { Controller, Get, HttpStatus, Res } from '@nestjs/common';
import type { Response } from 'express';
import { RedisService } from './redis.service.js';

@Controller('health/redis')
export class RedisHealthController {
  constructor(private readonly redisService: RedisService) {}

  @Get()
  async check(@Res() res: Response): Promise<Response> {
    try {
      const reply = await this.redisService.ping();
      if (reply === 'PONG') {
        return res.status(HttpStatus.OK).json({
          status: 'ok',
          redis: 'connected',
        });
      }

      return res.status(HttpStatus.SERVICE_UNAVAILABLE).json({
        status: 'error',
        redis: 'disconnected',
      });
    } catch {
      return res.status(HttpStatus.SERVICE_UNAVAILABLE).json({
        status: 'error',
        redis: 'disconnected',
      });
    }
  }
}
