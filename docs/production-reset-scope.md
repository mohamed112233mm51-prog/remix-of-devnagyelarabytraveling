# Atomic production preparation: scoped reset

## Source of truth
- All three full/preparation entry points call one existing RPC, `reset_production_business_data(text, uuid, boolean)`. The third argument is mandatory; old one-/two-argument callers fail closed. No additional ledger or financial write API.
- Agent, company, merchant and currency-supplier opening amounts are ledger entries (see `openingBalance.ts`). Cash boxes also maintain their computed balance and opening amount; the existing payment-split trigger is the normal source of updates.
- The DB classifies all 27 current public tables. The reset targets the 15 operational tables (including the financial audit and idempotency requests), optionally six additional core/pricing tables. The six remaining reference tables are preserved. Unknown public base tables cause the reset to fail until explicitly classified.

| Scope | Operational rows, audit, requests | Core entities, pricing | Profiles / settings / cash boxes |
|---|---|---|---|
| Keep core (unchecked) | Delete all | Preserve identities and configuration; clear old opening values | Preserve records and profile-agent links, reset cash-box balance/opening |
| Full (checked or explicit legacy wipe) | Delete all | Delete agents, companies, merchants, suppliers, investors and pricing | Preserve records; detach profile-agent links, reset cash-box balance/opening |

The SQL migration only installs the new RPC, it does not invoke it. DDL, table locks, deletes, zeroing, and verification inside the RPC are transaction-scoped. Only the named payment-split balance trigger is temporarily disabled (otherwise deleting historical incoming rows can temporarily overdraw a box). FK constraints, nonnegative cash guards, and unrelated triggers stay enabled. Any failure rolls back all changes including trigger state. Service-role execution only; the caller ID must have the existing admin role and an active, accepted profile. Preparation additionally checks super-admin in the backend and requires explicit scope plus typed confirmation for core deletion.

## Operational safety
- Preparation requires a successful emergency backup. The existing backup path includes audit/request tables and fails closed for emergency reads; restore recognizes the request primary key. Normal backup behavior for other types is unchanged except those tables are included and retrieval is ordered.
- Backup uses separate paginated API calls, not a transactionally consistent snapshot with the reset. Before any real reset, stop active users/automatic jobs, verify target project ID, create and validate an external backup, and confirm the intended scope. Do not run destructive tests on a live DB.
- Apply the migration and deploy matching backend together. During a staggered rollout the old calling convention is removed intentionally; a stale client or missing migration fails without deleting.
- Do not execute any full/partial reset in production merely to test the deployment. Catalog verification is safe. Actual use requires explicit operational approval.

## Tests
`npm run test:production-reset` runs the actual migration in isolated PGlite PostgreSQL with the current ledger fixture, relevant real guards/trigger and latest atomic writer. Tests cover both scopes, preserved IDs/configuration, zero balances, old request removal and new transaction/retry behavior, insufficient cash guard after reset, wrong scope/role/confirmation, unknown table, disabled trigger, late-failure rollback, stale proof and a single server RPC. Mocked backend tests verify both flag values, explicit confirmation, backup-first sequencing, failure blocking, and paginated request-table backups. This is not a full cloud restore/backup test or a production performance evaluation.
