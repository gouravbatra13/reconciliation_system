import type {
  PlanId,
  RateConfiguration,
} from '../interfaces/rate-schedule.interface.js';

export const TOTAL_BASIS_POINTS = 10_000;

export const RATE_CONFIGURATIONS: Record<PlanId, RateConfiguration> = {
  STANDARD: {
    plan_id: 'STANDARD',
    schedules: [
      {
        effective_date: '2026-01-01',
        seller_bps: 7000,
        referrer_bps: 1500,
        platform_bps: 1500,
      },
      {
        effective_date: '2026-06-01',
        seller_bps: 6500,
        referrer_bps: 2000,
        platform_bps: 1500,
      },
    ],
  },
  PROMO_3WAY: {
    plan_id: 'PROMO_3WAY',
    schedules: [
      {
        effective_date: '2026-01-01',
        seller_bps: 3333,
        referrer_bps: 3333,
        platform_bps: 3334,
      },
    ],
  },
};
