# Execution list and KPIs, development stage 1

## Architecture and source of truth

- Source rows remain `public.executions`; labels come from `agents` and `issuing_companies` under the caller's RLS. This is a read model only. No persisted balance, additional ledger, revised posting path, data migration or row rewrite.
- The list sends exactly the requested page. Search, filters, ordering, page totals and archive dates are evaluated by PostgreSQL before selection. The default page is 50; numbered pages retain 25/50/100/200 sizes. Archive remains a travel-date filter, not a move or delete.
- The initial archive badge and month list query never joins lookup tables or parses service JSON. Dynamic filter choices load only inside the opened column popover, are cached per user and column, and use the entire RLS-visible history. Search, exact counts and export keep the same scope. Opening a service filter still parses service JSON over the visible history; this does not run during initial load. The two indexes help listing and date scopes; they are not a substitute for measuring the queries on realistic data.
- Existing execution KPI periods use the financial posting date for executed items, falling back to the UTC date portion of creation. Other statuses use creation. The separate Today KPI uses the Cairo calendar date and the travel-date/non-cancelled test. No Dashboard cards, financial account balances, or write paths are changed.
- Excel, PDF, image and WhatsApp exports use the same predicates and request complete matching rows only after the user selects export. The export fetch uses a cursor formed by created_at and id. It is not a repeatable-read snapshot across API calls if records are edited during export.
- Opening an execution from elsewhere is a targeted by-ID request. Existing atomic save/delete functions and the financial cache remain unchanged. Successful mutations explicitly refresh the list queries; visible rows also refresh after Realtime changes.
- Approval fines are not enabled for the owner's operation. If another installation explicitly has a positive configured fine amount, the pre-existing compatibility behavior still runs separately and may read full history; the default page and summary never use that historical feed.

## Verification and rollout

Synthetic integration coverage uses the real SQL in a local PostgreSQL/PGlite fixture with more than 1,000 RLS-visible executions. It compares records, archive options, search, export, cancellation, date periods and counts against the old logic. It also checks that the RPC runs in a read-only transaction and enforces role and row permissions.

Apply `20261202225422_execution_list_read_model.sql` and then `20261203231012_execution_list_lazy_options.sql` to the **development database only**, before enabling the new frontend build. The second migration adds one read function and does not rebuild indexes. Older branch snapshots may continue to call the first RPC without interruption. Verify project identity first. This adds read functions and indexes only. On a populated database, schedule index creation appropriately. Do not merge or deploy to production as part of this stage. If a frontend is published without its migration, the execution list returns an explicit error instead of loading the entire old table. Reverting the frontend first is sufficient to restore the old read route; the new read objects do not change writes or old clients.

Staging smoke checks: verify schema and permission parity; open current page and an older archive; filter and export results beyond one page; compare all period KPIs; open and edit a linked execution by ID; measure initial bytes and responsive timings; verify visibility refresh and data from another session. Only then proceed to a separate Dashboard change.

Verify a cold list issues page, summary and archive requests but no facet request. Open a text filter (no facet RPC), a selector (only that column), then a service selector (one service facet). Close/reopen or edit from another session and confirm the cache refreshes without blocking the table or cards.
