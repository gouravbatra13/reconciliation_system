export interface PartnerBalanceRecord {
  partner_id: string;
  ledger_balance_cents: number;
  total_earnings_cents: number;
  total_refunds_cents: number;
  total_payouts_cents: number;
  updated_at: string;
}

export interface PartnerBalanceResponse {
  partner_id: string;
  ledger_balance: string;
  payable_now: string;
  clawback_owed: string;
}
