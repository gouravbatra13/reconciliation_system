import { Injectable } from '@nestjs/common';
import {
  EventType,
  RATE_CONFIGURATIONS,
} from './reconciliation.types.js';
import type {
  ChargeSettledEvent,
  LedgerEvent,
  PartialRefundEvent,
  PayoutDisbursedEvent,
  PlanId,
} from './reconciliation.types.js';

export type ValidationReasonCode =
  | 'INVALID_EVENT'
  | 'MISSING_EVENT_ID'
  | 'INVALID_EVENT_TYPE'
  | 'INVALID_TIMESTAMP'
  | 'INVALID_AMOUNT'
  | 'INVALID_DATE'
  | 'UNKNOWN_PLAN'
  | 'MISSING_REQUIRED_FIELD';

export type ValidationResult =
  | {
      valid: true;
      event: LedgerEvent;
      amountCents: number;
    }
  | {
      valid: false;
      event_id: string | null;
      type: EventType | 'UNKNOWN';
      reason: ValidationReasonCode;
      message: string;
    };

const ISO_8601_TIMESTAMP_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const CALENDAR_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const DECIMAL_AMOUNT_REGEX = /^\d+(\.\d{1,2})?$/;

@Injectable()
export class ValidationService {
  validate(rawEvent: unknown): ValidationResult {
    if (!this.isPlainObject(rawEvent)) {
      return this.reject(
        null,
        'UNKNOWN',
        'INVALID_EVENT',
        'Event payload must be a non-null JSON object',
      );
    }

    const eventId = this.readNonEmptyString(rawEvent.event_id);
    if (!eventId) {
      return this.reject(
        null,
        this.readEventTypeOrUnknown(rawEvent.type),
        'MISSING_EVENT_ID',
        'event_id must be a non-empty string',
      );
    }

    const eventType = this.parseEventType(rawEvent.type);
    if (!eventType) {
      return this.reject(
        eventId,
        'UNKNOWN',
        'INVALID_EVENT_TYPE',
        `Unsupported event type: ${String(rawEvent.type)}`,
      );
    }

    const timestamp = this.readNonEmptyString(rawEvent.timestamp);
    if (!timestamp || !this.isValidIsoTimestamp(timestamp)) {
      return this.reject(
        eventId,
        eventType,
        'INVALID_TIMESTAMP',
        'timestamp must be a valid ISO 8601 string',
      );
    }

    const amountCents = this.parsePositiveCents(rawEvent.amount);
    if (amountCents === null) {
      return this.reject(
        eventId,
        eventType,
        'INVALID_AMOUNT',
        'amount must be a positive decimal string with up to 2 decimal places',
      );
    }

    switch (eventType) {
      case EventType.CHARGE_SETTLED:
        return this.validateChargeSettled(
          rawEvent,
          eventId,
          timestamp,
          amountCents,
        );
      case EventType.PARTIAL_REFUND:
        return this.validatePartialRefund(
          rawEvent,
          eventId,
          timestamp,
          amountCents,
        );
      case EventType.PAYOUT_DISBURSED:
        return this.validatePayoutDisbursed(
          rawEvent,
          eventId,
          timestamp,
          amountCents,
        );
    }
  }

  private validateChargeSettled(
    raw: Record<string, unknown>,
    eventId: string,
    timestamp: string,
    amountCents: number,
  ): ValidationResult {
    const chargeId = this.readNonEmptyString(raw.charge_id);
    if (!chargeId) {
      return this.reject(
        eventId,
        EventType.CHARGE_SETTLED,
        'MISSING_REQUIRED_FIELD',
        'charge_id must be a non-empty string',
      );
    }

    const sellerId = this.readNonEmptyString(raw.seller_id);
    if (!sellerId) {
      return this.reject(
        eventId,
        EventType.CHARGE_SETTLED,
        'MISSING_REQUIRED_FIELD',
        'seller_id must be a non-empty string',
      );
    }

    const referrerId = this.readNonEmptyString(raw.referrer_id);
    if (!referrerId) {
      return this.reject(
        eventId,
        EventType.CHARGE_SETTLED,
        'MISSING_REQUIRED_FIELD',
        'referrer_id must be a non-empty string',
      );
    }

    const effectiveDate = this.readNonEmptyString(raw.effective_date);
    if (!effectiveDate || !this.isValidCalendarDate(effectiveDate)) {
      return this.reject(
        eventId,
        EventType.CHARGE_SETTLED,
        'INVALID_DATE',
        'effective_date must be a valid YYYY-MM-DD calendar date',
      );
    }

    const planId = this.readNonEmptyString(raw.plan_id);
    if (!planId) {
      return this.reject(
        eventId,
        EventType.CHARGE_SETTLED,
        'MISSING_REQUIRED_FIELD',
        'plan_id must be a non-empty string',
      );
    }

    if (!this.isKnownPlan(planId)) {
      return this.reject(
        eventId,
        EventType.CHARGE_SETTLED,
        'UNKNOWN_PLAN',
        `Unknown plan_id: ${planId}`,
      );
    }

    const event: ChargeSettledEvent = {
      event_id: eventId,
      type: EventType.CHARGE_SETTLED,
      timestamp,
      charge_id: chargeId,
      effective_date: effectiveDate,
      plan_id: planId,
      amount: raw.amount as string,
      seller_id: sellerId,
      referrer_id: referrerId,
    };

    return { valid: true, event, amountCents };
  }

