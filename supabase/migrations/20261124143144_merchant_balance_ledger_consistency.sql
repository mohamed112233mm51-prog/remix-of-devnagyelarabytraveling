-- Read-side correction only. Existing ledgers, save/edit/cancel RPCs and cash-box
-- triggers remain the source of financial postings. No historical rows change.
-- Keep this function in parity with buildMerchantMovementInputs/buildMerchantMovements
-- in financialSummary.ts; tests execute both against the same fixtures.
CREATE OR REPLACE FUNCTION public.merchant_available_balance(p_merchant_id uuid, p_currency text)
RETURNS numeric
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public'
AS $$
  WITH merchant_tx AS (
    SELECT t.*,
      -- Some installations only have transactions.currency. Read the optional
      -- payment_currency through JSON without requiring a new column.
      upper(public.app_normalize_currency(COALESCE(
        NULLIF(to_jsonb(t)->>'payment_currency', ''), t.currency
      ))) AS ledger_currency,
      CASE WHEN COALESCE(t.merchant_cash_net_amount, 0) > 0
        THEN floor(t.merchant_cash_net_amount + 0.5)
        ELSE floor(COALESCE(t.merchant_cash_amount, 0) * 0.99 + 0.5)
      END AS wallet_net,
      lower(regexp_replace(translate(COALESCE(t.payment_method, ''), 'إأآ', 'ااا'), '\s+', '', 'g')) AS normalized_method
    FROM public.transactions t
    WHERE t.merchant_id = p_merchant_id AND t.cancelled_at IS NULL
  ),
  merchant_insta AS (
    SELECT t.id,
      SUM(COALESCE(NULLIF(abs(s.net_amount), 0), abs(s.amount), 0)) AS net
    FROM merchant_tx t
    JOIN public.payment_splits s ON
      COALESCE(NULLIF(btrim(s.source_id::text), ''), s.transaction_id::text) = t.id::text
    WHERE s.cancelled_at IS NULL AND s.cash_box_id IS NULL
      AND (s.source_table IS NULL OR s.source_table = '' OR s.source_table = 'transactions')
      AND lower(regexp_replace(translate(COALESCE(s.method, ''), 'إأآ', 'ااا'), '\s+', '', 'g')) LIKE '%انستا%'
      AND lower(regexp_replace(translate(COALESCE(s.method, ''), 'إأآ', 'ااا'), '\s+', '', 'g')) NOT LIKE '%الشركه%'
      AND lower(regexp_replace(translate(COALESCE(s.method, ''), 'إأآ', 'ااا'), '\s+', '', 'g')) NOT LIKE '%الشركة%'
    GROUP BY t.id
  ),
  incoming AS (
    SELECT t.ledger_currency,
      t.wallet_net + COALESCE(t.merchant_cash_physical_amount, 0) +
      CASE WHEN COALESCE(i.net, 0) <= 0
          AND COALESCE(t.merchant_cash_amount, 0) <= 0
          AND COALESCE(t.merchant_cash_physical_amount, 0) <= 0
          AND t.normalized_method LIKE '%انستا%'
        THEN abs(COALESCE(t.instapay_amount, 0))
        ELSE COALESCE(i.net, 0)
      END AS delta
    FROM merchant_tx t LEFT JOIN merchant_insta i ON i.id = t.id
    WHERE COALESCE(t.source_service_type, '') NOT IN (
      'merchant_cash_out', 'merchant_cash_out_to_company', 'merchant_cash_out_to_agent'
    )
  ),
  collection_currency AS (
    SELECT s.source_id,
      CASE WHEN count(DISTINCT btrim(s.currency)) = 1 THEN min(btrim(s.currency)) END AS currency
    FROM public.payment_splits s
    JOIN public.merchant_cash_collections c ON c.id = s.source_id
    WHERE c.merchant_id = p_merchant_id AND c.cancelled_at IS NULL
      AND s.source_table = 'merchant_cash_collections' AND s.cancelled_at IS NULL
      AND NULLIF(btrim(s.currency), '') IS NOT NULL
    GROUP BY s.source_id
  ),
  movements AS (
    SELECT ledger_currency, delta FROM incoming WHERE delta > 0
    UNION ALL
    SELECT t.ledger_currency,
      CASE WHEN t.source_service_type = 'merchant_cash_out'
        THEN abs(COALESCE(t.paid, 0)) ELSE -abs(COALESCE(t.paid, 0)) END
    FROM merchant_tx t
    WHERE t.source_service_type IN (
      'merchant_cash_out', 'merchant_cash_out_to_company', 'merchant_cash_out_to_agent'
    )
    UNION ALL
    SELECT upper(public.app_normalize_currency(COALESCE(NULLIF(c.payment_currency, ''), c.currency))),
      -floor(abs(COALESCE(NULLIF(c.merchant_cash_net_amount, 0), c.merchant_cash_amount, 0))
        + abs(COALESCE(c.merchant_cash_physical_amount, 0)) + 0.5)
    FROM public.company_transactions c
    WHERE c.merchant_id = p_merchant_id AND c.cancelled_at IS NULL
      -- A linked company outflow belongs to its merchant mirror, including the
      -- existing ownership rule for cancelled mirrors. Never count both rows.
      AND NOT EXISTS (
        SELECT 1 FROM public.transactions mirror
        WHERE mirror.merchant_id IS NOT NULL
          AND mirror.source_service_type = 'merchant_cash_out_to_company'
          AND mirror.source_service_id = c.id::text
      )
    UNION ALL
    SELECT upper(public.app_normalize_currency(
        CASE WHEN c.source_service_type IN ('opening_debit', 'opening_credit')
          THEN c.opening_currency
          ELSE COALESCE(cc.currency, to_jsonb(c)->>'currency')
        END
      )), -COALESCE(c.amount, 0)
    FROM public.merchant_cash_collections c
    LEFT JOIN collection_currency cc ON cc.source_id = c.id
    WHERE c.merchant_id = p_merchant_id AND c.cancelled_at IS NULL
    UNION ALL
    SELECT 'EGP', -COALESCE(u.egp_amount, 0)
    FROM public.usd_treasury_transactions u
    WHERE u.merchant_id = p_merchant_id AND u.cancelled_at IS NULL
      AND u.type = 'conversion' AND u.source_type IN ('merchant_wallet', 'merchant_physical')
  )
  -- Preserve ledger precision: rounding the final total to two places rejects
  -- otherwise valid USD/LYD outflows with smaller fractions.
  SELECT COALESCE(SUM(delta), 0)
  FROM movements
  WHERE ledger_currency = upper(public.app_normalize_currency(p_currency));
$$;

REVOKE ALL ON FUNCTION public.merchant_available_balance(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.merchant_available_balance(uuid, text) TO authenticated, service_role;
