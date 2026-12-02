-- Read-only execution screens. Source: existing execution rows, never the ledger.
CREATE INDEX IF NOT EXISTS executions_list_created_id_idx
  ON public.executions (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS executions_list_travel_date_idx
  ON public.executions (travel_date);

-- Both the facet list and the row query use the same display semantics for legacy services.
CREATE OR REPLACE FUNCTION public.execution_list_service_labels(p_services jsonb)
RETURNS TABLE(company_services text, agent_services text)
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = public, pg_temp
AS $$
      SELECT
        string_agg(j.item->>'service_type', ' + ' ORDER BY j.ord) FILTER (
          WHERE j.item->>'kind' = 'company' OR
            (coalesce(j.item->'kind','null'::jsonb) IN ('null','false','0','""') AND
              CASE WHEN btrim(j.item->>'company_price') ~ '^[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?$'
                   THEN (j.item->>'company_price')::numeric > 0 ELSE j.item->'company_price' = 'true'::jsonb END)
        ) AS company_services,
        string_agg(j.item->>'service_type', ' + ' ORDER BY j.ord) FILTER (
          WHERE j.item->>'kind' = 'agent' OR
            (coalesce(j.item->'kind','null'::jsonb) IN ('null','false','0','""') AND
              CASE WHEN btrim(j.item->>'agent_price') ~ '^[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?$'
                   THEN (j.item->>'agent_price')::numeric > 0 ELSE j.item->'agent_price' = 'true'::jsonb END)
        ) AS agent_services
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_services)='array' THEN p_services ELSE '[]'::jsonb END)
        WITH ORDINALITY j(item,ord)
      WHERE nullif(j.item->>'service_type','') IS NOT NULL AND coalesce(j.item->'service_type','null'::jsonb) NOT IN ('null','false','0');
