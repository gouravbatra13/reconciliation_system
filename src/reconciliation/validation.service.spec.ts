import { Test, TestingModule } from '@nestjs/testing';
import { EventType } from './reconciliation.types.js';
import { ValidationService } from './validation.service.js';

describe('ValidationService', () => {
  let service: ValidationService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [ValidationService],
    }).compile();

    service = module.get<ValidationService>(ValidationService);
  });

  const validChargeSettled = () => ({
    event_id: 'evt_charge_1',
    type: EventType.CHARGE_SETTLED,
    timestamp: '2026-01-15T10:30:00Z',
    charge_id: 'chg_100',
    effective_date: '2026-01-15',
    plan_id: 'STANDARD',
    amount: '100.50',
    seller_id: 'seller_1',
    referrer_id: 'ref_1',
  });

  const validPartialRefund = () => ({
    event_id: 'evt_refund_1',
    type: EventType.PARTIAL_REFUND,
    timestamp: '2026-01-16T12:00:00.123Z',
    charge_id: 'chg_100',
    amount: '19.99',
  });

  const validPayoutDisbursed = () => ({
    event_id: 'evt_payout_1',
    type: EventType.PAYOUT_DISBURSED,
    timestamp: '2026-01-20T08:00:00+00:00',
    partner_id: 'seller_1',
    amount: '50',
  });

  it('1. validates a valid CHARGE_SETTLED event', () => {
    const result = service.validate(validChargeSettled());
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.amountCents).toBe(10050);
      expect(result.event.type).toBe(EventType.CHARGE_SETTLED);
    }
  });

  it('2. validates a valid PARTIAL_REFUND event', () => {
    const result = service.validate(validPartialRefund());
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.amountCents).toBe(1999);
      expect(result.event.type).toBe(EventType.PARTIAL_REFUND);
    }
  });

  it('3. validates a valid PAYOUT_DISBURSED event', () => {
    const result = service.validate(validPayoutDisbursed());
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.amountCents).toBe(5000);
      expect(result.event.type).toBe(EventType.PAYOUT_DISBURSED);
    }
  });

  it('4. rejects missing event_id', () => {
    const payload = { ...validChargeSettled(), event_id: '   ' };
    const result = service.validate(payload);
    expect(result).toMatchObject({
      valid: false,
      event_id: null,
      reason: 'MISSING_EVENT_ID',
    });
  });

  it('5. rejects missing required properties', () => {
    const { seller_id: _omitted, ...withoutSeller } = validChargeSettled();
    const result = service.validate(withoutSeller);
    expect(result).toMatchObject({
      valid: false,
      event_id: 'evt_charge_1',
      reason: 'MISSING_REQUIRED_FIELD',
    });
  });

  it('6. rejects unknown event type', () => {
    const payload = { ...validChargeSettled(), type: 'UNKNOWN_EVENT' };
    const result = service.validate(payload);
    expect(result).toMatchObject({
      valid: false,
      event_id: 'evt_charge_1',
      reason: 'INVALID_EVENT_TYPE',
    });
  });

  it('7. rejects invalid amount (alphabetic or numeric type)', () => {
    const alpha = service.validate({ ...validPartialRefund(), amount: 'abc' });
    expect(alpha).toMatchObject({ valid: false, reason: 'INVALID_AMOUNT' });

    const numeric = service.validate({ ...validPartialRefund(), amount: 10.5 });
    expect(numeric).toMatchObject({ valid: false, reason: 'INVALID_AMOUNT' });
  });

  it('8. rejects negative amount', () => {
    const result = service.validate({
      ...validPartialRefund(),
      amount: '-10.00',
    });
    expect(result).toMatchObject({
      valid: false,
      event_id: 'evt_refund_1',
      reason: 'INVALID_AMOUNT',
    });
  });

  it('9. rejects zero amount', () => {
    const result = service.validate({
      ...validPartialRefund(),
      amount: '0.00',
    });
    expect(result).toMatchObject({
      valid: false,
      event_id: 'evt_refund_1',
      reason: 'INVALID_AMOUNT',
    });
  });

  it('10. rejects amount with more than two decimal places', () => {
    const result = service.validate({
      ...validPartialRefund(),
      amount: '10.123',
    });
    expect(result).toMatchObject({
      valid: false,
      event_id: 'evt_refund_1',
      reason: 'INVALID_AMOUNT',
    });
  });

  it('11. rejects invalid effective_date', () => {
    const badCalendar = service.validate({
      ...validChargeSettled(),
      effective_date: '2026-02-30',
    });
    expect(badCalendar).toMatchObject({
      valid: false,
      event_id: 'evt_charge_1',
      reason: 'INVALID_DATE',
    });
  });

  it('12. rejects invalid timestamp', () => {
    const result = service.validate({
      ...validPartialRefund(),
      timestamp: 'not-a-timestamp',
    });
    expect(result).toMatchObject({
      valid: false,
      event_id: 'evt_refund_1',
      reason: 'INVALID_TIMESTAMP',
    });
  });

  it('13. rejects unknown plan', () => {
    const result = service.validate({
      ...validChargeSettled(),
      plan_id: 'ENTERPRISE_GOLD',
    });
    expect(result).toMatchObject({
      valid: false,
      event_id: 'evt_charge_1',
      reason: 'UNKNOWN_PLAN',
    });
  });

  it('14. rejects invalid partner ID on PAYOUT_DISBURSED', () => {
    const emptyPartner = service.validate({
      ...validPayoutDisbursed(),
      partner_id: '',
    });
    expect(emptyPartner).toMatchObject({
      valid: false,
      event_id: 'evt_payout_1',
      reason: 'MISSING_REQUIRED_FIELD',
    });
  });
});
