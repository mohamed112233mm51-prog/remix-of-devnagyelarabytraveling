import { useCompleteFinancialTable } from "@/hooks/useCompleteFinancialTables";
import { useMemo } from "react";
import { cairoToday } from "@/lib/approvalFines";
import { useLive } from "@/lib/db";
import { computeCurrencySupplierStatsByCurrency } from "@/lib/dashboardCollections";
import { isActive } from "@/lib/activeFilter";
import { isDateInSummaryPeriod, type SummaryPeriod } from "@/lib/summaryPeriod";

type CurrencySupplier = {
  id: string;
  status?: string | null;
};

type CurrencySupplierTransaction = {
  id: string;
  supplier_id?: string | null;
  tx_type?: string | null;
  bought_currency?: string | null;
  bought_amount?: number | string | null;
  sold_currency?: string | null;
  sold_amount?: number | string | null;
  payment_splits?: unknown;
  tx_date?: string | null;
  created_at?: string | null;
  cancelled_at?: string | null;
};

/** إجماليات دفتر الموردين للفترة المختارة مع عدّ الموردين النشطين. */
export function useCurrencySuppliersPeriodTotals(period: SummaryPeriod) {
  const { rows: suppliers } = useLive<CurrencySupplier>("currency_suppliers");
  const { rows: transactions } = useCompleteFinancialTable<CurrencySupplierTransaction>("currency_supplier_transactions");
  const todayISO = cairoToday();

  return useMemo(() => {
    const supplierIds = new Set(suppliers.map(({ id }) => id));
    const periodTransactions = transactions.filter((transaction) =>
      isDateInSummaryPeriod(transaction.tx_date || transaction.created_at, period, todayISO),
    );
    return {
      count: suppliers.filter(isActive).length,
      ...computeCurrencySupplierStatsByCurrency(periodTransactions, supplierIds),
    };
  }, [suppliers, transactions, period, todayISO]);
}
