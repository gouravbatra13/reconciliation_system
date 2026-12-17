import { ProcessingStatus } from '../enums/processing-status.enum.js';

export interface RefundRecord {
  refund_event_id: string;
  charge_id: string;
  refund_amount_cents: number;
  cumulative_refunded_cents: number;
  seller_reversal_cents: number;
  referrer_reversal_cents: number;
  platform_reversal_cents: number;
  status: ProcessingStatus;
  timestamp: string;
}
