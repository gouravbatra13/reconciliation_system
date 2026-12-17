export type PlanId = 'STANDARD' | 'PROMO_3WAY';

export interface RateSchedule {
  effective_date: string;
  seller_bps: number;
  referrer_bps: number;
  platform_bps: number;
}

export interface RateConfiguration {
  plan_id: PlanId;
  schedules: readonly RateSchedule[];
}
