# Merchant-funded payments on account

## Existing architecture

The cash merchant is a receivable/payable ledger, not a company-owned cash box.
A negative merchant balance means the company owes the merchant. The existing
merchant movements calculator and `merchant_available_balance` already retain
negative balances. The existing atomic save validates linked entity movements
and locks/checks actual company cash boxes, but does not enforce a merchant
credit limit. The restriction was added in the August 21, 2026 merchant guard
and corrected in the November 24, 2026 balance parity change.

## Scope of the change

- Merchant-funded agent outflows and issuing-company payments (including
  company supply) reuse their existing atomic parent + merchant counterpart
  rows, regardless of merchant balance and in the payment currency.
- EGP expenses and EGP supplier purchases/payments reuse their existing linked
  merchant collection rows. No artificial receipt/opening balance is created.
- The shared client preflight still aggregates and checks company cash-box
  amounts by method/currency. The database cash-box checks, permissions,
  idempotency, cancellation and edit procedures are unchanged.
- No migration or change to the canonical merchant balance formula is required.
  The original live balance RPC is retained for legacy funded-only operations.

Conservative exceptions: the existing merchant-to-merchant form posts a credit
to the receiving merchant but does not persist a linked debit to the funding
merchant. Its existing funded-only check and same-account prohibition are
unchanged pending an explicit linked-transfer fix. Foreign-currency supplier
cash settlements and expense funding also retain their funded-only checks:
the existing collection ledger does not consistently attribute these collection
rows to the selected non-EGP currency. The separate legacy USD treasury
conversion form is not a party payment and is unchanged.

## Verification

Run `npm run test:merchant-balance`, `npm run test:balance-guard`,
`npm run test:financial-operation`, `npm run test:financial-edit`,
`npm run test:agent-company-direct`, `python3 scripts/_audit_financial_atomic.py`
and `npm run build`. Regressions cover zero, insufficient and negative merchant
balances, same-currency linked debits, mixed funding, insufficient company
cash-box rollback, retry/idempotency, and existing lifecycle and RLS rules.
Tests execute against local fixtures, not live customer transactions.
