# Merchant balance and payment validation

> Historical November 2026 balance parity change. The later [merchant credit
> payment policy](merchant-credit-payments.md) removes the funded-only preflight
> from supported payments; the canonical balance function and ledger rules below
> remain unchanged.

The existing transaction/collection/conversion ledgers are the source of posted
money. `financialSummary.ts` builds merchant statement movements and aggregates
them for statements and cards. `useSourceBalances` now calls that same aggregator
instead of maintaining its own merchant formula. Cash-box accounting is unchanged.

The existing `assert_merchant_balance` RPC still checks the live database before
the company form invokes the existing financial engine. Its existing dependency,
`merchant_available_balance`, is replaced by the migration below to match the
statement ledger. There are no new financial tables, write paths or balance stores.

| Movement | Canonical rule |
| --- | --- |
| Agent receipts | Stored wallet net (or existing 1% legacy fallback), physical cash, and merchant InstaPay from active splits. Pure legacy merchant InstaPay has the existing fallback. |
| Company/agent payment mirrors | Debit `abs(paid)` exactly once; never classify their InstaPay splits as incoming money. |
| Cash paid to merchant | Credit `abs(paid)` exactly once. |
| Company payments without a merchant mirror | Debit the existing full wallet/physical outflow. A linked mirror retains ownership, including the existing cancelled-mirror rule. |
| Ordinary merchant collections | Debit the signed amount in the single active split currency; use the existing legacy currency/EGP fallback if no unique split currency exists. Ignore `opening_currency` for ordinary collections. |
| Opening entries | Debit the signed collection amount in `opening_currency`; the existing opening-entry builder determines its sign. |
| Merchant-funded USD conversions | Debit the recorded EGP amount from the EGP ledger only. |

Cancelled movements and splits are excluded. Currencies remain separate; payment
currency takes precedence over transaction currency when available. The SQL keeps
existing per-movement rounding, including JavaScript's half-toward-positive-infinity
wallet rounding, and does not truncate the final balance to two decimal places.

## Deployment

Apply `supabase/migrations/20261124143144_merchant_balance_ledger_consistency.sql`
to the database paired with the frontend release. Shipping frontend code alone
does not update the existing RPC's database calculation. The migration changes
only the read function; it does not repair, insert, delete or cancel historical
movements. It preserves SECURITY INVOKER/RLS and authenticated/service-role grants.
No production database or production branch is changed by this development commit.

## Validation

`npm run test:merchant-balance` executes the real statement calculator, source
balance hook, RPC client and SQL functions against the same PostgreSQL fixtures.
It also exercises the real company form through its validation and engine boundary.
The SQL runs as `authenticated`, with additional RLS and anonymous-access checks.

Run the existing balance, financial-operation, financial-edit and direct-transfer
regressions and `npm run build`. The live preflight remains a read before the save;
this change does not introduce a new lock or posting transaction boundary.
