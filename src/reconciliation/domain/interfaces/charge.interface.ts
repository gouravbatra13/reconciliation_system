import type { PlanId } from './rate-schedule.interface.js';

export interface ChargeRecord {
  charge_id: string;
  original_event_id: string;
  plan_id: PlanId;
  effective_date: string;
  original_amount_cents: number;
  seller_id: string;
  referrer_id: string;
  seller_allocated_cents: number;
  referrer_allocated_cents: number;
  platform_allocated_cents: number;
  seller_rate_bps: number;
  referrer_rate_bps: number;
  platform_rate_bps: number;
  total_refunded_cents: number;
  cumulative_seller_refunded_cents: number;
  cumulative_referrer_refunded_cents: number;
  cumulative_platform_refunded_cents: number;
  created_at: string;
  updated_at: string;
}
