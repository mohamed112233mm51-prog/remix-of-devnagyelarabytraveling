CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE TABLE public.merchants(id uuid PRIMARY KEY, merchant_name text);
CREATE TABLE public.transactions(
  id uuid PRIMARY KEY, merchant_id uuid, currency text DEFAULT 'EGP', payment_currency text,
  date date DEFAULT '2026-11-24', created_at timestamptz DEFAULT now(), cancelled_at timestamptz,
  source_service_type text, source_service_id text, paid numeric DEFAULT 0,
  payment_method text, instapay_amount numeric DEFAULT 0,
  merchant_cash_net_amount numeric DEFAULT 0, merchant_cash_amount numeric DEFAULT 0,
  merchant_cash_physical_amount numeric DEFAULT 0
);
CREATE TABLE public.company_transactions(
  id uuid PRIMARY KEY, merchant_id uuid, currency text DEFAULT 'EGP', payment_currency text,
  date date DEFAULT '2026-11-24', created_at timestamptz DEFAULT now(), cancelled_at timestamptz,
  merchant_cash_net_amount numeric DEFAULT 0, merchant_cash_amount numeric DEFAULT 0,
  merchant_cash_physical_amount numeric DEFAULT 0
);
CREATE TABLE public.merchant_cash_collections(
  id uuid PRIMARY KEY, merchant_id uuid, opening_currency text DEFAULT 'EGP', currency text,
  source_service_type text, amount numeric DEFAULT 0, cancelled_at timestamptz,
  date date DEFAULT '2026-11-24', created_at timestamptz DEFAULT now()
);
CREATE TABLE public.usd_treasury_transactions(
  id uuid PRIMARY KEY, merchant_id uuid, type text, source_type text, egp_amount numeric,
  date date DEFAULT '2026-11-24', created_at timestamptz DEFAULT now(), cancelled_at timestamptz
);
CREATE TABLE public.payment_splits(
  id uuid PRIMARY KEY, source_table text, source_id uuid, transaction_id uuid, cash_box_id uuid,
  method text, currency text, amount numeric DEFAULT 0, gross_amount numeric DEFAULT 0,
  net_amount numeric DEFAULT 0, cancelled_at timestamptz
);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['merchants','transactions','company_transactions',
    'merchant_cash_collections','usd_treasury_transactions','payment_splits'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY read_rows ON public.%I FOR SELECT TO authenticated USING(true)', t);
  END LOOP;
END $$;
CREATE POLICY restrict_hidden_transactions ON public.transactions AS RESTRICTIVE FOR SELECT
  TO authenticated USING(COALESCE(current_setting('test.hide_transactions', true), 'false') <> 'true');
GRANT USAGE ON SCHEMA public TO authenticated, anon;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO authenticated;
