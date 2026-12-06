-- Preserve the initial archive badge and legacy strip without scanning service JSON.
-- The optional facets still use canonical rows and existing row visibility.
CREATE FUNCTION public.read_execution_list_filters(p_today date, p_facet text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_month date := date_trunc('month', p_today::timestamp)::date;
  v_options jsonb;
  v_archive jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT coalesce(public.app_permission_allowed('executions','view'), false) THEN
    RAISE EXCEPTION 'ليس لديك صلاحية عرض التنفيذات' USING ERRCODE = '42501';
  END IF;
  IF p_today IS NULL THEN
    RAISE EXCEPTION 'طلب خيارات التنفيذات غير صالح' USING ERRCODE = '22023';
  END IF;

  IF p_facet IS NULL THEN
    SELECT jsonb_build_object(
      'total',count(*),
      'done',count(*) FILTER (WHERE e.operation_status = 'منفذ'),
      'pending',count(*) FILTER (WHERE e.operation_status = 'قيد التنفيذ'),
      'today',count(*) FILTER (WHERE e.travel_date = p_today AND btrim(regexp_replace(coalesce(e.operation_status,''),'[[:space:]  ]+',' ','g')) NOT IN ('ملغي','ملغية','ملغى','محذوف')),
      'archived',count(*) FILTER (WHERE e.travel_date < v_month),
      'months',coalesce(jsonb_agg(DISTINCT to_char(e.travel_date, 'YYYY-MM')) FILTER (WHERE e.travel_date < v_month), '[]'::jsonb)
    ) INTO v_archive FROM public.executions e;
    RETURN v_archive;
  ELSIF p_facet = 'agent' THEN
    SELECT jsonb_agg(DISTINCT coalesce(nullif(a.name,''),'—')) INTO v_options
    FROM public.executions e LEFT JOIN public.agents a ON a.id = e.agent_id;
  ELSIF p_facet = 'company' THEN
    SELECT jsonb_agg(DISTINCT coalesce(nullif(c.company_name,''),'—')) INTO v_options
    FROM public.executions e LEFT JOIN public.issuing_companies c ON c.id = e.approval_company_id;
  ELSIF p_facet IN ('company_services','agent_services') THEN
    SELECT jsonb_agg(DISTINCT CASE WHEN p_facet='company_services' THEN s.company_services ELSE s.agent_services END)
    INTO v_options FROM public.executions e
    LEFT JOIN LATERAL public.execution_list_service_labels(e.services) s ON true;
  ELSIF p_facet IN ('status','op_status','departure','destination','airline','passenger_type') THEN
    SELECT jsonb_agg(DISTINCT CASE p_facet
      WHEN 'status' THEN e.status WHEN 'op_status' THEN e.operation_status
      WHEN 'departure' THEN e.departure_from WHEN 'destination' THEN e.destination
      WHEN 'airline' THEN e.airline WHEN 'passenger_type' THEN e.passenger_type
    END) INTO v_options FROM public.executions e;
  ELSE
    RAISE EXCEPTION 'فلتر التنفيذات غير صالح' USING ERRCODE = '22023';
  END IF;
  RETURN jsonb_build_object('options',coalesce(v_options,'[]'::jsonb));
END;
$$;
REVOKE ALL ON FUNCTION public.read_execution_list_filters(date,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.read_execution_list_filters(date,text) TO authenticated;
