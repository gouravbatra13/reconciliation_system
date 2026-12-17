import { Injectable } from '@nestjs/common';
import {
  RATE_CONFIGURATIONS,
  TOTAL_BASIS_POINTS,
} from './reconciliation.types.js';
import type { PlanId, RateSchedule } from './reconciliation.types.js';

export type RateResolutionReason =
  | 'UNKNOWN_PLAN'
  | 'NO_APPLICABLE_RATE'
  | 'INVALID_RATE_CONFIGURATION';

export type RateResolutionResult =
  | {
      ok: true;
      planId: PlanId;
      schedule: RateSchedule;
    }
  | {
      ok: false;
      reason: RateResolutionReason;
      message: string;
    };

@Injectable()
export class RateService {
  resolveRate(planId: string, effectiveDate: string): RateResolutionResult {
    if (!this.isKnownPlan(planId)) {
      return {
        ok: false,
        reason: 'UNKNOWN_PLAN',
        message: `Unknown plan_id: ${planId}`,
      };
    }

    const config = RATE_CONFIGURATIONS[planId];
    const eligibleSchedules = config.schedules
      .filter((schedule) => schedule.effective_date <= effectiveDate)
      .sort((a, b) => b.effective_date.localeCompare(a.effective_date));

    const selected = eligibleSchedules[0];
    if (!selected) {
      return {
        ok: false,
        reason: 'NO_APPLICABLE_RATE',
        message: `No rate schedule found for plan ${planId} on or before ${effectiveDate}`,
      };
    }

    const bpsSum =
      selected.seller_bps + selected.referrer_bps + selected.platform_bps;
    if (bpsSum !== TOTAL_BASIS_POINTS) {
      return {
        ok: false,
        reason: 'INVALID_RATE_CONFIGURATION',
        message: `Rate schedule for ${planId} (${selected.effective_date}) sums to ${bpsSum} bps instead of ${TOTAL_BASIS_POINTS}`,
      };
    }

    return {
      ok: true,
      planId,
      schedule: selected,
    };
  }

  private isKnownPlan(planId: string): planId is PlanId {
    return Object.prototype.hasOwnProperty.call(RATE_CONFIGURATIONS, planId);
  }
}
