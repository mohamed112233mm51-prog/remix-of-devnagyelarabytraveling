# Passport expiry during execution entry

The canonical document date is `executions.passport_expiry_date` (nullable `date`).
It is separate from approval issue/validity dates. Existing records remain NULL;
an unknown date never implies that a passport is valid or expired.

`passportExpiry.ts` normalizes and validates dates and implements one rule: a
passport is expired when its printed expiry day is earlier than today's date in
Africa/Cairo. It remains valid on the printed expiry day. The warning is advisory
and does not prevent saving an execution.

All active execution entry paths use `PassportExpiryNotice` immediately below the
passport-number field. It uses the system's navy/gold palette for an inline
status only, with no floating toast or red/error style. It clears when the
date is corrected/removed and refreshes after midnight or window focus.

| Entry path | Date lifecycle |
| --- | --- |
| Manual execution form | Optional expiry-date input; persists in the existing text draft and execution. A passport number alone cannot reveal its expiry. |
| Single-passport button on executions | Existing OCR `expiry_date` is normalized and carried in the existing `execution:fromSubmission` prefill into the same form. |
| Bulk passport button | The active `PassportBulkUploadWorkspaceV4` preserves each image/PDF page's date in its existing text-only session row, renders the same notice, allows date correction, and passes the date through the existing execution importer. |

The older, unreferenced bulk components are not new entry points. Images/PDF bytes
are not persisted, and date checks do not issue additional OCR/network requests.

## Persistence and rollout

Apply `20261129225317_execution_passport_expiry.sql` before releasing the frontend.
It adds one nullable date column to the existing execution table and extends the
allowed document-field list of `replace_execution_financials_atomic`. It preserves
the installed RPC's implementation, permissions, locks, audits and idempotency;
there is no separate save or financial-posting path. If the prerequisite RPC/field
list differs, the migration fails with the schema transaction rolled back.

The migration does not populate old expiry dates or change any existing amounts
or financial rows. The development commit does not apply it to a hosted database.

## Verification

- `npm run test:passport-expiry`: valid/expired/today/leap-day dates, Arabic digits,
  navy/gold inline presentation without floating notifications, correction, midnight refresh,
  single prefill, actual bulk image handlers, draft restoration and importer data.
- `npm run test:execution-pricing`: real execution form, advisory warning below its
  passport input, expired-date save, corrections, draft/reopen and existing pricing.
- `npm run test:execution-save`: SQL create/edit/clear via the existing atomic RPC,
  repeatable migration, unchanged historical data, permission/invalid-date rollback
  and all existing financial-save regressions.
- `node --test tests/passengerClassificationIO.test.mjs` and `npm run build`.
