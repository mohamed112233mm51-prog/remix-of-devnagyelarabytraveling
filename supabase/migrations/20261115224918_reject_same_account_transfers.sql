-- Guard new merchant payouts in the existing atomic financial RPC.
CREATE OR REPLACE FUNCTION public.execute_financial_atomic(
  p_operation_id uuid, p_fingerprint text, p_rows jsonb, p_result jsonb DEFAULT '{}'
)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  v_entry jsonb;
  v_row jsonb;
  v_id text;
  v_table text;
  v_type text;
  v_mirror_type text;
  v_splits jsonb;
  v_mirrors jsonb;
  v_split jsonb;
  v_other_table text;
  v_counterpart_ok boolean;
  v_split_count bigint;
  v_merchant_split_count bigint;
  v_selected_sources jsonb;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'يجب تسجيل الدخول لتنفيذ حركة مالية'; END IF;
  IF jsonb_typeof(p_rows) <> 'array' OR EXISTS (
    SELECT 1 FROM public.financial_operation_requests r WHERE r.operation_id=p_operation_id
  ) THEN
    RETURN financial_internal.execute_financial_atomic(p_operation_id,p_fingerprint,p_rows,p_result);
  END IF;

  FOR v_entry IN SELECT value FROM jsonb_array_elements(p_rows) LOOP
    v_table:=v_entry->>'table';
    v_row:=v_entry->'row';
    v_id:=v_row->>'id';
    v_type:=v_row->>'source_service_type';

    IF v_table='payment_splits' AND v_row->>'source_table'='cash_box_transfer' THEN
      SELECT jsonb_agg(x->'row') INTO v_splits FROM jsonb_array_elements(p_rows) x
        WHERE x->>'table'='payment_splits' AND x->'row'->>'source_table'='cash_box_transfer'
          AND x->'row'->>'source_id'=v_row->>'source_id';
      IF v_row->>'source_id' IS NULL OR jsonb_array_length(v_splits)<>2 OR NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(v_splits) a CROSS JOIN jsonb_array_elements(v_splits) b
        WHERE a->>'direction'='out' AND b->>'direction'='in'
          AND a->>'cash_box_id'<>b->>'cash_box_id' AND a->>'currency'=b->>'currency'
          AND (a->>'amount')::numeric=(b->>'amount')::numeric
      ) THEN RAISE EXCEPTION 'يلزم تسجيل طرفي تحويل الخزائن معاً'; END IF;
    ELSIF v_table IN ('transactions','company_transactions') AND v_type='agent_direct_to_company' THEN
      IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_rows) x
        WHERE x->>'table'=CASE v_table WHEN 'transactions' THEN 'company_transactions' ELSE 'transactions' END
          AND x->'row'->>'source_service_type'=v_type
          AND x->'row'->>'id'=v_row->>'source_service_id' AND x->'row'->>'source_service_id'=v_id
          AND x->'row'->>'currency'=v_row->>'currency'
          AND (x->'row'->>'total_paid')::numeric=(v_row->>'total_paid')::numeric
      ) THEN RAISE EXCEPTION 'يلزم تسجيل طرفي تحويل الوكيل والشركة معاً'; END IF;
    ELSIF v_table IN ('transactions','company_transactions') AND v_type IN ('submission_fine','execution_fine') THEN
      v_other_table:=CASE v_table WHEN 'transactions' THEN 'company_transactions' ELSE 'transactions' END;
      v_split:=CASE WHEN v_table='transactions' THEN v_row->'price' ELSE v_row->'total_paid' END;
      IF NULLIF(v_row->>'source_service_id','') IS NULL THEN RAISE EXCEPTION 'الغرامة بدون رابط محفوظ'; END IF;
      IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_rows) x
        WHERE x->>'table'=v_other_table AND x->'row'->>'source_service_type'=v_type
          AND x->'row'->>'source_service_id'=v_row->>'source_service_id'
          AND x->'row'->(CASE v_other_table WHEN 'transactions' THEN 'price' ELSE 'total_paid' END)=v_split
      ) THEN
        -- Older one-sided fines can be completed against the exact active link.
        EXECUTE format('SELECT count(*)=1 FROM public.%I t WHERE source_service_type=$1 AND source_service_id=$2 AND cancelled_at IS NULL AND %I=$3',
          v_other_table,CASE v_other_table WHEN 'transactions' THEN 'price' ELSE 'total_paid' END)
          INTO v_counterpart_ok USING v_type,v_row->>'source_service_id',(v_split #>> '{}')::numeric;
        IF NOT v_counterpart_ok THEN RAISE EXCEPTION 'يلزم تسجيل طرفي الغرامة معاً'; END IF;
      END IF;
    ELSIF v_table='transactions' AND v_type='merchant_cash_out' THEN
      SELECT count(*), count(*) FILTER (WHERE x->'row'->>'cash_box_id' IS NULL)
        INTO v_split_count, v_merchant_split_count
      FROM jsonb_array_elements(p_rows) AS x
      WHERE x->>'table'='payment_splits' AND x->'row'->>'source_table'='transactions'
        AND x->'row'->>'source_id'=v_id AND x->'row'->>'direction'='out';
      IF v_split_count = 0 THEN RAISE EXCEPTION 'بيانات مصدر الصرف غير مكتملة'; END IF;
      IF v_merchant_split_count > 0 THEN
        -- The form already records payer IDs per split in the atomic request.
        -- Unlinked payment rows cannot identify their merchant payer on their own.
        BEGIN
          v_selected_sources := p_fingerprint::jsonb;
        EXCEPTION WHEN invalid_text_representation THEN
          RAISE EXCEPTION 'بيانات التاجر مصدر الصرف غير مكتملة';
        END;
        IF jsonb_typeof(v_selected_sources->'splits') IS DISTINCT FROM 'array'
          OR v_row->>'merchant_id' IS NULL
          OR (v_selected_sources->>'merchantId')::uuid IS DISTINCT FROM (v_row->>'merchant_id')::uuid
        THEN RAISE EXCEPTION 'بيانات التاجر مصدر الصرف غير مكتملة'; END IF;

        SELECT COALESCE(jsonb_agg(s),'[]'::jsonb) INTO v_selected_sources
        FROM jsonb_array_elements(v_selected_sources->'splits') AS s
        WHERE s->>'source'='merchant';

        IF jsonb_array_length(v_selected_sources) <> v_merchant_split_count OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(v_selected_sources) AS s
          WHERE NULLIF(s->>'merchantId','') IS NULL
        ) THEN RAISE EXCEPTION 'بيانات التاجر مصدر الصرف غير مكتملة'; END IF;

        IF EXISTS (
          SELECT 1 FROM jsonb_array_elements(v_selected_sources) AS s
          WHERE (s->>'merchantId')::uuid = (v_row->>'merchant_id')::uuid
        ) THEN RAISE EXCEPTION 'لا يمكن الصرف من حساب التاجر إلى نفس الحساب'; END IF;
      END IF;
    ELSIF v_table='transactions' AND v_type IN ('merchant_cash_out_to_agent','merchant_cash_out_to_company') THEN
      IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_rows) x
        WHERE x->>'table'=CASE v_type WHEN 'merchant_cash_out_to_agent' THEN 'transactions' ELSE 'company_transactions' END
          AND x->'row'->>'id'=v_row->>'source_service_id'
          AND (v_type<>'merchant_cash_out_to_agent' OR x->'row'->>'source_service_type'='agent_cash_out'))
        OR (SELECT count(*) FROM jsonb_array_elements(p_rows) x
          WHERE x->>'table'='payment_splits' AND x->'row'->>'source_table'='transactions'
            AND x->'row'->>'source_id'=v_id AND x->'row'->>'cash_box_id' IS NULL
            AND x->'row'->>'method'=v_row->>'payment_method' AND x->'row'->>'currency'=v_row->>'currency'
            AND x->'row'->>'direction'='out' AND (x->'row'->>'amount')::numeric=abs((v_row->>'paid')::numeric))<>1
        OR v_row->>'merchant_id' IS NULL THEN RAISE EXCEPTION 'قيد التاجر أو سطر دفعه المقابل غير مكتمل'; END IF;
    ELSIF (v_table='transactions' AND v_type='agent_cash_out')
       OR (v_table='company_transactions' AND v_row->>'merchant_id' IS NOT NULL
         AND COALESCE(v_type,'') NOT LIKE 'opening_%') THEN
      v_mirror_type:=CASE v_table WHEN 'transactions' THEN 'merchant_cash_out_to_agent' ELSE 'merchant_cash_out_to_company' END;
      SELECT COALESCE(jsonb_agg(x->'row'),'[]') INTO v_splits FROM jsonb_array_elements(p_rows) x
        WHERE x->>'table'='payment_splits' AND x->'row'->>'source_table'=v_table
          AND x->'row'->>'source_id'=v_id AND x->'row'->>'cash_box_id' IS NULL;
      SELECT COALESCE(jsonb_agg(x->'row'),'[]') INTO v_mirrors FROM jsonb_array_elements(p_rows) x
        WHERE x->>'table'='transactions' AND x->'row'->>'source_service_type'=v_mirror_type
          AND x->'row'->>'source_service_id'=v_id;
      IF COALESCE((SELECT sum((x->'row'->>'amount')::numeric) FROM jsonb_array_elements(p_rows) x
        WHERE x->>'table'='payment_splits' AND x->'row'->>'source_table'=v_table AND x->'row'->>'source_id'=v_id),0)
          IS DISTINCT FROM abs(COALESCE((v_row->>'total_paid')::numeric,(v_row->>'paid')::numeric))
        THEN RAISE EXCEPTION 'مبلغ الحركة لا يطابق سطور الدفع عند الحفظ'; END IF;
      IF (SELECT array_agg(ARRAY[s->>'currency',s->>'method',trim_scale((s->>'amount')::numeric)::text] ORDER BY
          s->>'currency',s->>'method',trim_scale((s->>'amount')::numeric)) FROM jsonb_array_elements(v_splits) s)
        IS DISTINCT FROM
        (SELECT array_agg(ARRAY[m->>'currency',m->>'payment_method',trim_scale(abs((m->>'paid')::numeric))::text] ORDER BY
          m->>'currency',m->>'payment_method',trim_scale(abs((m->>'paid')::numeric))) FROM jsonb_array_elements(v_mirrors) m)
        THEN RAISE EXCEPTION 'تم رفض حفظ الصرف لأن سطور التاجر لا تطابق سطور القيد الأصلي'; END IF;
    ELSIF v_table='investor_transactions' THEN
      IF (SELECT count(*) FROM jsonb_array_elements(p_rows) x
        WHERE x->>'table'='payment_splits' AND x->'row'->>'source_table'=v_table AND x->'row'->>'source_id'=v_id
          AND x->'row'->>'cash_box_id' IS NOT NULL AND (x->'row'->>'amount')::numeric=(v_row->>'amount')::numeric
          AND x->'row'->>'direction'=CASE v_row->>'transaction_type'
            WHEN 'توريد نقدية' THEN 'in' WHEN 'صرف نقدية' THEN 'out' END)<>1
        THEN RAISE EXCEPTION 'يلزم تسجيل طرف الخزينة في حركة المالك أو المستثمر'; END IF;
    ELSIF v_table='currency_supplier_transactions' AND jsonb_typeof(v_row->'payment_splits')='array' THEN
      IF EXISTS (
        (SELECT s->>'merchant_id', upper(COALESCE(s->>'currency','EGP')), abs((s->>'amount')::numeric)
         FROM jsonb_array_elements(v_row->'payment_splits') s WHERE s->>'source'='merchant' AND (s->>'amount')::numeric>0
         EXCEPT ALL
         SELECT x->'row'->>'merchant_id', upper(COALESCE(x->'row'->>'opening_currency','EGP')), abs((x->'row'->>'amount')::numeric)
         FROM jsonb_array_elements(p_rows) x WHERE x->>'table'='merchant_cash_collections'
           AND x->'row'->>'source_service_type'='currency_supplier' AND x->'row'->>'source_service_id'=v_id)
      ) THEN RAISE EXCEPTION 'طرف التاجر في حركة العملة غير مكتمل'; END IF;
    END IF;
  END LOOP;

  RETURN financial_internal.execute_financial_atomic(p_operation_id,p_fingerprint,p_rows,p_result);
END;
$$;
REVOKE ALL ON FUNCTION public.execute_financial_atomic(uuid,text,jsonb,jsonb) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.execute_financial_atomic(uuid,text,jsonb,jsonb) TO authenticated,service_role;
