import { TOTAL_BASIS_POINTS } from '../constants/rate-schedule.constants.js';
import type {
  PartnerBalanceRecord,
  PartnerBalanceResponse,
} from '../interfaces/partner-balance.interface.js';
import type { RateSchedule } from '../interfaces/rate-schedule.interface.js';

const DECIMAL_AMOUNT_REGEX = /^\d+(\.\d{1,2})?$/;

export interface ChargeAllocation {
  seller_cents: number;
  referrer_cents: number;
  platform_cents: number;
}

export interface CumulativeRefundInput {
  original_amount_cents: number;
  seller_allocated_cents: number;
  referrer_allocated_cents: number;
  platform_allocated_cents: number;
  previous_refunded_cents: number;
  previous_seller_refunded_cents: number;
  previous_referrer_refunded_cents: number;
  previous_platform_refunded_cents: number;
  refund_amount_cents: number;
}

export interface CumulativeRefundAllocation {
  cumulative_refunded_cents: number;
  cumulative_seller_refunded_cents: number;
  cumulative_referrer_refunded_cents: number;
  cumulative_platform_refunded_cents: number;
  seller_reversal_cents: number;
  referrer_reversal_cents: number;
  platform_reversal_cents: number;
}

interface AllocationBucket {
  party: 'seller' | 'referrer' | 'platform';
  priority: number;
  floorCents: number;
  remainder: number;
}

/**
 * Converts a validated positive decimal string (e.g. "19.99", "100", "0.01")
 * into integer cents using pure string arithmetic (no floating-point math).
 */
export function parseDecimalToCents(amount: string): number {
  if (!DECIMAL_AMOUNT_REGEX.test(amount)) {
    throw new Error(`Invalid decimal amount format: ${amount}`);
  }

  const [wholePart, fractionalPart = ''] = amount.split('.');
  const paddedFraction = fractionalPart.padEnd(2, '0');
  const cents = Number(wholePart) * 100 + Number(paddedFraction);

  if (!Number.isSafeInteger(cents) || cents <= 0) {
    throw new Error(`Amount must be a positive safe integer in cents: ${amount}`);
  }

  return cents;
}

/**
 * Formats integer cents into a decimal string with exactly two decimal places.
 */
export function formatCentsToDecimal(cents: number): string {
  if (!Number.isSafeInteger(cents)) {
    throw new Error(`Cents must be a safe integer: ${cents}`);
  }

  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const whole = Math.trunc(abs / 100);
  const fraction = String(abs % 100).padStart(2, '0');
  return `${sign}${whole}.${fraction}`;
}

/**
 * Allocates integer cents across Seller, Referrer, and Platform using the
 * Largest Remainder Method with exact integer arithmetic.
 *
 * Tie-breaking priority on equal remainders: Seller > Referrer > Platform.
 */
export function allocateByLargestRemainder(
  amountCents: number,
  schedule: RateSchedule,
): ChargeAllocation {
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw new Error(`Charge amount in cents must be positive: ${amountCents}`);
  }

  const bpsSum =
    schedule.seller_bps + schedule.referrer_bps + schedule.platform_bps;
  if (bpsSum !== TOTAL_BASIS_POINTS) {
    throw new Error(
      `Rate basis points must sum to ${TOTAL_BASIS_POINTS}, got ${bpsSum}`,
    );
  }

  const buckets: AllocationBucket[] = [
    createBucket('seller', 0, amountCents, schedule.seller_bps),
    createBucket('referrer', 1, amountCents, schedule.referrer_bps),
    createBucket('platform', 2, amountCents, schedule.platform_bps),
  ];

  const allocatedFloorSum =
    buckets[0].floorCents + buckets[1].floorCents + buckets[2].floorCents;
  const remainingCents = amountCents - allocatedFloorSum;

  const sortedByRemainder = [...buckets].sort((a, b) => {
    if (b.remainder !== a.remainder) {
      return b.remainder - a.remainder;
    }
    return a.priority - b.priority;
  });

  for (let i = 0; i < remainingCents; i += 1) {
    sortedByRemainder[i].floorCents += 1;
  }

  return {
    seller_cents: buckets[0].floorCents,
    referrer_cents: buckets[1].floorCents,
    platform_cents: buckets[2].floorCents,
  };
}

/**
 * Calculates cumulative proportional refund reversals using the original
 * charge allocations as weights and the Largest Remainder Method
 * (Seller > Referrer > Platform tie-breaking), then subtracts previously
 * reversed amounts to produce exact incremental reversals without drift.
 */
