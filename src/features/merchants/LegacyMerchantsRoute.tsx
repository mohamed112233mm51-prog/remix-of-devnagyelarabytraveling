import { createFileRoute } from "@tanstack/react-router";
import { CurrencyLines } from "@/components/CurrencyLines";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import {
  fmtDL, fmtCurrency, merchantCashGross, merchantCashNet, merchantCompanyOutflowAmount, useLive, normalizeCurrency,
  type Agent, type IssuingCompany, type Merchant, type MerchantCashCollection,
  type Transaction, type CompanyTransaction, type UsdTreasuryTransaction,
} from "@/lib/db";
import { useMerchantAggregates, useMerchantTotals, summarizeMerchantCollectionsPeriod, summarizeMerchantIncomingPeriod, summarizeMerchantOutgoingPeriod, summarizeMerchantMovementTotals, formatCurrencyMap, CurrencyMap, buildMerchantMovements, buildMerchantMovementInputs } from "@/lib/financialSummary";

import { usePerm } from "@/hooks/usePerm";
import { ACTIVE_MERCHANT_REQUIRED, activeAgentOptions, activeCompanyOptions, activeOptions, findActive, findActiveAgent, findActiveCompany, isActive } from "@/lib/activeFilter";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { usePagination } from "@/hooks/usePagination";
import { Handshake, ArrowDownCircle, ArrowUpCircle, Banknote, Wallet, UserPlus, Users, Receipt, ArrowDownLeft, ArrowUpRight, ListChecks, FileText, Search, Calendar, Percent, Phone, ArrowUpFromLine } from "lucide-react";
import { MerchantCashOutForm } from "@/components/CashMovementForms";
import { ExportButton } from "@/components/ExportButton";
import { buildArabicFileName } from "@/lib/exportStatement";
import CurrencyFilter from "@/components/CurrencyFilter";
import { cairoToday } from "@/lib/approvalFines";
import { currentMonthKey, monthPeriodFor } from "@/lib/monthlyLedger";
import { MonthPeriodPicker, buildMonthOptions, monthLabel } from "@/components/MonthPeriodPicker";
import {
  PaymentSplits,
  newPaymentSplitRow,
  validatePaymentSplits,
  filterValidSplits,
  methodsForSplit,
  type PaymentSplitRow,
} from "@/components/PaymentSplits";
import { SearchableSelect } from "@/components/inputs/SearchableSelect";
import { ColumnVisibility, type ColumnDef } from "@/components/ColumnVisibility";
import { usePersistentColumnVisibility } from "@/hooks/usePersistentColumnVisibility";
import { useCompleteMerchantFinancialData } from "@/hooks/useCompleteMerchantFinancialData";
import { postMovement, type MovementSplit } from "@/lib/financialEngine";
import { confirmFinancialOperation, deriveFinancialOperationUuid, financialConfirmationToastId, financialOperationFingerprint, getOrCreateFinancialOperationId, FINANCIAL_CONFIRMING_MESSAGE, FINANCIAL_SUCCESS_MESSAGE, isLikelyNetworkError } from "@/lib/financialIdempotency";
import { atomicRow, buildAtomicPaymentSplitRows, executeFinancialAtomic } from "@/lib/financialAtomic";
import { resolveCompanyCashBoxForSplit } from "@/lib/balanceGuard";
import { syncEntityOpeningEntries, readEntityOpeningEntries, type OpeningEntry } from "@/lib/openingBalance";
import { OpeningEntriesEditor } from "@/components/OpeningEntriesEditor";
import { CancelTransactionButton } from "@/components/CancelTransactionButton";
import { EditTransactionButton } from "@/components/EditTransactionButton";
import type { CancellableTable } from "@/lib/financialEngine.cancel";
import { CurrencyTotalsCards, type CurrencyTotal } from "@/components/CurrencyTotalsCards";

const MERCHANT_STATEMENT_COLUMNS: ColumnDef[] = [
  { key: "n", label: "#" },
  { key: "date", label: "التاريخ" },
  { key: "type", label: "نوع الحركة" },
  { key: "statement", label: "البيان" },
  { key: "gross", label: "المبلغ" },
  { key: "commission", label: "النسبة" },
  { key: "net", label: "الصافي" },
  { key: "balance", label: "الرصيد الحالي" },
  { key: "actions", label: "إجراءات" },
];
import { DateInput } from "@/components/inputs/DateInput";

export const Route = createFileRoute("/merchants")({
  component: MerchantsPage,
});



