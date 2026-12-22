-- Use the current agent status when resolving counterparty names for display and search.
DO $migration$
DECLARE
  v_function regprocedure := 'public.get_treasury_ledger_page(uuid[],text,text,integer,uuid,text,text,boolean,text)'::regprocedure;
  v_definition text := pg_get_functiondef(v_function);
  v_agent_join CONSTANT text := 'LEFT JOIN public.agents a ON a.id=t.agent_id';
  v_active_agent_join CONSTANT text := v_agent_join || ' AND a.status = ''نشط''';
BEGIN
  IF strpos(v_definition, v_active_agent_join) > 0 THEN
    RETURN;
  END IF;
  IF length(v_definition) - length(replace(v_definition, v_agent_join, '')) <> length(v_agent_join) THEN
    RAISE EXCEPTION 'Expected one agent-name join in get_treasury_ledger_page';
  END IF;
  EXECUTE replace(v_definition, v_agent_join, v_active_agent_join);
END;
$migration$;