  private validatePartialRefund(
    raw: Record<string, unknown>,
    eventId: string,
    timestamp: string,
    amountCents: number,
  ): ValidationResult {
    const chargeId = this.readNonEmptyString(raw.charge_id);
    if (!chargeId) {
      return this.reject(
        eventId,
        EventType.PARTIAL_REFUND,
        'MISSING_REQUIRED_FIELD',
        'charge_id must be a non-empty string',
      );
    }

    const event: PartialRefundEvent = {
      event_id: eventId,
      type: EventType.PARTIAL_REFUND,
      timestamp,
      charge_id: chargeId,
      amount: raw.amount as string,
    };

    return { valid: true, event, amountCents };
  }

  private validatePayoutDisbursed(
    raw: Record<string, unknown>,
    eventId: string,
    timestamp: string,
    amountCents: number,
  ): ValidationResult {
    const partnerId = this.readNonEmptyString(raw.partner_id);
    if (!partnerId) {
      return this.reject(
        eventId,
        EventType.PAYOUT_DISBURSED,
        'MISSING_REQUIRED_FIELD',
        'partner_id must be a non-empty string',
      );
    }

    const event: PayoutDisbursedEvent = {
      event_id: eventId,
      type: EventType.PAYOUT_DISBURSED,
      timestamp,
      partner_id: partnerId,
      amount: raw.amount as string,
    };

    return { valid: true, event, amountCents };
  }

  private isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private readNonEmptyString(value: unknown): string | null {
    if (typeof value !== 'string') {
      return null;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  private parseEventType(value: unknown): EventType | null {
    if (
      value === EventType.CHARGE_SETTLED ||
      value === EventType.PARTIAL_REFUND ||
      value === EventType.PAYOUT_DISBURSED
    ) {
      return value;
    }
    return null;
  }

  private readEventTypeOrUnknown(value: unknown): EventType | 'UNKNOWN' {
    return this.parseEventType(value) ?? 'UNKNOWN';
  }

  private isValidIsoTimestamp(value: string): boolean {
    if (!ISO_8601_TIMESTAMP_REGEX.test(value)) {
      return false;
    }
    return !Number.isNaN(Date.parse(value));
  }

  private isValidCalendarDate(value: string): boolean {
    if (!CALENDAR_DATE_REGEX.test(value)) {
      return false;
    }
    const [yearStr, monthStr, dayStr] = value.split('-');
    const year = Number(yearStr);
    const month = Number(monthStr);
    const day = Number(dayStr);

    const utcDate = new Date(Date.UTC(year, month - 1, day));
    return (
      utcDate.getUTCFullYear() === year &&
      utcDate.getUTCMonth() === month - 1 &&
      utcDate.getUTCDate() === day
    );
  }

  private parsePositiveCents(value: unknown): number | null {
    if (typeof value !== 'string') {
      return null;
    }
    if (!DECIMAL_AMOUNT_REGEX.test(value)) {
      return null;
    }

    const [wholePart, fractionalPart = ''] = value.split('.');
    const paddedFraction = fractionalPart.padEnd(2, '0');
    const cents = Number(wholePart) * 100 + Number(paddedFraction);

    if (!Number.isSafeInteger(cents) || cents <= 0) {
      return null;
    }

    return cents;
  }

  private isKnownPlan(planId: string): planId is PlanId {
    return Object.prototype.hasOwnProperty.call(RATE_CONFIGURATIONS, planId);
  }

  private reject(
    eventId: string | null,
    type: EventType | 'UNKNOWN',
    reason: ValidationReasonCode,
    message: string,
  ): ValidationResult {
    return {
      valid: false,
      event_id: eventId,
      type,
      reason,
      message,
    };
  }
}
