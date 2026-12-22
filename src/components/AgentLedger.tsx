import { useCompleteFinancialTable } from "@/hooks/useCompleteFinancialTables";
import { Link, useRouter } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { ExportButton } from "@/components/ExportButton";
import { buildArabicFileName } from "@/lib/exportStatement";
import {
  badgeFor, fmtDL, fmtNum, fmtCurrency,
  useLive, GOVERNORATES,
  type Agent, type Transaction, type Merchant, type Execution,
} from "@/lib/db";
import { buildAbsentLookup, ABSENT_ROW_STYLE } from "@/lib/absentApproval";
import { AgentPaymentForm } from "@/components/AgentPaymentForm";
import * as CF from "@/components/ColumnFilter";
import { ColumnVisibility, type ColumnDef } from "@/components/ColumnVisibility";
import { usePersistentColumnVisibility } from "@/hooks/usePersistentColumnVisibility";
import { useCompleteAgentFinancialData } from "@/hooks/useCompleteAgentFinancialData";
import { CancelTransactionButton } from "@/components/CancelTransactionButton";
import { EditTransactionButton } from "@/components/EditTransactionButton";
import { CurrencyTotalsCards } from "@/components/CurrencyTotalsCards";
import { summarizeLedgerByCurrency, attachLedgerRunningBalance, resolveSplitCurrencyByRef, buildAgentLedgerRows, type LedgerRow } from "@/lib/financialSummary";
import { SearchableSelect } from "@/components/inputs/SearchableSelect";
import CurrencyFilter from "@/components/CurrencyFilter";
import { cairoToday } from "@/lib/approvalFines";
import { buildMonthlyLedgerView, currentMonthKey, monthPeriodFor } from "@/lib/monthlyLedger";
import { MonthPeriodPicker, buildMonthOptions, monthLabel } from "@/components/MonthPeriodPicker";
import { MonthlyLedgerFooter } from "@/components/MonthlyLedgerFooter";
import { isActiveAgent } from "@/lib/activeFilter";

const LEDGER_COLUMNS: ColumnDef[] = [
  { key: "n", label: "#" },
  { key: "date", label: "التاريخ" },
  { key: "description", label: "البيان" },
  { key: "service", label: "نوع الخدمة" },
  { key: "destination", label: "وجهة السفر" },
  { key: "count", label: "العدد" },
  { key: "price", label: "السعر" },
  { key: "serviceValue", label: "قيمة الرحلة" },
  { key: "debit", label: "مدين" },
  { key: "credit", label: "دائن" },
  { key: "balance", label: "الرصيد الحالي" },
  { key: "method", label: "وسيلة الدفع" },
  { key: "note", label: "ملاحظات" },
  { key: "departureDate", label: "تاريخ المغادرة" },
  { key: "actions", label: "إجراءات" },
];



import { useRegisterStatementCapture } from "@/lib/statementCapture";

type LedgerEntry = LedgerRow<Transaction>;

type AgentLedgerProps = {
  lockedAgentId?: string;
  initialAgentId?: string;
  showAgentProfile?: boolean;
  canExport?: boolean;
};



