import { EventType } from '../enums/event-type.enum.js';
import { ProcessingStatus } from '../enums/processing-status.enum.js';

export interface SkippedEvent {
  event_id: string;
  reason: string;
}

export interface Anomaly {
  event_id: string;
  reason: string;
}

export interface EventProcessingResult {
  event_id: string;
  type: EventType | 'UNKNOWN';
  status: ProcessingStatus;
  reason?: string;
  idempotent_replay?: boolean;
  payload_mismatch?: boolean;
}

export interface BatchReconciliationResult {
  batch_id: string;
  processed_count: number;
  skipped_count: number;
  rejected_count: number;
  processed_events: EventProcessingResult[];
  skipped_events: SkippedEvent[];
  anomalies: Anomaly[];
  completed_at: string;
}