function MerchantsPage() {
  const perm = usePerm("merchants");
  const { rows: merchants } = useLive<Merchant>("merchants");
  const {
    transactions: txns,
    companyTransactions: cTxns,
    collections,
    conversions: usdRows,
    paymentSplits,
  } = useCompleteMerchantFinancialData();
  const { rows: agents } = useLive<Agent>("agents");
  const { rows: companies } = useLive<IssuingCompany>("issuing_companies");
  const [tab, setTab] = useState<"list" | "add" | "collect" | "cashout" | "history" | "incoming" | "outgoing" | "statement">("history");
  const [editMerchant, setEditMerchant] = useState<Merchant | null>(null);
  const [directorySearch, setDirectorySearch] = useState("");
  const searchTerm = directorySearch.trim().toLowerCase();
  const debouncedSearch = useDebouncedValue(searchTerm, 250);
  const query = searchTerm ? debouncedSearch : "";
  const activeMerchants = useMemo(() => merchants.filter(isActive), [merchants]);
  const visibleMerchants = useMemo(
    () => query ? merchants.filter((merchant) => merchant.merchant_name.toLowerCase().includes(query)) : activeMerchants,
    [merchants, query, activeMerchants],
  );
  // Unified financial engine — نفس النتائج السابقة، مصدر واحد للحساب.
  const merchantTotals = useMerchantAggregates();
  const kpi = useMerchantTotals();
  const totalIncoming = kpi.incoming;
  const totalOutgoing = kpi.outgoing;
  const totalCollected = kpi.collected;
  const totalPaidOut = kpi.paidOut;
  const totalConverted = kpi.converted;
  const balance = kpi.balance;

  // Local helpers still needed by list/history sub-sections (filters only, not KPIs).
  const merchantCompanyOutSourceIds = useMemo(
    () => new Set(
      txns
        .filter((t) => t.merchant_id && t.source_service_type === "merchant_cash_out_to_company")
        .map((t) => (t as any).source_service_id)
        .filter(Boolean),
    ),
    [txns],
  );
  const incomingTxns = useMemo(
    () => buildMerchantMovementInputs(txns, cTxns, collections, usdRows, paymentSplits as any).incomingTxns,
    [txns, cTxns, collections, usdRows, paymentSplits],
  );
  const outgoingTxns = useMemo(
    () => cTxns.filter((t) => merchantCompanyOutflowAmount(t) > 0),
    [cTxns],
  );
  const statementOutgoingTxns = useMemo(
    () => outgoingTxns.filter((t) => !merchantCompanyOutSourceIds.has(t.id)),
    [outgoingTxns, merchantCompanyOutSourceIds],
  );
  const cashMoveTxns = useMemo(
    () => txns.filter((t) => t.merchant_id && (t.source_service_type === "merchant_cash_out" || t.source_service_type === "merchant_cash_out_to_company" || t.source_service_type === "merchant_cash_out_to_agent")),
    [txns],
  );


  const agentName = (id: string) => findActiveAgent(agents, id)?.name || "—";
  const companyName = (id: string) => findActiveCompany(companies, id)?.company_name || "—";

  return (
    <div className="section active fin-page accounts-page">
      <div className="page-head">
        <div className="page-head-text">
          <div className="breadcrumb-row">
            <span>الحسابات المالية</span>
            <span>›</span>
            <span className="crumb-current">حسابات تاجر الكاش</span>
          </div>
          <h1 className="page-h1"><Handshake size={22} strokeWidth={2.2} /> حسابات تاجر الكاش</h1>
          <div className="page-sub">متابعة الوارد، الصادر، والنقدية المحصلة من التجار</div>
        </div>
        {perm.create && (
          <button className="page-head-cta" onClick={() => setTab("add")}>
            <UserPlus size={16} strokeWidth={2.4} /> إضافة تاجر
          </button>
        )}
      </div>
      <div className="account-summary kpi-rich kpi-merchants">
        <div className="sum-box green">
          <span className="kpi-icon"><ArrowDownCircle size={20} strokeWidth={2} /></span>
          <div className="kpi-text"><div className="label">تاجر الكاش الوارد من الوكلاء</div><div className="val"><CurrencyLines map={totalIncoming} /></div></div>
        </div>
        <div className="sum-box red">
          <span className="kpi-icon"><ArrowUpCircle size={20} strokeWidth={2} /></span>
          <div className="kpi-text"><div className="label">تاجر الكاش الصادر للشركات</div><div className="val"><CurrencyLines map={totalOutgoing} /></div></div>
        </div>
        <div className="sum-box gold">
          <span className="kpi-icon"><Banknote size={20} strokeWidth={2} /></span>
          <div className="kpi-text"><div className="label">النقدية المحصلة من التجار</div><div className="val"><CurrencyLines map={totalCollected} /></div></div>
        </div>
        <div className="sum-box red">
          <span className="kpi-icon"><ArrowUpFromLine size={20} strokeWidth={2} /></span>
          <div className="kpi-text"><div className="label">النقدية المصروفة للتجار</div><div className="val"><CurrencyLines map={totalPaidOut} /></div></div>
        </div>
        <div className="sum-box hero">
          <span className="kpi-icon"><Wallet size={22} strokeWidth={2} /></span>
          <div className="kpi-text">
            <div className="label">رصيد تاجر الكاش</div>
            <div className="val"><CurrencyLines map={balance} /></div>
            <div className="kpi-sub">الرصيد الحالي بعد التحصيلات — كل عملة على حدة</div>
          </div>
        </div>
      </div>



      <div className="action-toolbar">
        <div className={`tool-tab ${tab === "history" ? "active" : ""}`} onClick={() => setTab("history")}>
          <Receipt size={15} strokeWidth={2} /> <span>سجل التحصيلات</span>
        </div>
        <div className={`tool-tab ${tab === "list" ? "active" : ""}`} onClick={() => setTab("list")}>
          <Users size={15} strokeWidth={2} /> <span>قائمة التجار</span>
        </div>
        {perm.create && (
          <div className={`tool-tab ${tab === "collect" ? "active" : ""}`} onClick={() => setTab("collect")}>
            <ListChecks size={15} strokeWidth={2} /> <span>تحصيل نقدية</span>
          </div>
        )}
        {perm.create && (
          <div className={`tool-tab ${tab === "cashout" ? "active" : ""}`} onClick={() => setTab("cashout")}>
            <ArrowUpFromLine size={15} strokeWidth={2} /> <span>صرف نقدية</span>
          </div>
        )}
        <div className={`tool-tab ${tab === "incoming" ? "active" : ""}`} onClick={() => setTab("incoming")}>
          <ArrowDownLeft size={15} strokeWidth={2} /> <span>وارد من وكلاء</span>
        </div>
        <div className={`tool-tab ${tab === "outgoing" ? "active" : ""}`} onClick={() => setTab("outgoing")}>
          <ArrowUpRight size={15} strokeWidth={2} /> <span>صادر لشركات</span>
        </div>
        <div className={`tool-tab ${tab === "statement" ? "active" : ""}`} onClick={() => setTab("statement")}>
          <FileText size={15} strokeWidth={2} /> <span>كشف حساب التاجر</span>
        </div>
      </div>

      {tab === "list" && (
        <div className="card">
          <div className="card-header"><div className="card-title">🤝 قائمة التجار <span className="muted-count">({visibleMerchants.length})</span></div></div>
          <div className="card-body">
            <div className="filter-bar">
              <div className="search-wrap">
                <Search size={15} strokeWidth={2} className="search-wrap-icon" />
                <input className="search-input search-input--with-icon" aria-label="بحث باسم التاجر"
                  placeholder="ابحث باسم التاجر..." value={directorySearch}
                  onChange={(event) => setDirectorySearch(event.target.value)} />
              </div>
            </div>
            <div className="table-wrap enterprise-table">
              <table className="mobile-cards">
                <thead><tr><th>#</th><th>اسم التاجر</th><th>الهاتف</th><th>الواتساب</th><th className="num-col">إجمالي الوارد</th><th className="num-col">إجمالي الصادر</th><th className="num-col">إجمالي النقدية المحصلة</th><th className="num-col">الرصيد</th><th>الحالة</th><th>إجراءات</th></tr></thead>
                <tbody>
                  {visibleMerchants.length === 0 ? (
                    <tr><td colSpan={10}><div className="empty"><div className="empty-icon">🤝</div><div className="empty-text">{query ? "لا يوجد تجار يطابقون البحث" : "لا يوجد تجار كاش نشطون"}</div></div></td></tr>
                  ) : visibleMerchants.map((m, i) => {
                    const t = merchantTotals.get(m.id) || { incoming: new CurrencyMap(), outgoing: new CurrencyMap(), collected: new CurrencyMap(), paidOut: new CurrencyMap(), converted: new CurrencyMap(), balance: new CurrencyMap() };
                    const outWithConverted = t.outgoing.clone();
                    outWithConverted.merge(t.converted);
                    return (
                      <tr key={m.id}>
                        <td data-label="#">{i + 1}</td>
                        <td className="bold" data-label="اسم التاجر">{m.merchant_name}</td>
                        <td data-label="الهاتف">{m.phone || "—"}</td>
                        <td data-label="الواتساب">{m.whatsapp || "—"}</td>
                        <td className="num-col" data-label="إجمالي الوارد" style={{ color: "#15803D", fontWeight: 700 }}><CurrencyLines map={t.incoming} /></td>
                        <td className="num-col" data-label="إجمالي الصادر" style={{ color: "#B91C1C", fontWeight: 700 }}><CurrencyLines map={outWithConverted} /></td>
                        <td className="num-col" data-label="إجمالي النقدية المحصلة" style={{ color: "#B45309", fontWeight: 700 }}><CurrencyLines map={t.collected} /></td>
                        <td className="num-col" data-label="الرصيد" style={{ fontWeight: 800 }}><CurrencyLines map={t.balance} /></td>
                        <td data-label="الحالة"><span className={`badge pill-badge ${isActive(m) ? "badge-green" : "badge-red"}`}>{m.status}</span></td>
                        <td data-label="إجراءات">{perm.edit ? <button className="action-btn" onClick={() => setEditMerchant(m)}>✏️ تعديل</button> : null}</td>
                      </tr>
                    );

                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {editMerchant && perm.edit && <EditMerchantModal merchant={editMerchant} onClose={() => setEditMerchant(null)} />}

      {tab === "add" && perm.create && (
        <>
          <MerchantForm />
          <div className="card" style={{ marginTop: 16 }}>
            <div className="card-header"><div className="card-title">🤝 قائمة التجار</div></div>
            <div className="card-body">
              <div className="table-wrap">
                <table className="mobile-cards">
                  <thead><tr><th>#</th><th>اسم التاجر</th><th>الهاتف</th><th>الواتساب</th></tr></thead>
                  <tbody>
                    {activeMerchants.length === 0 ? (
                      <tr><td colSpan={4}><div className="empty"><div className="empty-icon">🤝</div><div className="empty-text">لا يوجد تجار كاش نشطون</div></div></td></tr>
                    ) : activeMerchants.map((m, i) => (
                      <tr key={m.id}>
                        <td data-label="#">{i + 1}</td>
                        <td className="bold" data-label="اسم التاجر">{m.merchant_name}</td>
                        <td data-label="الهاتف">{m.phone || "—"}</td>
                        <td data-label="الواتساب">{m.whatsapp || "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </>
      )}

      {tab === "collect" && perm.create && (
        <CollectForm merchants={merchants} />
      )}

      {tab === "cashout" && perm.create && (
        <MerchantCashOutForm onDone={() => setTab("history")} />
      )}

      {tab === "history" && (
        <HistoryTab collections={collections} merchants={merchants} splits={paymentSplits} />
      )}

      {tab === "incoming" && (
        <IncomingTab txns={incomingTxns} agentName={agentName} agents={agents} splits={paymentSplits} />
      )}
      {tab === "outgoing" && (
        <OutgoingTab txns={outgoingTxns} companyName={companyName} companies={companies} />
      )}
      {tab === "statement" && (
        <MerchantStatementTab
          merchants={merchants}
          incomingTxns={incomingTxns}
          outgoingTxns={statementOutgoingTxns}
          cashMoveTxns={cashMoveTxns}
          collections={collections}
          conversions={usdRows}
          splits={paymentSplits}
        />
      )}
    </div>
  );
}

function MerchantForm() {
  const [form, setForm] = useState({
    merchant_name: "", phone: "", whatsapp: "",
    supports_instapay: true, supports_cash_wallet: true, supports_physical_cash: true,
    status: "نشط",
  });
  const [openings, setOpenings] = useState<OpeningEntry[]>([]);
  const set = (k: string, v: string | boolean) => setForm((p) => ({ ...p, [k]: v }));
  const save = async () => {
    if (!form.merchant_name.trim()) return toast.error("اسم التاجر مطلوب");
    const { data, error } = await supabase.from("merchants").insert({
      merchant_name: form.merchant_name,
      phone: form.phone || null,
      whatsapp: form.whatsapp || null,
      supports_instapay: form.supports_instapay,
      supports_cash_wallet: form.supports_cash_wallet,
      supports_physical_cash: form.supports_physical_cash,
      status: form.status || "نشط",
    } as any).select("id").maybeSingle();
    if (error) return toast.error(error.message);
    if (data?.id) {
      try { await syncEntityOpeningEntries("merchant", (data as any).id, openings); }
      catch (e: any) { toast.error(e?.message || "فشل حفظ الأرصدة الافتتاحية"); }
    }
    setForm({
      merchant_name: "", phone: "", whatsapp: "",
      supports_instapay: true, supports_cash_wallet: true, supports_physical_cash: true,
      status: "نشط",
    });
    setOpenings([]);
    toast.success("تم حفظ التاجر");
  };
  return (
    <div className="card">
      <div className="card-header"><div className="card-title">➕ إضافة تاجر</div></div>
      <div className="form-grid">
        <div className="form-group"><label>اسم التاجر</label><input value={form.merchant_name} onChange={(e) => set("merchant_name", e.target.value)} /></div>
        <div className="form-group"><label>الهاتف</label><input value={form.phone} onChange={(e) => set("phone", e.target.value)} /></div>
        <div className="form-group"><label>الواتساب</label><input value={form.whatsapp} onChange={(e) => set("whatsapp", e.target.value)} /></div>
        <div className="form-group"><label>الحالة</label>
          <select value={form.status} onChange={(e) => set("status", e.target.value)}>
            <option value="نشط">نشط</option>
            <option value="غير نشط">غير نشط</option>
          </select>
        </div>
        <div className="form-group full">
          <label style={{ fontWeight: 700, marginBottom: 8 }}>طرق الدفع المتاحة</label>
          <div style={{ display: "grid", gap: 8, gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))" }}>
            <label style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", border: "1px solid var(--border)", borderRadius: 8, background: "var(--card)", whiteSpace: "nowrap", height: 42, fontSize: 14 }}><input type="checkbox" checked={form.supports_physical_cash} onChange={(e) => set("supports_physical_cash", e.target.checked)} /> نقدي</label>
            <label style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", border: "1px solid var(--border)", borderRadius: 8, background: "var(--card)", whiteSpace: "nowrap", height: 42, fontSize: 14 }}><input type="checkbox" checked={form.supports_instapay} onChange={(e) => set("supports_instapay", e.target.checked)} /> انستا</label>
            <label style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", border: "1px solid var(--border)", borderRadius: 8, background: "var(--card)", whiteSpace: "nowrap", height: 42, fontSize: 14 }}><input type="checkbox" checked={form.supports_cash_wallet} onChange={(e) => set("supports_cash_wallet", e.target.checked)} /> فودافون كاش</label>
          </div>
        </div>
      </div>
      <OpeningEntriesEditor value={openings} onChange={setOpenings} />
      <div className="form-footer"><button data-confirm-save="تأكيد حفظ التاجر" className="btn btn-gold" onClick={save}>💾 حفظ التاجر</button></div>
    </div>
  );
}


type CollectRow = {
  uid: string;
  merchant_id: string;
  cash_box_id: string;
  amount: string;
};

const newCollectRow = (): CollectRow => ({
  uid: Math.random().toString(36).slice(2),
  merchant_id: "",
  cash_box_id: "",
  amount: "",
});

function labelForCompanyBox(box: { name: string; method_key?: string | null }): string {
  const key = box.method_key || "";
  if (key === "company_instapay") return "إنستاباي الشركة";
  if (key === "company_cash") return "نقدي الشركة";
  if (key === "company_usd") return "دولار الشركة";
  if (key === "company_lyd") return "دينار الشركة";
  return box.name;
}

function methodLabelForBox(box: { name: string; method_key?: string | null }): string {
  const key = box.method_key || "";
  if (key === "company_instapay") return "إنستاباي الشركة";
  return "نقدي الشركة";
}

function CollectForm({ merchants }: { merchants: Merchant[] }) {
  const { rows: cashBoxes } = useLive<{ id: string; name: string; currency: string; is_active: boolean; method_key?: string | null }>("cash_boxes");
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [note, setNote] = useState("");
  const [statement, setStatement] = useState("");
  const [rows, setRows] = useState<CollectRow[]>(() => [newCollectRow()]);
  const [saving, setSaving] = useState(false);

  // Only ACTIVE company-owned cash boxes (identified by method_key starting with company_).
  // This is the ONLY source for payment options in this form — merchant methods
  // (Vodafone Cash, merchant wallets, ...) are intentionally never shown here.
  const companyBoxes = useMemo(
    () => cashBoxes.filter((b) => b.is_active !== false && (b.method_key || "").startsWith("company_")),
    [cashBoxes],
  );

  const boxesByCurrency = useMemo(() => {
    const map: Record<string, typeof companyBoxes> = {};
    for (const b of companyBoxes) {
      const c = normalizeCurrency(b.currency);
      (map[c] ||= []).push(b);
    }
    return map;
  }, [companyBoxes]);

  const total = useMemo(
    () => rows.reduce((s, r) => s + (Number(r.amount) || 0), 0),
    [rows],
  );

  const update = (uid: string, patch: Partial<CollectRow>) =>
    setRows((prev) => prev.map((r) => (r.uid === uid ? { ...r, ...patch } : r)));
  const remove = (uid: string) =>
    setRows((prev) => (prev.length === 1 ? prev : prev.filter((r) => r.uid !== uid)));
  const add = () => setRows((prev) => [...prev, newCollectRow()]);

  const save = async () => {
    const valid = rows.filter((r) => Number(r.amount) > 0);
    if (valid.length === 0) return toast.error("أضف سطر تحصيل واحد على الأقل بمبلغ");
    for (const r of valid) {
      if (!findActive(merchants, r.merchant_id)) return toast.error(ACTIVE_MERCHANT_REQUIRED);
      if (!r.cash_box_id) return toast.error("اختر خزينة استقبال الشركة لكل سطر");
      const box = companyBoxes.find((b) => b.id === r.cash_box_id);
      if (!box) return toast.error("خزينة الشركة المختارة غير متاحة");
    }

    const enriched = valid.map((r) => {
      const box = companyBoxes.find((b) => b.id === r.cash_box_id)!;
      return { r, box, currency: normalizeCurrency(box.currency) as "EGP" | "USD" | "LYD" };
    });
    const fingerprint = financialOperationFingerprint({
      date,
      rows: enriched.map(({ r, box, currency }) => ({ merchantId: r.merchant_id, cashBoxId: box.id, currency, amount: Number(r.amount) || 0 })),
    });
    const operationId = getOrCreateFinancialOperationId("merchant-cash-collection", fingerprint);
    const toastId = financialConfirmationToastId(operationId);
    setSaving(true);
    toast.loading(FINANCIAL_CONFIRMING_MESSAGE, { id: toastId });

    const insertRows = enriched.map(({ r }) => ({
      merchant_id: r.merchant_id,
      date,
      amount: Number(r.amount || 0),
      note: note.trim() ? note.trim() : null,
      statement: statement.trim() ? statement.trim() : null,
    }));
    const collectionIds = insertRows.map((_, index) =>
      deriveFinancialOperationUuid(operationId, `collection:${index}`),
    );
    const atomicRows = insertRows.map((row, index) =>
      atomicRow("merchant_cash_collections", { ...row, id: collectionIds[index] }),
    );

    for (let i = 0; i < enriched.length; i++) {
      const { r, box, currency } = enriched[i];
      const amt = Number(r.amount || 0);
      const rowOperationId = deriveFinancialOperationUuid(operationId, `collection-movement:${i}`);
      const engineSplits: MovementSplit[] = [{
        method: methodLabelForBox(box),
        currency,
        cashBoxId: box.id,
        amount: amt,
        direction: "in",
        grossAmount: amt,
        netAmount: amt,
        exchangeRate: 1,
        egpEquivalent: currency === "EGP" ? amt : 0,
      }];
      atomicRows.push(...buildAtomicPaymentSplitRows({
        operationId: rowOperationId,
        splits: engineSplits,
        sourceTable: "merchant_cash_collections",
        sourceId: collectionIds[i],
        childPrefix: "split",
      }));
    }

    const saved = await executeFinancialAtomic({
      operationId,
      fingerprint,
      rows: atomicRows,
      result: { collectionIds },
    });
    if (!saved.ok) {
      setSaving(false);
      toast.error(isLikelyNetworkError(saved.error) ? "تعذر تأكيد العملية الآن بسبب الاتصال. أعد المحاولة بنفس البيانات." : (saved.error || "تعذر تسجيل التحصيل المالي"), { id: toastId });
      return;
    }

    confirmFinancialOperation(operationId);
    setSaving(false);
    toast.success(FINANCIAL_SUCCESS_MESSAGE, { id: toastId });
    setRows([newCollectRow()]);
    setNote("");
    setStatement("");
  };

  const hasAnyCompanyBox = companyBoxes.length > 0;

  return (
    <div className="card">
      <div className="card-header"><div className="card-title">💵 تحصيل نقدية من تاجر</div></div>
      <div className="form-grid">
        <div className="form-group"><label>التاريخ</label><DateInput value={date} onChange={setDate} defaultToday /></div>
        <div className="form-group full"><label>البيان</label><input value={statement} onChange={(e) => setStatement(e.target.value)} /></div>
        <div className="form-group full"><label>ملاحظات</label><input value={note} onChange={(e) => setNote(e.target.value)} /></div>
      </div>

      <div className="card-header" style={{ marginTop: 8 }}>
        <div className="card-title">وسائل التحصيل (خزائن الشركة فقط)</div>
        <button type="button" className="btn btn-sm" onClick={add}>+ إضافة سطر</button>
      </div>

      {!hasAnyCompanyBox && (
        <div style={{ padding: 12, color: "var(--red)" }}>
          لا توجد خزائن استقبال فعّالة للشركة. أضف/فعّل خزينة شركة قبل تسجيل التحصيل.
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: 8 }}>
        {rows.map((row) => {
          const selectedBox = companyBoxes.find((b) => b.id === row.cash_box_id);
          const currency = selectedBox ? normalizeCurrency(selectedBox.currency) : "";
          return (
            <div key={row.uid} className="form-grid" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 8 }}>
              <div className="form-group"><label>التاجر</label>
                <select value={findActive(merchants, row.merchant_id)?.id || ""} onChange={(e) => update(row.uid, { merchant_id: e.target.value })}>
                  <option value="" disabled>اختر...</option>
                  {merchants.filter(isActive).map((m) => <option key={m.id} value={m.id}>{m.merchant_name}</option>)}
                </select>
              </div>
              <div className="form-group"><label>خزينة الاستقبال (الشركة)</label>
                <select value={row.cash_box_id} onChange={(e) => update(row.uid, { cash_box_id: e.target.value })}>
                  <option value="" disabled>اختر خزينة شركة...</option>
                  {["EGP", "USD", "LYD"].flatMap((cur) => {
                    const list = boxesByCurrency[cur] || [];
                    if (list.length === 0) return [];
                    return [
                      <optgroup key={cur} label={cur === "EGP" ? "جنيه مصري" : cur === "USD" ? "دولار" : "دينار ليبي"}>
                        {list.map((b) => (
                          <option key={b.id} value={b.id}>{labelForCompanyBox(b)}</option>
                        ))}
                      </optgroup>,
                    ];
                  })}
                </select>
              </div>
              <div className="form-group"><label>العملة</label>
                <input value={currency} readOnly disabled />
              </div>
              <div className="form-group"><label>المبلغ</label>
                <input type="number" min={0} value={row.amount} onChange={(e) => update(row.uid, { amount: e.target.value })} />
              </div>
              <div className="form-group" style={{ alignSelf: "end" }}>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  onClick={() => remove(row.uid)}
                  disabled={rows.length === 1}
                >
                  حذف
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <div style={{ padding: "0 8px", textAlign: "end", fontWeight: 600 }}>
        الإجمالي: {fmtDL(total)}
      </div>
      <div className="form-footer"><button data-confirm-save="تأكيد حفظ التحصيل" className="btn btn-gold" onClick={save} disabled={!hasAnyCompanyBox || saving}>{saving ? "جارٍ التأكيد..." : "💾 حفظ التحصيل"}</button></div>
    </div>
  );
}


type CollectionSplitLite = { id: string; source_table: string | null; source_id: string | null; currency: string | null; cancelled_at: string | null };

function HistoryTab({ collections, merchants, splits }: { collections: MerchantCashCollection[]; merchants: Merchant[]; splits: CollectionSplitLite[] }) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const { filtered, totalByCurrency, currencyById } = useMemo(
    () => summarizeMerchantCollectionsPeriod(collections, from, to, splits),
    [collections, from, to, splits],
  );
  const resolveCurrency = (c: MerchantCashCollection): string => {
    const isOpening = ((c as any).source_service_type === "opening_debit" || (c as any).source_service_type === "opening_credit");
    return normalizeCurrency(isOpening ? (c as any).opening_currency : (currencyById.get(c.id) ?? (c as any).currency));
  };
  return (
    <div className="card">
      <div className="card-header"><div className="card-title">📜 سجل التحصيلات النقدية</div></div>
      <div className="card-body">
        <div className="filter-bar" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 8, marginBottom: 12 }}>
          <div className="form-group"><label>التاريخ من</label><DateInput value={from} onChange={setFrom} /></div>
          <div className="form-group"><label>التاريخ إلى</label><DateInput value={to} onChange={setTo} /></div>
          <div className="form-group" style={{ display: "flex", alignItems: "flex-end" }}>
            <button className="btn" onClick={() => { setFrom(""); setTo(""); }}>إعادة تعيين</button>
          </div>
        </div>
        <div className="table-wrap">
          <table className="mobile-cards">
            <thead><tr><th>#</th><th>التاريخ</th><th>التاجر</th><th>المبلغ</th><th>العملة</th><th>البيان</th><th>ملاحظات</th></tr></thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr><td colSpan={7}><div className="empty"><div className="empty-text">لا توجد تحصيلات بعد</div></div></td></tr>
              ) : filtered.map((c, i) => {
                const cur = resolveCurrency(c);
                return (
                  <tr key={c.id}>
                    <td data-label="#">{i + 1}</td>
                    <td data-label="التاريخ">{c.date}</td>
                    <td className="bold" data-label="التاجر">{findActive(merchants, c.merchant_id)?.merchant_name || "—"}</td>
                    <td data-label="المبلغ">{fmtCurrency(Number(c.amount || 0), cur)}</td>
                    <td data-label="العملة">{cur}</td>
                    <td data-label="البيان">{(c as any).statement || ""}</td>
                    <td data-label="ملاحظات">{c.note || "—"}</td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot><tr><td colSpan={3}>الإجمالي</td><td colSpan={4}><CurrencyLines map={totalByCurrency} /></td></tr></tfoot>
          </table>

        </div>
      </div>
    </div>
  );
}

function IncomingTab({ txns, agentName, agents, splits }: { txns: Transaction[]; agentName: (id: string) => string; agents: Agent[]; splits: readonly any[] }) {
  const { rows: merchants } = useLive<Merchant>("merchants");
  const mName = (id: string | null) => findActive(merchants, id)?.merchant_name || "—";
  const [agentId, setAgentId] = useState("");
  const activeAgentId = findActiveAgent(agents, agentId)?.id || "";
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const { filtered, totalByCurrency, totalPaidByCurrency, amountsById } = useMemo(
    () => summarizeMerchantIncomingPeriod(txns, activeAgentId, from, to, splits),
    [txns, activeAgentId, from, to, splits],
  );
  const rowCurrency = (t: Transaction) =>
    normalizeCurrency((t as any).payment_currency || (t as any).currency || "EGP") as "EGP" | "USD" | "LYD";
  return (
    <div className="card">
      <div className="card-header"><div className="card-title">⬇️ مدفوعات واردة من وكلاء (تاجر الكاش)</div></div>
      <div className="card-body">
        <div className="filter-bar" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 8 }}>
          <SearchableSelect value={activeAgentId} onChange={setAgentId} options={activeAgentOptions(agents)} placeholder="كل الوكلاء" />
          <DateInput value={from} onChange={setFrom} placeholder="من" />
          <DateInput value={to} onChange={setTo} placeholder="إلى" />
        </div>
        <div className="table-wrap" style={{ marginTop: 12 }}>
          <table className="mobile-cards">
            <thead><tr><th>التاريخ</th><th>اسم الوكيل</th><th>التاجر</th><th>بيان السفر / الوجهة</th><th>قيمة تاجر الكاش</th><th>صافي تاجر الكاش بعد الخصم</th><th>إجمالي المدفوع</th></tr></thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr><td colSpan={7}><div className="empty"><div className="empty-text">لا توجد حركات</div></div></td></tr>
              ) : filtered.map((t) => {
                const cur = rowCurrency(t);
                return (
                <tr key={t.id}>
                  <td data-label="التاريخ">{t.date}</td>
                  <td className="bold" data-label="الوكيل">{agentName(t.agent_id)}</td>
                  <td data-label="التاجر">{mName(t.merchant_id)}</td>
                  <td data-label="بيان">{(t as any).statement || ""}</td>
                  <td data-label="تاجر الكاش">{fmtCurrency(amountsById.get(t.id)?.gross || 0, cur)}</td>
                  <td data-label="صافي تاجر الكاش بعد الخصم">{fmtCurrency(amountsById.get(t.id)?.net || 0, cur)}</td>
                  <td data-label="إجمالي المدفوع">{fmtCurrency(Number(t.total_paid || 0), cur)}</td>
                </tr>
              );})}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={5}>الإجمالي (صافي)</td>
                <td><CurrencyLines map={totalByCurrency} /></td>
                <td><CurrencyLines map={totalPaidByCurrency} /></td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    </div>
  );
}

function OutgoingTab({ txns, companyName, companies }: { txns: CompanyTransaction[]; companyName: (id: string) => string; companies: IssuingCompany[] }) {
  const [selectedCompanyId, setCompanyId] = useState("");
  const companyId = findActiveCompany(companies, selectedCompanyId)?.id || "";
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const { rows: merchants } = useLive<Merchant>("merchants");
  const mName = (id: string | null) => findActive(merchants, id)?.merchant_name || "—";
  const { filtered, totalByCurrency, totalPaidByCurrency } = useMemo(
    () => summarizeMerchantOutgoingPeriod(txns, companyId, from, to),
    [txns, companyId, from, to],
  );
  return (
    <div className="card">
      <div className="card-header"><div className="card-title">⬆️ مدفوعات صادرة لشركات (تاجر الكاش)</div></div>
      <div className="card-body">
        <div className="filter-bar" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 8 }}>
          <SearchableSelect value={companyId} onChange={setCompanyId} options={activeCompanyOptions(companies)} placeholder="كل الشركات" />
          <DateInput value={from} onChange={setFrom} placeholder="من" />
          <DateInput value={to} onChange={setTo} placeholder="إلى" />
        </div>
        <div className="table-wrap" style={{ marginTop: 12 }}>
          <table className="mobile-cards">
            <thead><tr><th>التاريخ</th><th>الشركة الصادرة</th><th>التاجر</th><th>بيان السفر / الوجهة</th><th>قيمة تاجر الكاش</th><th>صافي تاجر الكاش بعد الخصم</th><th>إجمالي المدفوع</th></tr></thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr><td colSpan={7}><div className="empty"><div className="empty-text">لا توجد حركات</div></div></td></tr>
              ) : filtered.map((t) => {
                const cur = normalizeCurrency((t as any).payment_currency || (t as any).currency || "EGP") as "EGP" | "USD" | "LYD";
                return (
                <tr key={t.id}>
                  <td data-label="التاريخ">{t.date}</td>
                  <td className="bold" data-label="الشركة">{companyName(t.company_id)}</td>
                  <td data-label="التاجر">{mName(t.merchant_id)}</td>
                  <td data-label="بيان">{(t as any).statement || ""}</td>
                  <td data-label="تاجر الكاش">{fmtCurrency(merchantCompanyOutflowAmount(t), cur)}</td>
                  <td data-label="صافي تاجر الكاش بعد الخصم">{fmtCurrency(merchantCompanyOutflowAmount(t), cur)}</td>
                  <td data-label="إجمالي المدفوع">{fmtCurrency(Number(t.total_paid || 0), cur)}</td>
                </tr>
              );})}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={5}>الإجمالي (صافي)</td>
                <td><CurrencyLines map={totalByCurrency} /></td>
                <td><CurrencyLines map={totalPaidByCurrency} /></td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    </div>
  );
}

function EditMerchantModal({ merchant, onClose }: { merchant: Merchant; onClose: () => void }) {
  const [form, setForm] = useState({
    merchant_name: merchant.merchant_name || "",
    phone: merchant.phone || "",
    whatsapp: merchant.whatsapp || "",
    supports_instapay: merchant.supports_instapay ?? true,
    supports_cash_wallet: merchant.supports_cash_wallet ?? true,
    supports_physical_cash: merchant.supports_physical_cash ?? true,
    status: (merchant as any).status || "نشط",
  });
  const [openings, setOpenings] = useState<OpeningEntry[]>([]);
  useEffect(() => {
    let alive = true;
    readEntityOpeningEntries("merchant", merchant.id).then((rows) => { if (alive) setOpenings(rows); }).catch(() => {});
    return () => { alive = false; };
  }, [merchant.id]);
  const [saving, setSaving] = useState(false);
  const set = (k: string, v: string | boolean) => setForm((p) => ({ ...p, [k]: v }));
  const save = async () => {
    if (!form.merchant_name.trim()) return toast.error("اسم التاجر مطلوب");
    setSaving(true);
    const { error } = await supabase.from("merchants").update({
      merchant_name: form.merchant_name.trim(),
      phone: form.phone.trim() || null,
      whatsapp: form.whatsapp.trim() || null,
      supports_instapay: form.supports_instapay,
      supports_cash_wallet: form.supports_cash_wallet,
      supports_physical_cash: form.supports_physical_cash,
      status: form.status || "نشط",
    } as any).eq("id", merchant.id);
    if (error) { setSaving(false); return toast.error(error.message); }
    try {
      await syncEntityOpeningEntries("merchant", merchant.id, openings);
    } catch (e: any) {
      setSaving(false);
      return toast.error(e?.message || "فشل حفظ الأرصدة الافتتاحية");
    }
    setSaving(false);
    onClose();
  };
  if (typeof document === "undefined") return null;
  return createPortal(
    <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 9999, padding: 16 }}>
      <div onClick={(e) => e.stopPropagation()} className="card" style={{ width: "100%", maxWidth: 780, maxHeight: "90vh", overflow: "auto", margin: 0 }}>
        <div className="card-header"><div className="card-title">✏️ تعديل بيانات التاجر</div></div>
        <div className="form-grid">
          <div className="form-group"><label>اسم التاجر</label><input value={form.merchant_name} onChange={(e) => set("merchant_name", e.target.value)} /></div>
          <div className="form-group"><label>الهاتف</label><input value={form.phone} onChange={(e) => set("phone", e.target.value)} /></div>
          <div className="form-group"><label>الواتساب</label><input value={form.whatsapp} onChange={(e) => set("whatsapp", e.target.value)} /></div>
          <div className="form-group"><label>الحالة</label>
            <select value={form.status} onChange={(e) => set("status", e.target.value)}>
              <option value="نشط">نشط</option>
              <option value="غير نشط">غير نشط</option>
            </select>
          </div>
          <div className="form-group full">
            <label style={{ fontWeight: 700, marginBottom: 8 }}>طرق الدفع المتاحة</label>
            <div style={{ display: "grid", gap: 8, gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))" }}>
              <label style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", border: "1px solid var(--border)", borderRadius: 8, background: "var(--card)", whiteSpace: "nowrap", height: 42, fontSize: 14 }}><input type="checkbox" checked={form.supports_physical_cash} onChange={(e) => set("supports_physical_cash", e.target.checked)} /> نقدي</label>
              <label style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", border: "1px solid var(--border)", borderRadius: 8, background: "var(--card)", whiteSpace: "nowrap", height: 42, fontSize: 14 }}><input type="checkbox" checked={form.supports_instapay} onChange={(e) => set("supports_instapay", e.target.checked)} /> انستا</label>
              <label style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", border: "1px solid var(--border)", borderRadius: 8, background: "var(--card)", whiteSpace: "nowrap", height: 42, fontSize: 14 }}><input type="checkbox" checked={form.supports_cash_wallet} onChange={(e) => set("supports_cash_wallet", e.target.checked)} /> فودافون كاش</label>
            </div>
          </div>
        </div>
        <OpeningEntriesEditor value={openings} onChange={setOpenings} />
        <div className="form-footer" style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
          <button type="button" className="action-btn" onClick={onClose} disabled={saving}>إلغاء</button>
          <button data-confirm-save="تأكيد حفظ التعديلات" type="button" className="btn btn-gold" onClick={save} disabled={saving}>💾 حفظ التعديلات</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}


type StatementMovement = {
  id: string;
  date: string;
  createdAt: string;
  type: "وارد من وكيل" | "صادر لشركة" | "تحصيل نقدية من التاجر" | "صرف نقدية للتاجر" | "صرف نقدية لوكيل" | "تحويل لـ USD" | "رصيد سابق";
  statement: string;
  gross: number;
  commission: number;
  net: number;
  delta: number; // signed effect on merchant balance (EGP)
  currency: string; // "EGP" by default; opening rows carry the user-chosen currency
  sourceTable: CancellableTable;
  sourceId: string;
  isOpeningCarryForward?: boolean;
};


function MerchantStatementTab({
  merchants, incomingTxns, outgoingTxns, cashMoveTxns, collections, conversions, splits,
}: {
  merchants: Merchant[];
  incomingTxns: Transaction[];
  outgoingTxns: CompanyTransaction[];
  cashMoveTxns: Transaction[];
  collections: MerchantCashCollection[];
  conversions: UsdTreasuryTransaction[];
  splits: CollectionSplitLite[];
}) {
  const [selectedMerchantId, setMerchantId] = useState<string>(() => merchants.find(isActive)?.id || "");
  const today = cairoToday();
  const [monthKey, setMonthKey] = useState<string>(() => currentMonthKey(today));
  const [typeFilter, setTypeFilter] = useState<"all" | "incoming" | "outgoing" | "collection" | "cashout" | "conversion">("all");
  const [currencyFilter, setCurrencyFilter] = useState<string>("");
  const [search, setSearch] = useState("");

  const merchant = findActive(merchants, selectedMerchantId);
  const merchantId = merchant?.id || "";
  // Single Source of Truth: نستدعي `buildMerchantMovements` من المحرك بدلاً
  // من إعادة كتابة نفس الحلقات هنا. أي تعديل مستقبلي على منطق كشف حساب
  // التاجر (نوع حركة جديد، شرط استبعاد، ...) يحدث في مكان واحد فقط
  // وينعكس تلقائياً على: الكشف + الكروت + قائمة التجار + التقارير.
  const movements = useMemo<StatementMovement[]>(() => {
    if (!merchantId) return [];
    return buildMerchantMovements(merchantId, {
      incomingTxns,
      outgoingTxns,
      cashMoveTxns,
      collections,
      conversions,
      splits,
    }) as unknown as StatementMovement[];
  }, [merchantId, incomingTxns, outgoingTxns, cashMoveTxns, collections, conversions, splits]);

  const monthOptions = useMemo(
    () => buildMonthOptions(movements.map((m) => m.date), today),
    [movements, today],
  );
  const period = useMemo(() => monthPeriodFor(monthKey, today), [monthKey, today]);

  // نفس منطق الوكيل/الشركة: رصيد ما قبل بداية الشهر يظهر كسطر افتراضي فقط.
  // لا يتم إنشاء أو تعديل أي حركة في قاعدة البيانات.
  const monthlyMovements = useMemo<StatementMovement[]>(() => {
    const opening = new Map<string, number>();
    const monthRows: StatementMovement[] = [];
    for (const m of movements) {
      const cur = m.currency || "EGP";
      const d = String(m.date || "").slice(0, 10);
      if (!d || d < period.start) {
        opening.set(cur, (opening.get(cur) || 0) + Number(m.delta || 0));
        continue;
      }
      if (d >= period.endExclusive) continue;
      monthRows.push(m);
    }
    const openingRows: StatementMovement[] = Array.from(opening.entries())
      .filter(([, net]) => Math.abs(net) > 0.0000001)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([currency, net]) => ({
        id: `opening:${merchantId || "merchant"}:${period.monthKey}:${currency}`,
        date: period.start,
        createdAt: "",
        type: "رصيد سابق",
        statement: "رصيد سابق",
        gross: Math.abs(net),
        commission: 0,
        net: Math.abs(net),
        delta: net,
        currency,
        sourceTable: "transactions" as CancellableTable,
        sourceId: "",
        isOpeningCarryForward: true,
      }));
    return [...openingRows, ...monthRows];
  }, [movements, period, merchantId]);

  const debouncedSearch = useDebouncedValue(search, 250);
  const filtered = useMemo(() => monthlyMovements.filter((m) => {
    const opening = Boolean(m.isOpeningCarryForward);
    if (!opening && typeFilter === "incoming" && m.type !== "وارد من وكيل") return false;
    if (!opening && typeFilter === "outgoing" && m.type !== "صادر لشركة") return false;
    if (!opening && typeFilter === "collection" && m.type !== "تحصيل نقدية من التاجر") return false;
    if (!opening && typeFilter === "cashout" && m.type !== "صرف نقدية للتاجر") return false;
    if (!opening && typeFilter === "conversion" && m.type !== "تحويل لـ USD") return false;
    if (currencyFilter && (m.currency || "EGP") !== currencyFilter) return false;
    if (!opening && debouncedSearch && !`${m.type} ${m.statement}`.toLowerCase().includes(debouncedSearch.toLowerCase())) return false;
    return true;
  }), [monthlyMovements, typeFilter, currencyFilter, debouncedSearch]);
  const currencyOptions = useMemo(
    () => Array.from(new Set(movements.map((m) => m.currency || "EGP"))).sort(),
    [movements],
  );

  // Per-currency running balance. Each currency accumulates independently so
  // EGP, USD, LYD, ... never mix into a single total.
  const withRunning = useMemo(() => {
    const bals = new Map<string, number>();
    return filtered.map((m) => {
      const cur = m.currency || "EGP";
      const next = (bals.get(cur) || 0) + m.delta;
      bals.set(cur, next);
      return { ...m, balance: next, countsInEgp: cur === "EGP" };
    });
  }, [filtered]);

  const { pageRows: pageMovements, Controls, page, pageSize } = usePagination(withRunning, 50);

  const totals = useMemo(() => summarizeMerchantMovementTotals(filtered), [filtered]);
  const totalIncoming = totals.totalIncoming;
  const totalOutgoing = totals.totalOutgoing;
  const totalCollected = totals.totalCollected;
  const totalPaidOut = totals.totalPaidOut;
  const totalConverted = totals.totalConverted;
  const totalCommission = totals.totalCommission;
  const byCurrency = totals.byCurrency as CurrencyTotal[];

  // Per-currency final balances (last row of each currency) — display-only.
  const finalByCurrency = useMemo(() => {
    const map = new Map<string, number>();
    for (const m of withRunning) map.set(m.currency || "EGP", m.balance);
    return Array.from(map.entries());
  }, [withRunning]);
  const finalBalance = finalByCurrency.find(([c]) => c === "EGP")?.[1] ?? 0;

  const [visible, setVisible] = usePersistentColumnVisibility("merchant-statement", MERCHANT_STATEMENT_COLUMNS);
  const isVisible = (k: string) => visible[k] !== false;
  const visibleCount = MERCHANT_STATEMENT_COLUMNS.filter((c) => isVisible(c.key)).length;

  const buildExport = () => ({
    title: `كشف حساب تاجر الكاش${merchant?.merchant_name ? ` — ${merchant.merchant_name}` : ""} — ${monthLabel(period.monthKey)}${currencyFilter ? ` (${currencyFilter})` : ""}`,
    subtitle: `${merchant?.merchant_name || ""} — من ${period.start} إلى ${period.endInclusive}`,
    fileName: buildArabicFileName("كشف حساب تاجر الكاش", merchant?.merchant_name, currencyFilter),
    summary: (() => {
      const CUR_NAMES: Record<string, string> = {
        EGP: "الجنيه المصري",
        USD: "الدولار الأمريكي",
        LYD: "الدينار الليبي",
      };
      const LABELS = { debit: "مستحق على التاجر", credit: "مستحق للتاجر", balanced: "متوازن" };
      const base = [
        { label: "إجمالي الوارد", value: formatCurrencyMap(totalIncoming) },
        { label: "النقدية المحصلة من التاجر", value: formatCurrencyMap(totalCollected) },
        { label: "إجمالي الصادر للشركات", value: formatCurrencyMap(totalOutgoing) },
        { label: "النقدية المصروفة للتاجر", value: formatCurrencyMap(totalPaidOut) },
        { label: "نسبة التاجر (1%)", value: formatCurrencyMap(totalCommission) },
      ];

      const perCurrency = byCurrency.flatMap((t) => {
        const name = CUR_NAMES[t.currency] || t.currency;
        const status = t.net > 0 ? LABELS.debit : t.net < 0 ? LABELS.credit : LABELS.balanced;
        return [
          { label: `— ${name} —`, value: "" },
          { label: `مدين (${name})`, value: fmtCurrency(t.debit, t.currency) },
          { label: `دائن (${name})`, value: fmtCurrency(t.credit, t.currency) },
          { label: `الصافي (${name})`, value: fmtCurrency(Math.abs(t.net), t.currency) },
          { label: `حالة الحساب (${name})`, value: status },
          { label: `عدد الحركات (${name})`, value: String(t.count ?? 0) },
        ];
      });
      return [...base, ...perCurrency];
    })(),
    columns: ([
      { header: "#", key: "n" },
      { header: "التاريخ", key: "date" },
      { header: "نوع الحركة", key: "type" },
      { header: "البيان", key: "statement" },
      { header: "المبلغ", key: "gross" },
      { header: "النسبة", key: "commission" },
      { header: "الصافي", key: "net" },
      { header: "الرصيد الحالي", key: "balance" },
    ] as Array<{ header: string; key: string }>).filter((c) => isVisible(c.key)),
    rows: withRunning.map((m, i) => ({
      n: i + 1, date: m.date, type: m.type, statement: m.statement,
      gross: fmtCurrency(m.gross, m.currency), gross__excel: m.gross,
      commission: fmtCurrency(m.commission, m.currency), commission__excel: m.commission,
      net: fmtCurrency(m.net, m.currency), net__excel: m.net,
      balance: fmtCurrency(m.balance, m.currency), balance__excel: m.balance,
    })),
  });

  if (merchants.length === 0) {
    return (
      <div className="card"><div className="card-body"><div className="empty"><div className="empty-icon">🤝</div><div className="empty-text">أضف تاجرًا أولاً لعرض كشف الحساب</div></div></div></div>
    );
  }

  return (
    <>
      <div className="card">
        <div className="card-header">
          <div className="card-title"><FileText size={18} style={{ verticalAlign: "middle", marginInlineEnd: 6 }} /> كشف حساب التاجر</div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <ColumnVisibility columns={MERCHANT_STATEMENT_COLUMNS} visible={visible} onChange={setVisible} />
            <ExportButton disabled={withRunning.length === 0} getData={buildExport} whatsapp={{ phone: (merchant as any)?.whatsapp || (merchant as any)?.phone || null, recipientName: (merchant as any)?.merchant_name || null }} />
          </div>
        </div>
        <div className="card-body">
          <div className="form-grid" style={{ marginBottom: 12, gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))" }}>
            <div className="form-group">
              <label>التاجر</label>
              <SearchableSelect value={merchantId} onChange={setMerchantId} options={activeOptions(merchants, (m) => m.merchant_name)} allowClear={false} />
            </div>
            <MonthPeriodPicker monthKey={monthKey} onChange={setMonthKey} options={monthOptions} period={period} today={today} />
            <div className="form-group">
              <label>نوع الحركة</label>
              <SearchableSelect
                value={typeFilter}
                onChange={(v) => setTypeFilter((v as typeof typeFilter) || "all")}
                options={[
                  { value: "all", label: "كل الحركات" },
                  { value: "incoming", label: "وارد من وكيل" },
                  { value: "outgoing", label: "صادر لشركة" },
                  { value: "collection", label: "تحصيل نقدية من التاجر" },
                  { value: "cashout", label: "صرف نقدية" },
                  { value: "conversion", label: "تحويل لـ USD" },
                ]}
                allowClear={false}
              />
            </div>
            <CurrencyFilter value={currencyFilter} onChange={setCurrencyFilter} options={currencyOptions} />
            <div className="form-group full"><label><Search size={12} /> بحث سريع</label><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="ابحث في البيان أو نوع الحركة..." /></div>
          </div>

          {merchant && (
            <div className="two-col" style={{ marginBottom: 16 }}>
              <div>
                <div className="stat-row"><span className="stat-key">اسم التاجر</span><span className="stat-val bold">{merchant.merchant_name}</span></div>
                <div className="stat-row"><span className="stat-key"><Phone size={12} /> الهاتف</span><span className="stat-val">{merchant.phone || "—"}</span></div>
                <div className="stat-row"><span className="stat-key">الواتساب</span><span className="stat-val">{merchant.whatsapp || "—"}</span></div>
              </div>
              <div>
                <div className="stat-row"><span className="stat-key"><Percent size={12} /> نسبة التاجر</span><span className="stat-val">1%</span></div>
                <div className="stat-row"><span className="stat-key">تاريخ إنشاء الحساب</span><span className="stat-val">{merchant.created_at ? String(merchant.created_at).slice(0, 10) : "—"}</span></div>
                <div className="stat-row"><span className="stat-key">الرصيد الحالي</span><span className="stat-val bold">{finalByCurrency.length === 0 ? fmtDL(0) : finalByCurrency.map(([c, v]) => fmtCurrency(v, c)).join(" · ")}</span></div>
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="account-summary kpi-rich kpi-merchants">
        <div className="sum-box green">
          <span className="kpi-icon"><ArrowDownCircle size={20} strokeWidth={2} /></span>
          <div className="kpi-text"><div className="label">الوارد من الوكلاء</div><div className="val"><CurrencyLines map={totalIncoming} /></div></div>
        </div>
        <div className="sum-box gold">
          <span className="kpi-icon"><Banknote size={20} strokeWidth={2} /></span>
          <div className="kpi-text"><div className="label">النقدية المحصلة من التاجر</div><div className="val"><CurrencyLines map={totalCollected} /></div></div>
        </div>
        <div className="sum-box red">
          <span className="kpi-icon"><ArrowUpCircle size={20} strokeWidth={2} /></span>
          <div className="kpi-text"><div className="label">الصادر للشركات</div><div className="val"><CurrencyLines map={totalOutgoing} /></div></div>
        </div>
        <div className="sum-box red">
          <span className="kpi-icon"><ArrowUpFromLine size={20} strokeWidth={2} /></span>
          <div className="kpi-text"><div className="label">النقدية المصروفة للتاجر</div><div className="val"><CurrencyLines map={totalPaidOut} /></div></div>
        </div>
        <div className="sum-box">
          <span className="kpi-icon"><Percent size={20} strokeWidth={2} /></span>
          <div className="kpi-text"><div className="label">نسبة التاجر (1%)</div><div className="val"><CurrencyLines map={totalCommission} /></div></div>
        </div>
        <div className="sum-box hero">
          <span className="kpi-icon"><Wallet size={22} strokeWidth={2} /></span>
          <div className="kpi-text">
            <div className="label">صافي الرصيد</div>
            <div className="val"><CurrencyLines map={totals.balance} /></div>
            <div className="kpi-sub">الرصيد الحالي بعد التحصيلات — كل عملة مستقلة</div>
          </div>
        </div>
      </div>


      <CurrencyTotalsCards totals={byCurrency} entityKind="merchant" />


      <div className="card">
        <div className="card-header"><div className="card-title">💳 الحركات المالية</div></div>
        <div className="card-body">
          <div className="table-wrap enterprise-table">
            <table className="mobile-cards">
              <thead><tr>
                {isVisible("n") && <th>#</th>}
                {isVisible("date") && <th>التاريخ</th>}
                {isVisible("type") && <th>نوع الحركة</th>}
                {isVisible("statement") && <th>البيان</th>}
                {isVisible("gross") && <th className="num-col">المبلغ</th>}
                {isVisible("commission") && <th className="num-col">النسبة</th>}
                {isVisible("net") && <th className="num-col">الصافي</th>}
                {isVisible("balance") && <th className="num-col">الرصيد الحالي</th>}
                {isVisible("actions") && <th>إجراءات</th>}
              </tr></thead>
              <tbody>
                {withRunning.length === 0 ? (
                  <tr><td colSpan={visibleCount}><div className="empty"><div className="empty-icon">💳</div><div className="empty-text">لا توجد حركات مطابقة</div></div></td></tr>
                ) : pageMovements.map((m, i) => {
                  const idx = page * pageSize + i;
                  const opening = Boolean(m.isOpeningCarryForward);
                  const color = m.type === "وارد من وكيل" ? "#15803D" : "#B91C1C";
                  return (
                    <tr key={m.id} style={opening ? { background: "rgba(30,58,138,0.06)", fontWeight: 700 } : undefined}>
                      {isVisible("n") && <td data-label="#">{idx + 1}</td>}
                      {isVisible("date") && <td data-label="التاريخ">{m.date}</td>}
                      {isVisible("type") && <td data-label="نوع الحركة"><span className="badge">{m.type}</span></td>}
                      {isVisible("statement") && <td data-label="البيان">{m.statement}</td>}
                      {isVisible("gross") && <td className="num-col" data-label="المبلغ">{fmtCurrency(m.gross, m.currency)}</td>}
                      {isVisible("commission") && <td className="num-col" data-label="النسبة">{fmtCurrency(m.commission, m.currency)}</td>}
                      {isVisible("net") && <td className="num-col" data-label="الصافي" style={{ color, fontWeight: 700 }}>{m.delta >= 0 ? "+" : "-"}{fmtCurrency(Math.abs(m.delta), m.currency)}</td>}
                      {isVisible("balance") && <td className="num-col" data-label="الرصيد" style={{ fontWeight: 800, color: m.balance >= 0 ? "#15803D" : "#B91C1C" }}>{fmtCurrency(m.balance, m.currency)}</td>}
                      {isVisible("actions") && (
                        <td data-label="إجراءات">
                          {!opening && <>
                            <EditTransactionButton table={m.sourceTable} id={m.sourceId} cancelled={false} />
                            <CancelTransactionButton
                              table={m.sourceTable} id={m.sourceId} cancelled={false}
                              permissionTable={m.sourceTable === "transactions" ? "merchant_cash_collections" : m.sourceTable}
                            />
                          </>}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr><td colSpan={visibleCount} style={{ fontWeight: 800 }}>الإجماليات حسب العملة — النسبة: <CurrencyLines map={totalCommission} /> · الصافي: <CurrencyLines map={totals.balance} /></td></tr>
                <tr><td colSpan={visibleCount} style={{ fontWeight: 800, background: "var(--card)" }}>الرصيد الحالي حسب العملة — {finalByCurrency.length === 0 ? "—" : finalByCurrency.map(([c, v]) => fmtCurrency(v, c)).join(" · ")}</td></tr>
              </tfoot>
            </table>
          </div>
          <Controls />
        </div>
      </div>
    </>
  );
}
