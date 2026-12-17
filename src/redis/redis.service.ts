import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
import type { ChargeRecord } from '../reconciliation/domain/interfaces/charge.interface.js';
import type { IdempotencyRecord } from '../reconciliation/domain/interfaces/idempotency.interface.js';
import type { PartnerBalanceRecord } from '../reconciliation/domain/interfaces/partner-balance.interface.js';
import type { PayoutRecord } from '../reconciliation/domain/interfaces/payout.interface.js';
import type { RefundRecord } from '../reconciliation/domain/interfaces/refund.interface.js';
import {
  REDIS_KEY_PREFIX,
  RedisKeys,
} from '../reconciliation/domain/constants/redis-keys.constants.js';

const FINALIZE_IDEMPOTENCY_LUA = `
local current = redis.call('GET', KEYS[1])
if not current then
  return 0
end
local decoded = cjson.decode(current)
if decoded['reservation_token'] ~= ARGV[1] then
  return 0
end
redis.call('SET', KEYS[1], ARGV[2])
return 1
`;

const RECOVER_STALE_PROCESSING_LUA = `
local current = redis.call('GET', KEYS[1])
if not current then
  local ok = redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]), 'NX')
  if ok then return 1 else return 0 end
end
local decoded = cjson.decode(current)
if decoded['status'] ~= 'PROCESSING' then
  return 0
end
if ARGV[1] ~= '' and decoded['reservation_token'] ~= ARGV[1] then
  return 0
end
redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]))
return 1
`;

const SAVE_CHARGE_AND_CREDIT_BALANCES_LUA = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  return 0
end

local function credit_partner(balance_key, partner_id, credit_cents, now_iso)
  local raw = redis.call('GET', balance_key)
  local bal
  if raw then
    bal = cjson.decode(raw)
  else
    bal = {
      partner_id = partner_id,
      ledger_balance_cents = 0,
      total_earnings_cents = 0,
      total_refunds_cents = 0,
      total_payouts_cents = 0,
      updated_at = now_iso
    }
  end
  bal['ledger_balance_cents'] = bal['ledger_balance_cents'] + credit_cents
  bal['total_earnings_cents'] = bal['total_earnings_cents'] + credit_cents
  bal['updated_at'] = now_iso
  redis.call('SET', balance_key, cjson.encode(bal))
end

redis.call('SET', KEYS[1], ARGV[1])
credit_partner(KEYS[2], ARGV[2], tonumber(ARGV[3]), ARGV[6])
credit_partner(KEYS[3], ARGV[4], tonumber(ARGV[5]), ARGV[6])
redis.call('SADD', KEYS[4], ARGV[2], ARGV[4])
return 1
`;

const APPLY_REFUND_ATOMIC_LUA = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  return {'DUPLICATE_REFUND'}
end

local charge_raw = redis.call('GET', KEYS[2])
if not charge_raw then
  return {'CHARGE_NOT_FOUND'}
end

local charge = cjson.decode(charge_raw)
local refund_cents = tonumber(ARGV[2])
local orig_amount = tonumber(charge['original_amount_cents'])
local new_cum = tonumber(charge['total_refunded_cents']) + refund_cents

if new_cum > orig_amount then
  return {'OVER_REFUND'}
end

local orig_seller = tonumber(charge['seller_allocated_cents'])
local orig_referrer = tonumber(charge['referrer_allocated_cents'])
local orig_platform = tonumber(charge['platform_allocated_cents'])

local function make_bucket(name, priority, orig_alloc)
  local scaled = new_cum * orig_alloc
  return {
    name = name,
    priority = priority,
    floor = math.floor(scaled / orig_amount),
    rem = scaled % orig_amount,
    max = orig_alloc
  }
end

local buckets = {
  make_bucket('seller', 0, orig_seller),
  make_bucket('referrer', 1, orig_referrer),
  make_bucket('platform', 2, orig_platform)
}

local floor_sum = buckets[1].floor + buckets[2].floor + buckets[3].floor
local remaining = new_cum - floor_sum

local sorted = { buckets[1], buckets[2], buckets[3] }
table.sort(sorted, function(a, b)
  if a.rem ~= b.rem then
    return a.rem > b.rem
  end
  return a.priority < b.priority
end)

for i = 1, 3 do
  if remaining <= 0 then break end
  if sorted[i].floor < sorted[i].max then
    sorted[i].floor = sorted[i].floor + 1
    remaining = remaining - 1
  end
end

local cum_seller = buckets[1].floor
local cum_referrer = buckets[2].floor
local cum_platform = buckets[3].floor

local seller_rev = cum_seller - tonumber(charge['cumulative_seller_refunded_cents'])
local referrer_rev = cum_referrer - tonumber(charge['cumulative_referrer_refunded_cents'])
local platform_rev = cum_platform - tonumber(charge['cumulative_platform_refunded_cents'])

local now_iso = ARGV[4]

local function debit_partner(partner_id, debit_cents)
  local bal_key = ARGV[5] .. ':partner:' .. partner_id .. ':balance'
  local raw = redis.call('GET', bal_key)
  local bal
  if raw then
    bal = cjson.decode(raw)
  else
    bal = {
      partner_id = partner_id,
      ledger_balance_cents = 0,
      total_earnings_cents = 0,
      total_refunds_cents = 0,
      total_payouts_cents = 0,
      updated_at = now_iso
    }
  end
  bal['ledger_balance_cents'] = bal['ledger_balance_cents'] - debit_cents
  bal['total_refunds_cents'] = bal['total_refunds_cents'] + debit_cents
  bal['updated_at'] = now_iso
  redis.call('SET', bal_key, cjson.encode(bal))
end

charge['total_refunded_cents'] = new_cum
charge['cumulative_seller_refunded_cents'] = cum_seller
charge['cumulative_referrer_refunded_cents'] = cum_referrer
charge['cumulative_platform_refunded_cents'] = cum_platform
charge['updated_at'] = now_iso

local refund_record = {
  refund_event_id = ARGV[1],
  charge_id = charge['charge_id'],
  refund_amount_cents = refund_cents,
  cumulative_refunded_cents = new_cum,
  seller_reversal_cents = seller_rev,
  referrer_reversal_cents = referrer_rev,
  platform_reversal_cents = platform_rev,
  status = 'PROCESSED',
  timestamp = ARGV[3]
}

debit_partner(charge['seller_id'], seller_rev)
debit_partner(charge['referrer_id'], referrer_rev)

redis.call('SET', KEYS[2], cjson.encode(charge))
redis.call('SET', KEYS[1], cjson.encode(refund_record))
redis.call('RPUSH', KEYS[3], ARGV[1])
redis.call('SADD', KEYS[4], charge['seller_id'], charge['referrer_id'])

return {'OK', tostring(seller_rev), tostring(referrer_rev), tostring(platform_rev), tostring(new_cum)}
`;

