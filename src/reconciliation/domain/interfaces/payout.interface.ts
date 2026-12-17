import { ProcessingStatus } from '../enums/processing-status.enum.js';

export interface PayoutRecord {
  payout_event_id: string;
  partner_id: string;
  payout_amount_cents: number;
  processing_status: ProcessingStatus;
  created_at: string;
  updated_at: string;
}
