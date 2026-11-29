BEGIN;

-- The expiry date belongs to the existing execution, alongside its passport
-- number. NULL preserves historical executions whose expiry was never captured.
ALTER TABLE public.executions ADD COLUMN IF NOT EXISTS passport_expiry_date date;

-- Extend only the existing atomic save's allowed document fields. Preserve its
-- current implementation, permissions, locks, audit, idempotency and posting path.
DO $migration$
DECLARE
  v_function regprocedure := to_regprocedure('public.replace_execution_financials_atomic(uuid,text,uuid,date,jsonb)');
  v_definition text;
  v_marker text := '''dob'',''passport'',''birth_place''';
BEGIN
  IF v_function IS NULL THEN
    RAISE EXCEPTION 'Apply the execution atomic-save migration before passport expiry';
  END IF;
  SELECT pg_get_functiondef(v_function) INTO v_definition;
  IF strpos(v_definition, '''passport_expiry_date''') = 0 THEN
    IF length(v_definition) - length(replace(v_definition, v_marker, '')) <> length(v_marker) THEN
      RAISE EXCEPTION 'Execution save field list differs; review before enabling passport expiry';
    END IF;
    EXECUTE replace(v_definition, v_marker, '''dob'',''passport'',''passport_expiry_date'',''birth_place''');
  END IF;
END;
$migration$;

NOTIFY pgrst, 'reload schema';
COMMIT;
