import { EventType } from '../enums/event-type.enum.js';

export interface ChargeSettledEvent {
  event_id: string;
  type: EventType.CHARGE_SETTLED;
  timestamp: string;
  charge_id: string;
  effective_date: string;
  plan_id: string;
  amount: string;
  seller_id: string;
  referrer_id: string;
}

export interface PartialRefundEvent {
  event_id: string;
  type: EventType.PARTIAL_REFUND;
  timestamp: string;
  charge_id: string;
  amount: string;
}

export interface PayoutDisbursedEvent {
  event_id: string;
  type: EventType.PAYOUT_DISBURSED;
  timestamp: string;
  partner_id: string;
  amount: string;
}

export type LedgerEvent =
  | ChargeSettledEvent
  | PartialRefundEvent
  | PayoutDisbursedEvent;
