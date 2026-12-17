import { ProcessingStatus } from '../enums/processing-status.enum.js';
import type { EventProcessingResult } from './processing-result.interface.js';

export interface IdempotencyRecord {
  event_id: string;
  payload_fingerprint: string;
  status: ProcessingStatus;
  original_result: EventProcessingResult;
  processed_at: string;
  reservation_token?: string;
}