export function AgentLedger({ lockedAgentId, initialAgentId = "", showAgentProfile = false, canExport = true }: AgentLedgerProps) {
  const router = useRouter();
  const { rows: liveAgents, loading: agentsLoading } = useLive<Agent>("agents");
  const flights: any[] = [];
  const { rows: liveMerchants } = useLive<Merchant>("merchants");
  const { paymentSplits: completePaymentSplits } = useCompleteAgentFinancialData();
  const { rows: liveExecutions } = useCompleteFinancialTable<Execution>("executions");
  const absentLookup = useMemo(() => buildAbsentLookup(Array.isArray(liveExecutions) ? liveExecutions : []), [liveExecutions]);
  const agents = useMemo(
    () => (Array.isArray(liveAgents) ? liveAgents : []).filter(isActiveAgent),
    [liveAgents],
  );
  const merchants = Array.isArray(liveMerchants) ? liveMerchants : [];
  const [requestedAgentId, setRequestedAgentId] = useState(initialAgentId);
  const agent = agents.find((a) => a.id === (lockedAgentId || requestedAgentId));
  const selectedAgentId = agent?.id || "";
  const [agentTxns, setAgentTxns] = useState<Transaction[]>([]);
  const [agentTxnsSourceAgentId, setAgentTxnsSourceAgentId] = useState("");
  const [agentTxnsLoading, setAgentTxnsLoading] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [payOpen, setPayOpen] = useState(false);
  const [currencyFilter, setCurrencyFilter] = useState<string>("");
  const today = cairoToday();
  const [monthKey, setMonthKey] = useState<string>(() => currentMonthKey(today));


  const initialFilters = (): Record<string, CF.ColumnFilterState> => ({
    date: CF.emptyDateRange(),
    description: CF.emptyText(),
    service: CF.emptyMultiSelect(),
    destination: CF.emptyMultiSelect(),
    count: CF.emptyNumeric(),
    price: CF.emptyNumeric(),
    serviceValue: CF.emptyNumeric(),
    payment: CF.emptyNumeric(),
    debit: CF.emptyNumeric(),
    credit: CF.emptyNumeric(),
    balance: CF.emptyNumeric(),
    method: CF.emptyMultiSelect(),
    note: CF.emptyText(),
    departureDate: CF.emptyDateRange(),
  });
  const [filters, setFilters] = useState<Record<string, CF.ColumnFilterState>>(() => CF.sanitizeFilterMap(undefined, initialFilters()));
  const setF = (k: string, s: CF.ColumnFilterState) => setFilters((p) => CF.sanitizeFilterMap({ ...p, [k]: s }, initialFilters()));
  const resetAll = () => setFilters(initialFilters());
  const safeFilters = CF.sanitizeFilterMap(filters, initialFilters());
  const anyActive = Object.values(safeFilters).some(CF.isFilterActive);

  const [visible, setVisible] = usePersistentColumnVisibility("agent-ledger", LEDGER_COLUMNS);
  const isVisible = (k: string) => visible[k] !== false;

  useEffect(() => { if (!lockedAgentId) setRequestedAgentId(initialAgentId); }, [initialAgentId, lockedAgentId]);

  const AGENT_TX_PAGE_SIZE = 1000;
  useEffect(() => {
    let cancelled = false;
    let channel: ReturnType<typeof supabase.channel> | null = null;

    if (!selectedAgentId) {
      setAgentTxns([]);
      setAgentTxnsSourceAgentId("");
      setAgentTxnsLoading(false);
      return;
    }

    setAgentTxns([]);
    setAgentTxnsSourceAgentId("");
    setAgentTxnsLoading(true);

    const loadAllAgentTransactions = async () => {
      if (!selectedAgentId) return;
      if (!cancelled) setAgentTxnsLoading(true);

      const allRows: Transaction[] = [];
      let from = 0;

      while (!cancelled) {
        const { data, error } = await supabase
          .from("transactions")
          .select("*")
          .eq("agent_id", selectedAgentId)
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .range(from, from + AGENT_TX_PAGE_SIZE - 1);

        if (error) {
          if (!cancelled) setAgentTxnsLoading(false);
          toast.error(error.message || "تعذر تحميل كشف حساب الوكيل");
          return;
        }

        const page = Array.isArray(data) ? (data as Transaction[]) : [];
        allRows.push(...page);
        if (page.length < AGENT_TX_PAGE_SIZE) break;
        from += AGENT_TX_PAGE_SIZE;
      }

      if (!cancelled) {
        setAgentTxns(allRows);
        setAgentTxnsSourceAgentId(selectedAgentId);
        setAgentTxnsLoading(false);
      }
    };

    loadAllAgentTransactions();

    channel = supabase
      .channel(`agent-ledger-transactions-${selectedAgentId}-${Math.random().toString(36).slice(2)}`)
      .on(
        "postgres_changes" as any,
        { event: "*", schema: "public", table: "transactions", filter: `agent_id=eq.${selectedAgentId}` },
        () => loadAllAgentTransactions(),
      )
      .subscribe();

    return () => {
      cancelled = true;
      if (channel) supabase.removeChannel(channel);
    };
  }, [selectedAgentId]);

  const merchantName = (mid: string | null) => mid ? (merchants.find((m) => m.id === mid)?.merchant_name || "") : "";

  useEffect(() => {
    window.dispatchEvent(new CustomEvent("agent-statement-agent-change", {
      detail: agent ? { id: agent.id, whatsapp: agent.whatsapp || null } : null,
    }));
    return () => {
      window.dispatchEvent(new CustomEvent("agent-statement-agent-change", { detail: null }));
    };
  }, [agent]);

  useEffect(() => {
    if (showAgentProfile && !agentsLoading && lockedAgentId && !agent) {
      toast.error("تعذر فتح ملف الوكيل");
      void router.navigate({ to: "/accounts", replace: true });
    }
  }, [showAgentProfile, agentsLoading, lockedAgentId, agent, router]);

  const myFlights = useMemo(() => flights.filter((f) => f.agent_id === selectedAgentId), [flights, selectedAgentId]);

  const agentTransactionsReady = Boolean(selectedAgentId) && agentTxnsSourceAgentId === selectedAgentId && !agentTxnsLoading;
  const myTxnsAll = agentTxnsSourceAgentId === selectedAgentId ? agentTxns : [];
  const splitCurrencyByTxnId = useMemo(
    () => resolveSplitCurrencyByRef(completePaymentSplits, "transactions"),
    [completePaymentSplits],
  );
  const ledger = useMemo(() => buildAgentLedgerRows(myTxnsAll, splitCurrencyByTxnId), [myTxnsAll, splitCurrencyByTxnId]);
  const currencyOptions = useMemo(
    () => Array.from(new Set(ledger.map((e) => e.currency || "EGP"))).sort(),
    [ledger],
  );
  const filteredLedger = useMemo(
    () => (currencyFilter ? ledger.filter((e) => (e.currency || "EGP") === currencyFilter) : ledger),
    [ledger, currencyFilter],
  );
  const monthOptions = useMemo(() => buildMonthOptions(ledger.map((e) => e.date), today), [ledger, today]);
  const period = useMemo(() => monthPeriodFor(monthKey, today), [monthKey, today]);
  // عرض شهري + صف «رصيد سابق» افتراضي (Synthetic) — لا سجل في قاعدة البيانات.
  const monthlyView = useMemo(() => buildMonthlyLedgerView<LedgerEntry>({
    ledgerRows: filteredLedger,
    period,
    entityId: selectedAgentId,
    makeOpeningRow: ({ id, date, currency, debit, credit, description }) => ({
      id, date, currency, debit, credit, description,
      kind: "service" as const,
      destination: "—", service: "—", count: 0, price: 0,
      serviceValue: 0, payment: 0, paymentMethod: "—", note: "—",
      raw: null as any,
    }),
  }), [filteredLedger, period, selectedAgentId]);
  const ledgerWithBalance = useMemo(
    () => attachLedgerRunningBalance(monthlyView.rowsWithOpening),
    [monthlyView],
  );
  const executionTravelDateById = useMemo(() => new Map(
    (Array.isArray(liveExecutions) ? liveExecutions : []).map((execution) => [
      String(execution.id),
      String((execution as any).travel_date || "").trim().slice(0, 10),
    ]),
  ), [liveExecutions]);

  const rowsWithMethodLabel = useMemo(() => ledgerWithBalance.map((e) => {
    const raw = e.raw as any;
    const sourceRef = String(raw?.source_service_id || "");
    const executionId = String(raw?.source_service_type || "") === "execution"
      ? sourceRef.split("::")[0]
      : "";
    const departureDate = executionId ? (executionTravelDateById.get(executionId) || "—") : "—";
    return {
      ...e,
      methodLabel: e.paymentMethod,
      departureDate,
    };
  }), [ledgerWithBalance, executionTravelDateById]);

  const serviceOptions = useMemo(() => Array.from(new Set(rowsWithMethodLabel.map((e) => e.service).filter(Boolean))).sort(), [rowsWithMethodLabel]);
  const destOptions = useMemo(() => Array.from(new Set(rowsWithMethodLabel.map((e) => e.destination).filter(Boolean))).sort(), [rowsWithMethodLabel]);
  const methodOptions = useMemo(() => Array.from(new Set(rowsWithMethodLabel.map((e) => e.methodLabel).filter((v) => v && v !== "—"))).sort(), [rowsWithMethodLabel]);

  const displayRows = useMemo(() => rowsWithMethodLabel.filter((e) => {
    if (!CF.matchDateRange(e.date, safeFilters.date)) return false;
    if (!CF.matchText(e.description, safeFilters.description)) return false;
    if (!CF.matchMultiSelect(e.service, safeFilters.service)) return false;
    if (!CF.matchMultiSelect(e.destination, safeFilters.destination)) return false;
    if (!CF.matchNumeric(e.count, safeFilters.count)) return false;
    if (!CF.matchNumeric(e.price, safeFilters.price)) return false;
    if (!CF.matchNumeric(e.serviceValue, safeFilters.serviceValue)) return false;
    if (!CF.matchNumeric(e.payment, safeFilters.payment)) return false;
    if (!CF.matchNumeric(e.debit, safeFilters.debit)) return false;
    if (!CF.matchNumeric(e.credit, safeFilters.credit)) return false;
    if (!CF.matchNumeric(e.balance, safeFilters.balance)) return false;
    if (!CF.matchMultiSelect(e.methodLabel, safeFilters.method)) return false;
    if (!CF.matchText(e.note, safeFilters.note)) return false;
    if (CF.isFilterActive(safeFilters.departureDate) && (!e.departureDate || e.departureDate === "—")) return false;
    if (!CF.matchDateRange(e.departureDate === "—" ? "" : e.departureDate, safeFilters.departureDate)) return false;
    return true;
  }), [rowsWithMethodLabel, safeFilters]);

  // Per-currency totals for the footer — حركات الشهر فقط (بدون صف الرصيد السابق).
  const byCurrency = useMemo(() => summarizeLedgerByCurrency(monthlyView.monthlyRows), [monthlyView]);
  // ⚠️ Currency-Safe: لا يجوز جمع debit/credit عبر عملات مختلفة.
  // حالة الحساب تُحسب من الرصيد الختامي لكل عملة على حدة.
  const statusPerCurrency = Object.entries(monthlyView.closingBalanceByCurrency).map(([currency, net]) => ({
    currency,
    net,
    status: net > 0 ? "مستحق على الوكيل" : net < 0 ? "مستحق للوكيل" : "متوازن",
  }));
  const accountStatus = statusPerCurrency.length === 0
    ? "متوازن"
    : statusPerCurrency.map((s) => `${s.status} (${s.currency})`).join(" · ");





  const buildExportData = () => {
    if (!agentTransactionsReady) {
      throw new Error("جاري تحميل معاملات الوكيل. انتظر اكتمال التحميل ثم أعد التصدير.");
    }

    return ({
      title: `كشف حساب الوكيل${agent?.name ? ` — ${agent.name}` : ""} — ${monthLabel(period.monthKey)}${currencyFilter ? ` (${currencyFilter})` : ""}`,
      subtitle: `${agent?.name || ""} — من ${period.start} إلى ${period.endInclusive}`,
      fileName: buildArabicFileName("كشف حساب الوكيل", agent?.name, currencyFilter),
      summary: [
        { label: "الفترة", value: `${period.start} → ${period.endInclusive}` },
        ...Object.keys(monthlyView.closingBalanceByCurrency).sort().flatMap((cur) => [
          { label: `رصيد سابق (${cur})`, value: fmtCurrency(monthlyView.openingByCurrency[cur] || 0, cur) },
          { label: `إجمالي مدين الشهر (${cur})`, value: fmtCurrency(monthlyView.monthlyDebitByCurrency[cur] || 0, cur) },
          { label: `إجمالي دائن الشهر (${cur})`, value: fmtCurrency(monthlyView.monthlyCreditByCurrency[cur] || 0, cur) },
          { label: `الرصيد الختامي (${cur})`, value: fmtCurrency(monthlyView.closingBalanceByCurrency[cur] || 0, cur) },
        ]),
        { label: "حالة الحساب", value: accountStatus },
      ],
      columns: ([
        { header: "#", key: "n" }, { header: "التاريخ", key: "date" }, { header: "البيان", key: "description" },
        { header: "نوع الخدمة", key: "service" }, { header: "وجهة السفر", key: "destination" },
        { header: "العدد", key: "count" }, { header: "السعر", key: "price" },
        { header: "قيمة الرحلة", key: "serviceValue", exportKey: "sv" },
        { header: "مدين", key: "debit" }, { header: "دائن", key: "credit" },
        { header: "الرصيد الحالي", key: "balance" }, { header: "وسيلة الدفع", key: "method" }, { header: "ملاحظات", key: "note" }, { header: "تاريخ المغادرة", key: "departureDate" },
      ] as Array<{ header: string; key: string; exportKey?: string }>)
        .filter((c) => isVisible(c.key))
        .map((c) => ({ header: c.header, key: c.exportKey || c.key })),
      rows: displayRows.map((e, i) => ({
        n: i + 1, date: e.date, description: e.description, service: e.service, destination: e.destination,
        count: e.count, count__excel: e.count, price: fmtNum(e.price), price__excel: e.price,
        sv: fmtCurrency(e.serviceValue, e.currency), sv__excel: e.serviceValue,
        // Match the ledger cells: signed cash-out/adjustment amounts are visible too.
        debit: e.debit ? fmtCurrency(e.debit, e.currency) : "—", debit__excel: e.debit,
        credit: e.credit ? fmtCurrency(e.credit, e.currency) : "—", credit__excel: e.credit,
        balance: fmtCurrency(e.balance, e.currency), balance__excel: e.balance,
        method: e.methodLabel, note: e.note, departureDate: e.departureDate,
      })),
    });
  };

  useRegisterStatementCapture(
    agent ? () => ({ data: buildExportData(), whatsapp: agent.whatsapp || null, contextId: agent.id }) : null,
    [agent, displayRows, byCurrency, accountStatus, filters, agentTransactionsReady],
  );

  if (agentsLoading && showAgentProfile) return null;

  // Render helper (not a nested React component): keeps ColumnFilter mounted while live filtering re-renders the statement.
  const renderFilterTh = (children: React.ReactNode, filterKey: string, options?: string[]) => (
    <th>
      <span style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
        <span>{children}</span>
        <CF.ColumnFilter label={String(children)} state={safeFilters[filterKey]} onChange={(s) => setF(filterKey, s)} options={options} />
      </span>
    </th>
  );

  return (
    <div className="section active">
      {showAgentProfile && agent && (
        <div className="card no-print-actions">
          <div className="card-header"><div className="card-title">ملف الوكيل: {agent.name}</div><div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}><button type="button" className="action-btn" onClick={() => setEditOpen(true)}>تعديل بيانات الوكيل</button><Link to="/accounts" className="action-btn">رجوع</Link></div></div>
          <div className="card-body" style={{ padding: 20 }}><div className="two-col"><div><div className="stat-row"><span className="stat-key">الاسم</span><span className="stat-val">{agent.name}</span></div><div className="stat-row"><span className="stat-key">الرقم القومي</span><span className="stat-val">{agent.national_id || "—"}</span></div><div className="stat-row"><span className="stat-key">الهاتف</span><span className="stat-val">{agent.phone || "—"}</span></div></div><div><div className="stat-row"><span className="stat-key">الواتساب</span><span className="stat-val">{agent.whatsapp || "—"}</span></div><div className="stat-row"><span className="stat-key">المحافظة</span><span className="stat-val">{agent.governorate || "—"}</span></div><div className="stat-row"><span className="stat-key">الحالة</span><span className="stat-val"><span className={`badge ${badgeFor(agent.status)}`}>{agent.status}</span></span></div><div className="stat-row"><span className="stat-key">عدد المسافرين</span><span className="stat-val">{fmtNum(myFlights.length)}</span></div></div></div></div>
        </div>
      )}

      {!lockedAgentId && (
        <div className="card no-print-actions" style={{ marginBottom: 12 }}>
          <div className="form-grid" style={{ padding: 12 }}>
            <div className="form-group">
              <label>الوكيل</label>
              <SearchableSelect
                value={selectedAgentId}
                onChange={setRequestedAgentId}
                options={[...agents]
                  .sort((a, b) => (a.name || "").localeCompare(b.name || "", "ar"))
                  .map((a) => ({ value: a.id, label: a.name }))}
                placeholder="— اختر وكيلاً —"
                emptyLabel="لا يوجد وكيل مطابق."
              />
            </div>
          </div>
        </div>
      )}

      {!agent ? (
        <div className="card"><div className="card-body"><div className="empty"><div className="empty-text">اختر وكيلاً أولاً لعرض كشف الحساب</div></div></div></div>
      ) : (
        <>



        <div className="card">
          <div className="card-header" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <div className="card-title">كشف حساب الوكيل</div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <MonthPeriodPicker monthKey={monthKey} onChange={setMonthKey} options={monthOptions} period={period} today={today} />
              <CurrencyFilter value={currencyFilter} onChange={setCurrencyFilter} options={currencyOptions} />
              {anyActive && <button type="button" className="action-btn" onClick={resetAll}>مسح جميع الفلاتر</button>}
              <ColumnVisibility columns={LEDGER_COLUMNS} visible={visible} onChange={setVisible} />
              {canExport && <ExportButton disabled={!agentTransactionsReady || displayRows.length === 0} getData={buildExportData} whatsapp={{ phone: agent?.whatsapp || null, recipientName: agent?.name || null }} />}
            </div>
          </div>
          <div className="card-body">
            <div className="table-wrap enterprise-table">
              <table className="mobile-cards">
                <thead>
                  <tr>
                    {isVisible("n") && <th>#</th>}
                    {isVisible("date") && renderFilterTh("التاريخ", "date")}
                    {isVisible("description") && renderFilterTh("البيان", "description")}
                    {isVisible("service") && renderFilterTh("نوع الخدمة", "service", serviceOptions)}
                    {isVisible("destination") && renderFilterTh("وجهة السفر", "destination", destOptions)}
                    {isVisible("count") && renderFilterTh("العدد", "count")}
                    {isVisible("price") && renderFilterTh("السعر", "price")}
                    {isVisible("serviceValue") && renderFilterTh("قيمة الرحلة", "serviceValue")}
                    {isVisible("debit") && renderFilterTh("مدين", "debit")}
                    {isVisible("credit") && renderFilterTh("دائن", "credit")}
                    {isVisible("balance") && renderFilterTh("الرصيد الحالي", "balance")}
                    {isVisible("method") && renderFilterTh("وسيلة الدفع", "method", methodOptions)}
                    {isVisible("note") && renderFilterTh("ملاحظات", "note")}
                    {isVisible("departureDate") && renderFilterTh("تاريخ المغادرة", "departureDate")}
                    {isVisible("actions") && <th>إجراءات</th>}
                  </tr>
                </thead>
                <tbody>
                  {displayRows.length === 0 ? (
                    <tr><td colSpan={LEDGER_COLUMNS.filter((c) => isVisible(c.key)).length}><div className="empty"><div className="empty-text">لا توجد حركات مطابقة</div></div></td></tr>
                  ) : displayRows.map((e, i) => {
                    const opening = Boolean((e as any).isOpeningCarryForward);
                    const absent = !opening && absentLookup.isAbsentMovement(e.raw as any);
                    return (
                    <tr key={e.id} style={absent ? ABSENT_ROW_STYLE : opening ? { background: "rgba(30,58,138,0.06)", fontWeight: 700 } : { background: e.kind === "payment" ? "rgba(22,163,74,0.04)" : undefined }}>
                      {isVisible("n") && <td data-label="#">{i + 1}</td>}
                      {isVisible("date") && <td data-label="التاريخ">{e.date}</td>}
                      {isVisible("description") && <td data-label="البيان" className="bold">{e.description}</td>}
                      {isVisible("service") && <td data-label="نوع الخدمة">{e.service}</td>}
                      {isVisible("destination") && <td data-label="وجهة السفر">{e.destination}</td>}
                      {isVisible("count") && <td data-label="العدد">{e.count || "—"}</td>}
                      {isVisible("price") && <td data-label="السعر">{e.price ? fmtNum(e.price) : "—"}</td>}
                      {isVisible("serviceValue") && <td data-label="قيمة الرحلة">{e.serviceValue ? fmtCurrency(e.serviceValue, e.currency) : "—"}</td>}
                      {isVisible("debit") && <td data-label="مدين" style={{ color: "var(--red)", fontWeight: 700 }}>{e.debit ? fmtCurrency(e.debit, e.currency) : "—"}</td>}
                      {isVisible("credit") && <td data-label="دائن" style={{ color: "var(--green)", fontWeight: 700 }}>{e.credit ? fmtCurrency(e.credit, e.currency) : "—"}</td>}
                      {isVisible("balance") && <td data-label="الرصيد الحالي" style={{ fontWeight: 800, color: e.balance > 0 ? "var(--red)" : e.balance < 0 ? "var(--green)" : undefined }}>{fmtCurrency(e.balance, e.currency)}</td>}
                      {isVisible("method") && <td data-label="وسيلة الدفع">{e.methodLabel}</td>}
                      {isVisible("note") && <td data-label="ملاحظات">{e.note}</td>}
                      {isVisible("departureDate") && <td data-label="تاريخ المغادرة">{e.departureDate}</td>}
                      {isVisible("actions") && (
                        <td data-label="إجراءات">
                          {!opening && <>
                            <EditTransactionButton table="transactions" id={e.id} cancelled={false} />
                            <CancelTransactionButton table="transactions" id={e.id} cancelled={false} />
                          </>}
                        </td>
                      )}
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <MonthlyLedgerFooter view={monthlyView} />
            <CurrencyTotalsCards totals={byCurrency} entityKind="agent" />
          </div>
        </div>
        </>
      )}

      {editOpen && agent && <EditAgentModal agent={agent} onClose={() => setEditOpen(false)} />}
      {payOpen && agent && createPortal(
        <div onClick={() => setPayOpen(false)} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 10001, padding: 16, overflow: "auto" }}>
          <div onClick={(e) => e.stopPropagation()} style={{ width: "100%", maxWidth: 880, maxHeight: "92vh", overflow: "auto" }}>
            <AgentPaymentForm agents={agents} merchants={merchants} lockedAgentId={agent.id} onDone={() => setPayOpen(false)} />
          </div>
        </div>,
        document.body,
      )}


    </div>
  );
}




function EditAgentModal({ agent, onClose }: { agent: Agent; onClose: () => void }) {
  const [form, setForm] = useState({ name: agent.name || "", national_id: agent.national_id || "", phone: agent.phone || "", whatsapp: agent.whatsapp || "", governorate: agent.governorate || "" });
  const [saving, setSaving] = useState(false);
  const set = (k: string, v: string) => setForm((p) => ({ ...p, [k]: v }));
  const save = async () => {
    if (!form.name.trim()) return toast.error("اسم الوكيل مطلوب");
    if (!form.phone.trim()) return toast.error("الهاتف مطلوب");
    setSaving(true);
    const { error } = await supabase.from("agents").update({ name: form.name.trim(), national_id: form.national_id.trim() || null, phone: form.phone.trim(), whatsapp: form.whatsapp.trim() || null, governorate: form.governorate || null }).eq("id", agent.id);
    setSaving(false);
    if (error) return toast.error(error.message);
    toast.success("تم تحديث بيانات الوكيل بنجاح");
    onClose();
  };
  if (typeof document === "undefined") return null;
  return createPortal(<div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 9999, padding: 16 }}><div onClick={(e) => e.stopPropagation()} className="card" style={{ width: "100%", maxWidth: 720, maxHeight: "90vh", overflow: "auto", margin: 0 }}><div className="card-header"><div className="card-title">تعديل بيانات الوكيل</div></div><div className="form-grid"><div className="form-group"><label>اسم الوكيل</label><input value={form.name} onChange={(e) => set("name", e.target.value)} /></div><div className="form-group"><label>الرقم القومي</label><input value={form.national_id} onChange={(e) => set("national_id", e.target.value)} /></div><div className="form-group"><label>الهاتف</label><input value={form.phone} onChange={(e) => set("phone", e.target.value)} /></div><div className="form-group"><label>الواتساب</label><input value={form.whatsapp} onChange={(e) => set("whatsapp", e.target.value)} /></div><div className="form-group"><label>المحافظة</label><select value={form.governorate} onChange={(e) => set("governorate", e.target.value)}><option value="">— غير محدد —</option>{GOVERNORATES.map((g) => <option key={g} value={g}>{g}</option>)}</select></div></div><div className="form-footer" style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}><button type="button" className="action-btn" onClick={onClose} disabled={saving}>إلغاء</button><button data-confirm-save="تأكيد حفظ التعديلات" type="button" className="btn btn-gold" onClick={save} disabled={saving}>حفظ التعديلات</button></div></div></div>, document.body);
}