const APPLY_PAYOUT_ATOMIC_LUA = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  return 'DUPLICATE_PAYOUT'
end

local bal_raw = redis.call('GET', KEYS[2])
if not bal_raw then
  return 'INSUFFICIENT_BALANCE'
end

local bal = cjson.decode(bal_raw)
local ledger_cents = tonumber(bal['ledger_balance_cents'])
local payout_cents = tonumber(ARGV[3])
local available_cents = math.max(ledger_cents, 0)

if payout_cents > available_cents then
  return 'INSUFFICIENT_BALANCE'
end

local now_iso = ARGV[4]
bal['ledger_balance_cents'] = ledger_cents - payout_cents
bal['total_payouts_cents'] = tonumber(bal['total_payouts_cents']) + payout_cents
bal['updated_at'] = now_iso

local payout_record = {
  payout_event_id = ARGV[1],
  partner_id = ARGV[2],
  payout_amount_cents = payout_cents,
  processing_status = 'PROCESSED',
  created_at = now_iso,
  updated_at = now_iso
}

redis.call('SET', KEYS[2], cjson.encode(bal))
redis.call('SET', KEYS[1], cjson.encode(payout_record))
redis.call('SADD', KEYS[3], ARGV[2])

return 'OK'
`;

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly client: Redis;

  constructor(private readonly configService: ConfigService) {
    const host = this.configService.get<string>('REDIS_HOST', 'localhost');
    const port = Number(this.configService.get<string>('REDIS_PORT', '6379'));
    const password = this.configService.get<string>('REDIS_PASSWORD');
    const db = Number(this.configService.get<string>('REDIS_DB', '0'));

    this.client = new Redis({
      host,
      port,
      password: password || undefined,
      db,
      commandTimeout: 2000,
      enableOfflineQueue: false,
      retryStrategy: (times) => Math.min(times * 200, 3000),
    });

    this.client.on('connect', () => {
      this.logger.log(`Connecting to Redis at ${host}:${port}`);
    });

    this.client.on('ready', () => {
      this.logger.log('Redis connection established');
    });

    this.client.on('error', (error: Error) => {
      this.logger.error(`Redis error: ${error.message}`);
    });

    this.client.on('close', () => {
      this.logger.warn('Redis connection closed');
    });
  }

  getClient(): Redis {
    return this.client;
  }

  async ping(): Promise<string> {
    return this.client.ping();
  }

  async getIdempotency(key: string): Promise<IdempotencyRecord | null> {
    const raw = await this.client.get(key);
    if (!raw) {
      return null;
    }
    return JSON.parse(raw) as IdempotencyRecord;
  }

  async reserveIdempotency(
    key: string,
    record: IdempotencyRecord,
    ttlSeconds: number,
  ): Promise<boolean> {
    const result = await this.client.set(
      key,
      JSON.stringify(record),
      'EX',
      ttlSeconds,
      'NX',
    );
    return result === 'OK';
  }

  async finalizeIdempotency(
    key: string,
    expectedToken: string,
    record: IdempotencyRecord,
  ): Promise<boolean> {
    const result = await this.client.eval(
      FINALIZE_IDEMPOTENCY_LUA,
      1,
      key,
      expectedToken,
      JSON.stringify(record),
    );
    return Number(result) === 1;
  }

  async recoverStaleProcessing(
    key: string,
    expectedToken: string | undefined,
    newRecord: IdempotencyRecord,
    ttlSeconds: number,
  ): Promise<boolean> {
    const result = await this.client.eval(
      RECOVER_STALE_PROCESSING_LUA,
      1,
      key,
      expectedToken ?? '',
      JSON.stringify(newRecord),
      String(ttlSeconds),
    );
    return Number(result) === 1;
  }

  async getCharge(chargeId: string): Promise<ChargeRecord | null> {
    const raw = await this.client.get(RedisKeys.charge(chargeId));
    if (!raw) {
      return null;
    }
    return JSON.parse(raw) as ChargeRecord;
  }

  async getPartnerBalance(
    partnerId: string,
  ): Promise<PartnerBalanceRecord | null> {
    const raw = await this.client.get(RedisKeys.partnerBalance(partnerId));
    if (!raw) {
      return null;
    }
    return JSON.parse(raw) as PartnerBalanceRecord;
  }

  async getRefund(refundEventId: string): Promise<RefundRecord | null> {
    const raw = await this.client.get(RedisKeys.refund(refundEventId));
    if (!raw) {
      return null;
    }
    return JSON.parse(raw) as RefundRecord;
  }

  async getPayout(payoutEventId: string): Promise<PayoutRecord | null> {
    const raw = await this.client.get(RedisKeys.payout(payoutEventId));
    if (!raw) {
      return null;
    }
    return JSON.parse(raw) as PayoutRecord;
  }

  async applyPayoutAtomic(params: {
    payoutEventId: string;
    partnerId: string;
    payoutAmountCents: number;
    nowIso: string;
  }): Promise<'OK' | 'DUPLICATE_PAYOUT' | 'INSUFFICIENT_BALANCE'> {
    const code = (await this.client.eval(
      APPLY_PAYOUT_ATOMIC_LUA,
      3,
      RedisKeys.payout(params.payoutEventId),
      RedisKeys.partnerBalance(params.partnerId),
      RedisKeys.partnerIds(),
      params.payoutEventId,
      params.partnerId,
      String(params.payoutAmountCents),
      params.nowIso,
    )) as string;

    if (
      code === 'OK' ||
      code === 'DUPLICATE_PAYOUT' ||
      code === 'INSUFFICIENT_BALANCE'
    ) {
      return code;
    }

    throw new Error(`Unexpected payout Lua response: ${String(code)}`);
  }

  async applyRefundAtomic(params: {
    refundEventId: string;
    chargeId: string;
    refundAmountCents: number;
    timestamp: string;
    nowIso: string;
  }): Promise<
    | {
        status: 'OK';
        sellerReversalCents: number;
        referrerReversalCents: number;
        platformReversalCents: number;
        cumulativeRefundedCents: number;
      }
    | { status: 'DUPLICATE_REFUND' | 'CHARGE_NOT_FOUND' | 'OVER_REFUND' }
  > {
    const raw = (await this.client.eval(
      APPLY_REFUND_ATOMIC_LUA,
      4,
      RedisKeys.refund(params.refundEventId),
      RedisKeys.charge(params.chargeId),
      RedisKeys.chargeRefunds(params.chargeId),
      RedisKeys.partnerIds(),
      params.refundEventId,
      String(params.refundAmountCents),
      params.timestamp,
      params.nowIso,
      REDIS_KEY_PREFIX,
    )) as string[];

    const code = raw[0];
    if (code === 'OK') {
      return {
        status: 'OK',
        sellerReversalCents: Number(raw[1]),
        referrerReversalCents: Number(raw[2]),
        platformReversalCents: Number(raw[3]),
        cumulativeRefundedCents: Number(raw[4]),
      };
    }

    if (
      code === 'DUPLICATE_REFUND' ||
      code === 'CHARGE_NOT_FOUND' ||
      code === 'OVER_REFUND'
    ) {
      return { status: code };
    }

    throw new Error(`Unexpected refund Lua response: ${String(code)}`);
  }

  async saveChargeAndCreditBalances(
    charge: ChargeRecord,
  ): Promise<'SAVED' | 'ALREADY_EXISTS'> {
    const result = await this.client.eval(
      SAVE_CHARGE_AND_CREDIT_BALANCES_LUA,
      4,
      RedisKeys.charge(charge.charge_id),
      RedisKeys.partnerBalance(charge.seller_id),
      RedisKeys.partnerBalance(charge.referrer_id),
      RedisKeys.partnerIds(),
      JSON.stringify(charge),
      charge.seller_id,
      String(charge.seller_allocated_cents),
      charge.referrer_id,
      String(charge.referrer_allocated_cents),
      charge.updated_at,
    );
    return Number(result) === 1 ? 'SAVED' : 'ALREADY_EXISTS';
  }

  async onModuleDestroy(): Promise<void> {
    if (this.client.status === 'ready' || this.client.status === 'connect') {
      await this.client.quit();
      this.logger.log('Redis connection closed gracefully');
      return;
    }

    this.client.disconnect();
    this.logger.log('Redis client disconnected');
  }
}