$$;
REVOKE ALL ON FUNCTION public.execution_list_service_labels(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.execution_list_service_labels(jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.read_execution_list(
  p_mode text,
  p_today date,
  p_archive boolean DEFAULT false,
  p_month date DEFAULT NULL,
  p_filters jsonb DEFAULT '{}'::jsonb,
  p_validity_days numeric DEFAULT 30,
  p_page integer DEFAULT 0,
  p_limit integer DEFAULT 50,
  p_start date DEFAULT NULL,
  p_end date DEFAULT NULL,
  p_after_at timestamptz DEFAULT NULL,
  p_after_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public, pg_temp
AS $$
DECLARE
  v_month date := date_trunc('month', p_today::timestamp)::date;
  v_filters jsonb := coalesce(p_filters, '{}'::jsonb);
  v_result jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT coalesce(public.app_permission_allowed('executions','view'), false) THEN
    RAISE EXCEPTION 'ليس لديك صلاحية عرض التنفيذات' USING ERRCODE = '42501';
  END IF;
  IF p_mode IS NULL OR p_mode NOT IN ('meta','summary','page','export')
    OR p_today IS NULL OR p_archive IS NULL
    OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 200
    OR p_page IS NULL OR p_page < 0
    OR (p_after_id IS NULL) <> (p_after_at IS NULL)
    OR jsonb_typeof(v_filters) <> 'object' THEN
    RAISE EXCEPTION 'طلب عرض التنفيذات غير صالح' USING ERRCODE = '22023';
  END IF;

  IF p_mode = 'summary' THEN
    WITH source AS (
      SELECT operation_status, travel_date,
        CASE WHEN btrim(regexp_replace(coalesce(operation_status,''),'[[:space:]  ]+',' ','g')) = 'منفذ'
          THEN coalesce(financial_posting_date, (created_at AT TIME ZONE 'UTC')::date)
          ELSE (created_at AT TIME ZONE 'UTC')::date END AS scope_day
      FROM public.executions
    ), scoped AS (
      SELECT *, (p_start IS NULL OR scope_day >= p_start) AND (p_end IS NULL OR scope_day < p_end) AS in_period
      FROM source
    )
    SELECT jsonb_build_object(
      'total',count(*) FILTER (WHERE in_period),
      'done',count(*) FILTER (WHERE in_period AND operation_status = 'منفذ'),
      'pending',count(*) FILTER (WHERE in_period AND operation_status = 'قيد التنفيذ'),
      'today',count(*) FILTER (WHERE travel_date = p_today AND btrim(regexp_replace(coalesce(operation_status,''),'[[:space:]  ]+',' ','g')) NOT IN ('ملغي','ملغية','ملغى','محذوف'))
    ) INTO v_result FROM scoped;
    RETURN v_result;
  END IF;

  IF p_mode = 'meta' THEN
    SELECT jsonb_build_object(
      'total',count(*),
      'done',count(*) FILTER (WHERE e.operation_status = 'منفذ'),
      'pending',count(*) FILTER (WHERE e.operation_status = 'قيد التنفيذ'),
      'today',count(*) FILTER (WHERE e.travel_date = p_today AND btrim(regexp_replace(coalesce(e.operation_status,''),'[[:space:]  ]+',' ','g')) NOT IN ('ملغي','ملغية','ملغى','محذوف')),
      'archived',count(*) FILTER (WHERE e.travel_date < v_month),
      'months',coalesce(jsonb_agg(DISTINCT to_char(e.travel_date, 'YYYY-MM')) FILTER (WHERE e.travel_date < v_month), '[]'::jsonb),
      'options',jsonb_build_object(
        'agent',jsonb_agg(DISTINCT coalesce(nullif(a.name,''),'—')),
        'company',jsonb_agg(DISTINCT coalesce(nullif(c.company_name,''),'—')),
        'status',jsonb_agg(DISTINCT e.status),
        'op_status',jsonb_agg(DISTINCT e.operation_status),
        'departure',jsonb_agg(DISTINCT e.departure_from),
        'destination',jsonb_agg(DISTINCT e.destination),
        'airline',jsonb_agg(DISTINCT e.airline),
        'passenger_type',jsonb_agg(DISTINCT e.passenger_type),
        'company_services',jsonb_agg(DISTINCT s.company_services),
        'agent_services',jsonb_agg(DISTINCT s.agent_services)
      )
    ) INTO v_result
    FROM public.executions e
    LEFT JOIN public.agents a ON a.id = e.agent_id
    LEFT JOIN public.issuing_companies c ON c.id = e.approval_company_id
    LEFT JOIN LATERAL public.execution_list_service_labels(e.services) s ON true;
    RETURN v_result;
  END IF;

  WITH matches AS NOT MATERIALIZED (
    SELECT e.id, e.created_at
    FROM public.executions e
    LEFT JOIN public.agents a ON v_filters ? 'agent' AND a.id = e.agent_id
    LEFT JOIN public.issuing_companies c ON v_filters ? 'company' AND c.id = e.approval_company_id
    LEFT JOIN LATERAL public.execution_list_service_labels(
      CASE WHEN v_filters ? 'company_services' OR v_filters ? 'agent_services' THEN e.services ELSE '[]'::jsonb END
    ) s ON true
    WHERE (
      (NOT p_archive AND (e.travel_date IS NULL OR e.travel_date >= v_month)) OR
      (p_archive AND e.travel_date < v_month AND
        (p_month IS NULL OR (e.travel_date >= p_month AND e.travel_date < (p_month + interval '1 month')::date)))
    )
    AND (p_after_at IS NULL OR (e.created_at,e.id) < (p_after_at,p_after_id))
    AND (NOT v_filters ? 'name' OR strpos(lower(coalesce(e.passenger_name,'')), v_filters->>'name') > 0)
    AND (NOT v_filters ? 'nid' OR strpos(lower(coalesce(e.national_id,'')), v_filters->>'nid') > 0)
    AND (NOT v_filters ? 'passport' OR strpos(lower(coalesce(e.passport,'')), v_filters->>'passport') > 0)
    AND (NOT v_filters ? 'birth_place' OR strpos(lower(coalesce(e.birth_place,'')), v_filters->>'birth_place') > 0)
    AND (NOT v_filters ? 'notes' OR strpos(lower(coalesce(e.notes,'')), v_filters->>'notes') > 0)
    AND (v_filters#>>'{dob,from}' IS NULL OR e.dob >= (v_filters#>>'{dob,from}')::date)
    AND (v_filters#>>'{dob,to}' IS NULL OR e.dob IS NULL OR e.dob <= (v_filters#>>'{dob,to}')::date)
    AND (v_filters#>>'{travel_date,from}' IS NULL OR e.travel_date >= (v_filters#>>'{travel_date,from}')::date)
    AND (v_filters#>>'{travel_date,to}' IS NULL OR e.travel_date IS NULL OR e.travel_date <= (v_filters#>>'{travel_date,to}')::date)
    AND (NOT v_filters ? 'agent' OR (v_filters->'agent') ? btrim(regexp_replace(coalesce(nullif(a.name,''),'—'),'[[:space:]  ]+',' ','g')))
    AND (NOT v_filters ? 'company' OR (v_filters->'company') ? btrim(regexp_replace(coalesce(nullif(c.company_name,''),'—'),'[[:space:]  ]+',' ','g')))
    AND (NOT v_filters ? 'status' OR (v_filters->'status') ? btrim(regexp_replace(coalesce(e.status,''),'[[:space:]  ]+',' ','g')))
    AND (NOT v_filters ? 'op_status' OR (v_filters->'op_status') ? btrim(regexp_replace(coalesce(e.operation_status,''),'[[:space:]  ]+',' ','g')))
    AND (NOT v_filters ? 'departure' OR (v_filters->'departure') ? btrim(regexp_replace(coalesce(e.departure_from,''),'[[:space:]  ]+',' ','g')))
    AND (NOT v_filters ? 'destination' OR (v_filters->'destination') ? btrim(regexp_replace(coalesce(e.destination,''),'[[:space:]  ]+',' ','g')))
    AND (NOT v_filters ? 'airline' OR (v_filters->'airline') ? btrim(regexp_replace(coalesce(e.airline,''),'[[:space:]  ]+',' ','g')))
    AND (NOT v_filters ? 'passenger_type' OR (v_filters->'passenger_type') ? btrim(regexp_replace(coalesce(e.passenger_type,''),'[[:space:]  ]+',' ','g')))
    AND (NOT v_filters ? 'company_services' OR (v_filters->'company_services') ? btrim(regexp_replace(coalesce(s.company_services,''),'[[:space:]  ]+',' ','g')))
    AND (NOT v_filters ? 'agent_services' OR (v_filters->'agent_services') ? btrim(regexp_replace(coalesce(s.agent_services,''),'[[:space:]  ]+',' ','g')))
    AND (NOT v_filters ? 'validity' OR (v_filters->'validity') ? (
      CASE WHEN e.approval_validity_enabled AND e.issue_date IS NOT NULL AND p_validity_days > 0
        THEN CASE WHEN p_today > e.issue_date + floor(p_validity_days)::integer THEN 'منتهية' ELSE 'جارية' END ELSE '' END))
  ), counts AS (
    SELECT CASE WHEN p_mode = 'page' THEN (SELECT count(*) FROM matches) ELSE NULL END AS total
  ), bounds AS (
    SELECT total, least(p_page::bigint,greatest((total-1)/p_limit,0)) AS page FROM counts
  ), selected AS (
    SELECT id, created_at FROM matches
    ORDER BY created_at DESC,id DESC
    LIMIT p_limit
    OFFSET (SELECT CASE WHEN p_mode = 'page' THEN page*p_limit ELSE 0 END FROM bounds)
  )
  SELECT jsonb_build_object('total', b.total, 'page', b.page, 'rows',
    coalesce((SELECT jsonb_agg(to_jsonb(e) ORDER BY s.created_at DESC,s.id DESC)
      FROM selected s JOIN public.executions e USING (id)), '[]'::jsonb))
  INTO v_result FROM bounds b;
  RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.read_execution_list(text,date,boolean,date,jsonb,numeric,integer,integer,date,date,timestamptz,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.read_execution_list(text,date,boolean,date,jsonb,numeric,integer,integer,date,date,timestamptz,uuid) TO authenticated;
