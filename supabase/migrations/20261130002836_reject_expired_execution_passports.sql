BEGIN;

-- Add document validation to the existing atomic save, after idempotent retries
-- and before any execution, audit or financial write. Historical rows are not
-- rewritten, and deleting an expired execution remains possible.
DO $migration$
DECLARE
  v_function regprocedure := to_regprocedure('public.replace_execution_financials_atomic(uuid,text,uuid,date,jsonb)');
  v_definition text;
  -- Match the verified statement, excluding its line ending: PostgreSQL keeps
  -- CRLF/LF in function bodies exactly as originally submitted to SQL Editor.
  v_marker text := '  IF v_action<>''delete'' THEN';
  v_guard text := $guard$
    -- reject_expired_execution_passport
    IF NULLIF(v_candidate->>'passport_expiry_date','')::date
       < (clock_timestamp() AT TIME ZONE 'Africa/Cairo')::date THEN
      RAISE EXCEPTION 'لا يمكن حفظ التنفيذ، جواز الراكب منتهى بتاريخ %',
        to_char((v_candidate->>'passport_expiry_date')::date,'DD/MM/YYYY')
        USING ERRCODE='P0001', DETAIL='passport_expired';
    END IF;
$guard$;
BEGIN
  IF v_function IS NULL OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='executions' AND column_name='passport_expiry_date'
  ) THEN
    RAISE EXCEPTION 'Apply execution atomic-save and passport-expiry migrations first';
  END IF;
  SELECT pg_get_functiondef(v_function) INTO v_definition;
  IF strpos(v_definition, '''passport_expiry_date''')=0 THEN
    RAISE EXCEPTION 'Execution save must accept passport_expiry_date before enabling its guard';
  END IF;
  IF strpos(v_definition, '-- reject_expired_execution_passport')=0 THEN
    IF length(v_definition)-length(replace(v_definition,v_marker,'')) <> length(v_marker) THEN
      RAISE EXCEPTION 'Execution save differs; review its validation boundary before migration';
    END IF;
    EXECUTE replace(v_definition,v_marker,v_marker||v_guard);
  END IF;
END;
$migration$;

NOTIFY pgrst, 'reload schema';
COMMIT;
