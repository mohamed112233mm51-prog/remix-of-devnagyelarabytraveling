-- One pricing rule per canonical set of matching factors. Empty strings and
-- NULL are both unrestricted, exactly as pricingRuleKey/resolveAgentPrice.
-- Existing conflicts MUST be reviewed first: this migration never changes or
-- deletes an existing price, and the unique index fails if any duplicates exist.
BEGIN;

CREATE UNIQUE INDEX IF NOT EXISTS company_pricing_rules_unique_factors
ON public.company_pricing_rules (
  company_id, service_type, agent_tier,
  (NULLIF(departure_from, '')), (NULLIF(destination, '')), (NULLIF(airline, '')),
  approval_company_id, (NULLIF(status, '')), (NULLIF(passenger_type, ''))
) NULLS NOT DISTINCT;

-- Keep the existing "copy from company" feature inside the same pricing table.
-- A merge adds missing rules only; a user-confirmed replace is atomic, not
-- DELETE + INSERT over separate requests. No financial posting or other table.
CREATE OR REPLACE FUNCTION public.copy_company_pricing_rules_atomic(
  p_source_company_id uuid,
  p_target_company_id uuid,
  p_service_type text DEFAULT NULL,
  p_replace boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_source_count integer;
  v_target_count integer;
  v_deleted integer := 0;
  v_inserted integer;
BEGIN
  IF auth.uid() IS NULL
     OR NOT public.app_permission_allowed('service_pricing_manage', 'create')
     OR NOT public.app_permission_allowed('service_pricing_manage', 'view')
     OR (COALESCE(p_replace, false) AND NOT public.app_permission_allowed('service_pricing_manage', 'delete')) THEN
    RAISE EXCEPTION 'لا تملك صلاحية نسخ أو استبدال الأسعار' USING ERRCODE = '42501';
  END IF;
  IF p_source_company_id IS NULL OR p_target_company_id IS NULL
     OR p_source_company_id = p_target_company_id THEN
    RAISE EXCEPTION 'اختر شركتين مختلفتين';
  END IF;
  IF (SELECT count(*) FROM public.issuing_companies
      WHERE id IN (p_source_company_id, p_target_company_id) AND status = 'نشط') <> 2 THEN
    RAISE EXCEPTION 'اختر شركتين صادرتين نشطتين';
  END IF;

  -- Serialize with ordinary writes for the short duration of the copy, so
  -- the source count and the target replace cannot drift mid-operation.
  LOCK TABLE public.company_pricing_rules IN SHARE ROW EXCLUSIVE MODE;
  SELECT count(*) INTO v_source_count FROM public.company_pricing_rules
    WHERE company_id = p_source_company_id
      AND (p_service_type IS NULL OR service_type = p_service_type);
  IF v_source_count = 0 THEN
    RAISE EXCEPTION 'لا توجد أسعار مطابقة في الشركة المصدر';
  END IF;
  IF EXISTS (SELECT 1 FROM public.company_pricing_rules
    WHERE company_id = p_source_company_id AND approval_company_id = p_target_company_id
      AND (p_service_type IS NULL OR service_type = p_service_type)) THEN
    RAISE EXCEPTION 'توجد قاعدة ستكون فيها الشركة المستهدفة هي نفسها جهة الموافقة. راجع المصدر أولاً.';
  END IF;

  IF COALESCE(p_replace, false) THEN
    SELECT count(*) INTO v_target_count FROM public.company_pricing_rules
      WHERE company_id = p_target_company_id
        AND (p_service_type IS NULL OR service_type = p_service_type);
    DELETE FROM public.company_pricing_rules
      WHERE company_id = p_target_company_id
        AND (p_service_type IS NULL OR service_type = p_service_type);
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    IF v_deleted <> v_target_count THEN
      RAISE EXCEPTION 'تعذر استبدال الأسعار بالكامل';
    END IF;
  END IF;

  INSERT INTO public.company_pricing_rules (
    company_id, service_type, agent_tier, departure_from, destination, airline,
    approval_company_id, status, passenger_type, company_price, commission_type,
    commission_value, currency
  )
  SELECT p_target_company_id, service_type, agent_tier, departure_from, destination, airline,
    approval_company_id, status, passenger_type, company_price, commission_type,
    commission_value, currency
  FROM public.company_pricing_rules
  WHERE company_id = p_source_company_id
    AND (p_service_type IS NULL OR service_type = p_service_type)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  IF COALESCE(p_replace, false) AND v_inserted <> v_source_count THEN
    RAISE EXCEPTION 'تعذر استبدال الأسعار بالكامل؛ لم يتم تغيير الأسعار السابقة';
  END IF;
  RETURN jsonb_build_object('inserted', v_inserted, 'skipped', v_source_count - v_inserted, 'deleted', v_deleted);
END;
$$;

REVOKE ALL ON FUNCTION public.copy_company_pricing_rules_atomic(uuid, uuid, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.copy_company_pricing_rules_atomic(uuid, uuid, text, boolean) TO authenticated;

COMMIT;
