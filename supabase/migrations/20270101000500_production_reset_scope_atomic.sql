-- Replace the legacy two-argument reset; require explicit scope so old clients
-- cannot silently run a full reset. Install only; this migration never invokes it.
BEGIN;
DROP FUNCTION IF EXISTS public.reset_production_business_data(text);
DROP FUNCTION IF EXISTS public.reset_production_business_data(text, uuid);

CREATE OR REPLACE FUNCTION public.reset_production_business_data(
  p_confirm text,
  p_user_id uuid,
  p_wipe_core_entities boolean
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $function$
DECLARE
  -- Children before parents. Audit/request records are cleared last.
  v_operational text[] := ARRAY[
    'payment_splits','expense_deductions','merchant_cash_collections',
    'investor_transactions','currency_supplier_transactions','usd_treasury_transactions',
    'company_transactions','transactions','expenses','executions','submissions',
    'import_batches','activity_logs'
  ];
  v_logs text[] := ARRAY['financial_operation_requests','financial_audit_log'];
  v_core text[] := ARRAY[
    'company_pricing_rules','agents','issuing_companies','merchants','currency_suppliers','investors'
  ];
  v_always_preserved text[] := ARRAY[
    'profiles','user_roles','app_settings','system_dropdown_options','backup_logs','cash_boxes'
  ];
  v_targets text[];
  v_preserved_tables text[];
  v_all_tables text[];
  v_before jsonb := '{}'::jsonb;
  v_after jsonb := '{}'::jsonb;
  v_deleted jsonb := '{}'::jsonb;
  v_remaining jsonb := '{}'::jsonb;
  v_preserved jsonb := '{}'::jsonb;
  v_reset_counts jsonb := '{}'::jsonb;
  v_count bigint;
  v_total bigint := 0;
  v_agent_refs bigint := 0;
  v_unknown text;
  v_trigger_state "char";
  t text;
BEGIN
  IF p_user_id IS NULL OR NOT COALESCE(public.has_role(p_user_id,'admin'::public.app_role),false)
    OR NOT EXISTS (SELECT 1 FROM public.profiles WHERE id=p_user_id AND is_active IS TRUE AND invite_accepted IS TRUE) THEN
    RAISE EXCEPTION 'FORBIDDEN: صلاحيات المسؤول مطلوبة' USING ERRCODE='42501';
  END IF;
  IF p_confirm IS DISTINCT FROM 'تهيئة الإنتاج نهائياً' OR p_wipe_core_entities IS NULL THEN
    RAISE EXCEPTION 'CONFIRM_MISMATCH: يجب تحديد نطاق التهيئة صراحة' USING ERRCODE='22023';
  END IF;

  v_targets := v_operational;
  v_preserved_tables := v_always_preserved;
  IF p_wipe_core_entities THEN
    -- Keep the audit/operation-request cleanup last after entity deletion.
    v_targets := v_operational || v_core;
  ELSE
    v_preserved_tables := v_preserved_tables || v_core;
  END IF;
  v_targets := v_targets || v_logs;
  v_all_tables := v_operational || v_logs || v_core || v_always_preserved;

  -- Fail closed when the current application schema has unclassified tables.
  -- Do not guess whether a future table should be deleted or retained.
  SELECT string_agg(table_name, ', ' ORDER BY table_name) INTO v_unknown
  FROM information_schema.tables
  WHERE table_schema='public' AND table_type='BASE TABLE'
    AND NOT (table_name = ANY(v_all_tables));
  IF v_unknown IS NOT NULL THEN
    RAISE EXCEPTION 'RESET_UNCLASSIFIED_TABLES: %', v_unknown;
  END IF;

  -- Serialize reset with existing writes across ALL participating tables.
  -- A lock timeout/deadlock aborts the transaction without partial cleanup.
  PERFORM set_config('lock_timeout','5s',true);
  FOR t IN SELECT unnest(v_all_tables) ORDER BY 1 LOOP
    EXECUTE format('LOCK TABLE public.%I IN ACCESS EXCLUSIVE MODE', t);
    EXECUTE format('SELECT count(*) FROM public.%I', t) INTO v_count;
    v_before := v_before || jsonb_build_object(t,v_count);
  END LOOP;

  -- The normal balance trigger reverses each split on DELETE. A full data
  -- reset instead zeroes every cash box once, avoiding transient overdrafts.
  -- Disable ONLY that trigger inside this transaction; keep all guards/FKs.
  SELECT tg.tgenabled INTO v_trigger_state
  FROM pg_trigger tg
  WHERE tg.tgrelid='public.payment_splits'::regclass
    AND tg.tgname='payment_splits_balance_sync' AND NOT tg.tgisinternal;
  IF v_trigger_state IS DISTINCT FROM 'O'::"char" THEN
    RAISE EXCEPTION 'RESET_PAYMENT_TRIGGER_NOT_READY';
  END IF;
  ALTER TABLE public.payment_splits DISABLE TRIGGER payment_splits_balance_sync;

  FOREACH t IN ARRAY v_targets LOOP
    IF t='agents' THEN
      -- Preserve user identities; detach only links to agents being deleted.
      UPDATE public.profiles SET agent_id=NULL WHERE agent_id IS NOT NULL;
      GET DIAGNOSTICS v_count=ROW_COUNT;
      v_reset_counts := v_reset_counts || jsonb_build_object('profiles_agent_links_cleared',v_count);
    END IF;
    EXECUTE format('DELETE FROM public.%I WHERE true', t);

  END LOOP;

  -- Ledger entries are the opening-balance source of truth; they were
  -- deleted above. Clear obsolete opening columns too (not a new ledger).
  IF NOT p_wipe_core_entities THEN
    FOREACH t IN ARRAY ARRAY['agents','issuing_companies','merchants','currency_suppliers'] LOOP
      EXECUTE format('UPDATE public.%I SET opening_debit=0, opening_credit=0, opening_date=NULL, opening_note=NULL WHERE true',t);
      GET DIAGNOSTICS v_count=ROW_COUNT;
      v_reset_counts := v_reset_counts || jsonb_build_object(t,v_count);
    END LOOP;
  END IF;
  UPDATE public.cash_boxes SET balance=0, opening_balance=0,
    opening_date=NULL, opening_note=NULL, updated_at=now() WHERE true;
  GET DIAGNOSTICS v_count=ROW_COUNT;
  v_reset_counts := v_reset_counts || jsonb_build_object('cash_boxes_reset',v_count);

  ALTER TABLE public.payment_splits ENABLE TRIGGER payment_splits_balance_sync;

  -- Verify every target and the preservation contract INSIDE the transaction.
  FOREACH t IN ARRAY v_targets LOOP
    EXECUTE format('SELECT count(*) FROM public.%I',t) INTO v_count;
    IF v_count <> 0 THEN RAISE EXCEPTION 'RESET_REMAINING: % (%)',t,v_count; END IF;
    v_deleted := v_deleted || jsonb_build_object(t,(v_before->>t)::bigint);
    v_total := v_total + (v_before->>t)::bigint;
    v_remaining := v_remaining || jsonb_build_object(t,v_count);
    v_after := v_after || jsonb_build_object(t,v_count);
  END LOOP;
  FOREACH t IN ARRAY v_preserved_tables LOOP
    EXECUTE format('SELECT count(*) FROM public.%I',t) INTO v_count;
    IF v_count IS DISTINCT FROM (v_before->>t)::bigint THEN
      RAISE EXCEPTION 'RESET_PRESERVATION_FAILED: %',t;
    END IF;
    v_preserved := v_preserved || jsonb_build_object(t,v_count);
    v_after := v_after || jsonb_build_object(t,v_count);
  END LOOP;

  IF EXISTS (SELECT 1 FROM public.cash_boxes
    WHERE balance IS DISTINCT FROM 0 OR opening_balance IS DISTINCT FROM 0
       OR opening_date IS NOT NULL OR opening_note IS NOT NULL) THEN
    RAISE EXCEPTION 'RESET_CASH_BALANCE_FAILED';
  END IF;
  IF NOT p_wipe_core_entities THEN
    FOREACH t IN ARRAY ARRAY['agents','issuing_companies','merchants','currency_suppliers'] LOOP
      EXECUTE format('SELECT count(*) FROM public.%I WHERE opening_debit IS DISTINCT FROM 0 OR opening_credit IS DISTINCT FROM 0 OR opening_date IS NOT NULL OR opening_note IS NOT NULL',t) INTO v_count;
      IF v_count<>0 THEN RAISE EXCEPTION 'RESET_OPENING_BALANCE_FAILED: %',t; END IF;
    END LOOP;
  ELSE
    SELECT count(*) INTO v_agent_refs FROM public.profiles WHERE agent_id IS NOT NULL;
    IF v_agent_refs<>0 THEN RAISE EXCEPTION 'RESET_AGENT_REFERENCES_REMAIN'; END IF;
  END IF;
  IF NOT COALESCE(public.has_role(p_user_id,'admin'::public.app_role),false)
    OR NOT EXISTS (SELECT 1 FROM public.profiles WHERE id=p_user_id AND is_active IS TRUE AND invite_accepted IS TRUE) THEN
    RAISE EXCEPTION 'RESET_ADMIN_PRESERVATION_FAILED';
  END IF;

  RETURN jsonb_build_object(
    'success',true,'wipeCoreEntities',p_wipe_core_entities,
    'before',v_before,'deleted',v_deleted,'remaining',v_remaining,
    'remainingTotal',0,'totalDeleted',v_total,'preserved',v_preserved,
    'tables_after',v_after,'resetCounts',v_reset_counts,'adminStillPresent',true,
    'computed',jsonb_build_object('cashBoxBalancesZero',true,'openingBalancesZero',true)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.reset_production_business_data(text,uuid,boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reset_production_business_data(text,uuid,boolean) TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
