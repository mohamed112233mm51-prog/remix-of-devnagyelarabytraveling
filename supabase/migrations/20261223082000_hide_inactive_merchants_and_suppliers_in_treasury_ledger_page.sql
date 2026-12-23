-- Resolve active cash merchant and currency supplier names for display and search.
DO $migration$
DECLARE
  v_function regprocedure := 'public.get_treasury_ledger_page(uuid[],text,text,integer,uuid,text,text,boolean,text)'::regprocedure;
  v_definition text := pg_get_functiondef(v_function);
  v_updated text := v_definition;
  v_join text;
  v_status_check text;
  v_active_join text;
BEGIN
  FOR v_join, v_status_check IN VALUES
    ('LEFT JOIN public.merchants me ON me.id=mc.merchant_id', ' AND me.status = ''نشط'''),
    ('LEFT JOIN public.currency_suppliers su ON su.id=st.supplier_id', ' AND su.status = ''نشط'''),
    ('LEFT JOIN public.merchants um ON um.id=ut.merchant_id', ' AND um.status = ''نشط''')
  LOOP
    IF length(v_updated) - length(replace(v_updated, v_join, '')) <> length(v_join) THEN
      RAISE EXCEPTION 'Expected one counterparty-name join in get_treasury_ledger_page: %', v_join;
    END IF;
    v_active_join := v_join || v_status_check;
    IF strpos(v_updated, v_active_join) = 0 THEN
      v_updated := replace(v_updated, v_join, v_active_join);
    END IF;
  END LOOP;
  IF v_updated <> v_definition THEN
    EXECUTE v_updated;
  END IF;
END;
$migration$;