export function allocateCumulativeRefund(
  input: CumulativeRefundInput,
): CumulativeRefundAllocation {
  const {
    original_amount_cents: originalAmount,
    seller_allocated_cents: origSeller,
    referrer_allocated_cents: origReferrer,
    platform_allocated_cents: origPlatform,
    previous_refunded_cents: prevRefunded,
    previous_seller_refunded_cents: prevSeller,
    previous_referrer_refunded_cents: prevReferrer,
    previous_platform_refunded_cents: prevPlatform,
    refund_amount_cents: refundCents,
  } = input;

  if (!Number.isSafeInteger(refundCents) || refundCents <= 0) {
    throw new Error(`Refund amount in cents must be positive: ${refundCents}`);
  }

  const newCumulativeRefunded = prevRefunded + refundCents;
  if (newCumulativeRefunded > originalAmount) {
    throw new Error(
      `Over-refund: cumulative ${newCumulativeRefunded} exceeds original ${originalAmount}`,
    );
  }

  const buckets: (AllocationBucket & { maxCents: number })[] = [
    {
      ...createRefundBucket('seller', 0, newCumulativeRefunded, origSeller, originalAmount),
      maxCents: origSeller,
    },
    {
      ...createRefundBucket('referrer', 1, newCumulativeRefunded, origReferrer, originalAmount),
      maxCents: origReferrer,
    },
    {
      ...createRefundBucket('platform', 2, newCumulativeRefunded, origPlatform, originalAmount),
      maxCents: origPlatform,
    },
  ];

  const floorSum =
    buckets[0].floorCents + buckets[1].floorCents + buckets[2].floorCents;
  let remainingCents = newCumulativeRefunded - floorSum;

  const sortedByRemainder = [...buckets].sort((a, b) => {
    if (b.remainder !== a.remainder) {
      return b.remainder - a.remainder;
    }
    return a.priority - b.priority;
  });

  for (const bucket of sortedByRemainder) {
    if (remainingCents <= 0) {
      break;
    }
    if (bucket.floorCents < bucket.maxCents) {
      bucket.floorCents += 1;
      remainingCents -= 1;
    }
  }

  const cumSeller = buckets[0].floorCents;
  const cumReferrer = buckets[1].floorCents;
  const cumPlatform = buckets[2].floorCents;

  return {
    cumulative_refunded_cents: newCumulativeRefunded,
    cumulative_seller_refunded_cents: cumSeller,
    cumulative_referrer_refunded_cents: cumReferrer,
    cumulative_platform_refunded_cents: cumPlatform,
    seller_reversal_cents: cumSeller - prevSeller,
    referrer_reversal_cents: cumReferrer - prevReferrer,
    platform_reversal_cents: cumPlatform - prevPlatform,
  };
}

function createRefundBucket(
  party: 'seller' | 'referrer' | 'platform',
  priority: number,
  cumulativeRefundedCents: number,
  originalAllocatedCents: number,
  originalAmountCents: number,
): AllocationBucket {
  const scaled = cumulativeRefundedCents * originalAllocatedCents;
  return {
    party,
    priority,
    floorCents: Math.trunc(scaled / originalAmountCents),
    remainder: scaled % originalAmountCents,
  };
}

/**
 * Projects internal integer-cent PartnerBalanceRecord into the external
 * PartnerBalanceResponse with payable_now and clawback_owed.
 */
export function toPartnerBalanceResponse(
  record: PartnerBalanceRecord,
): PartnerBalanceResponse {
  const ledgerCents = record.ledger_balance_cents;
  const payableCents = Math.max(ledgerCents, 0);
  const clawbackCents = Math.max(-ledgerCents, 0);

  return {
    partner_id: record.partner_id,
    ledger_balance: formatCentsToDecimal(ledgerCents),
    payable_now: formatCentsToDecimal(payableCents),
    clawback_owed: formatCentsToDecimal(clawbackCents),
  };
}

function createBucket(
  party: 'seller' | 'referrer' | 'platform',
  priority: number,
  amountCents: number,
  bps: number,
): AllocationBucket {
  const scaled = amountCents * bps;
  return {
    party,
    priority,
    floorCents: Math.trunc(scaled / TOTAL_BASIS_POINTS),
    remainder: scaled % TOTAL_BASIS_POINTS,
  };
}
