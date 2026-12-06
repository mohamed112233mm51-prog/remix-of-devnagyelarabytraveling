import { usePassengerClassification } from "@/hooks/usePassengerClassification";
import { resolvePassengerType, passengerDraftError } from "@/lib/passengerClassification";
import { useCompleteFinancialTable } from "@/hooks/useCompleteFinancialTables";
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Plus, Pencil, Trash2, Search, X, CheckCircle2, RefreshCw } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import {
  useLive, useDropdownOptions, withSelected,
  type Agent, type Execution, type ExecutionServiceItem, type IssuingCompany, type Merchant,
} from "@/lib/db";
import { postExecutionFinancials, deleteExecutionWithFinancials } from "@/lib/executionPosting";
import { usePerm } from "@/hooks/usePerm";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { PaginationControls } from "@/hooks/usePagination";
import { useExecutionFacet, useExecutionListData } from "@/hooks/useExecutionListData";
import { EXECUTION_LIST_QUERY_KEY, executionListFilters, readExecutionExport, type ExecutionListFacet } from "@/lib/executionList";
import { useQueryClient } from "@tanstack/react-query";
import { AppErrorBoundary } from "@/components/AppErrorBoundary";
import { Modal } from "@/components/Modal";
import { confirmDialog } from "@/lib/confirm";
import { toDisplayDate, parseDisplayDate, isValidDisplayDate } from "@/lib/dateFormat";
import { deriveDobIsoFromEgyptianNationalId } from "@/lib/executionPassengerIdentity";
import { ExportButton } from "@/components/ExportButton";
import * as CF from "@/components/ColumnFilter";
import { ColumnVisibility, type ColumnDef } from "@/components/ColumnVisibility";
import { usePersistentColumnVisibility } from "@/hooks/usePersistentColumnVisibility";
import { ensureApprovalFines, computeApprovalExpiry, cairoToday } from "@/lib/approvalFines";
import { isAbsentStatus, ABSENT_FIELD_STYLE, ABSENT_ROW_STYLE } from "@/lib/absentApproval";
import { SearchableSelect } from "@/components/inputs/SearchableSelect";
import { NumberInput } from "@/components/inputs/NumberInput";
import { DateInput } from "@/components/inputs/DateInput";
import { PassportExpiryNotice } from "@/components/PassportExpiryNotice";
import { PassportExpirySaveDialog } from "@/components/PassportExpirySaveDialog";
import { normalizePassportExpiryDate, passportExpirySaveError, isPassportExpirySaveError } from "@/lib/passportExpiry";
import { currencyShortLabel } from "@/lib/pricingMatch";
import { useExecutionServicePricing, executionServicesForSave, type ExecutionServiceDraft } from "@/hooks/useExecutionServicePricing";
import { useAuth } from "@/hooks/useAuth";
import { canViewProfitPermission, NET_PROFIT_PERMISSION_KEY } from "@/lib/permissionKeys";
import { usePersistentState } from "@/hooks/usePersistentState";
import { activeOptions } from "@/lib/activeFilter";
import {
  computeExecutionProfitEGP,
  loadCurrencyBuyRows,
  resolveRateFromRows,
  aggregateExecutionByCurrency,
  type CurrencyBuyRow,
  type FxLocks,
} from "@/lib/executionProfit";

export const Route = createFileRoute("/executions")({
  component: () => <AppErrorBoundary><ExecutionsPage /></AppErrorBoundary>,
});

const NAVY = "#0f1b3d", GOLD = "#d4af37";
const PAYMENT_METHODS = ["نقدي", "إنستاباي", "محفظة", "تاجر إنستاباي", "تاجر محفظة", "تاجر نقدي"] as const;

const SERVICE_KINDS = ["موافقة أمنية", "تذكرة طيران", "استثمار ليبي"] as const;

function ExecutionsPage() {
  const perm = usePerm("executions");
  const queryClient = useQueryClient();
  const { rows: agents } = useLive<Agent>("agents");
  const { rows: companies } = useLive<IssuingCompany>("issuing_companies");
  const { rows: merchants } = useLive<Merchant>("merchants");
  // status = حالة الموافقة, operation_status = حالة العملية
  const APPROVAL_STATUSES = useDropdownOptions("execution_status" as any);
  const OPERATION_STATUSES = useDropdownOptions("operation_status" as any);
  const DEPARTURES = useDropdownOptions("departure_from" as any);
  const DESTINATIONS = useDropdownOptions("destination");
  const AIRLINES = useDropdownOptions("airline");
  const SERVICE_KIND_OPTS = useDropdownOptions("service_kind" as any);
  const PASSENGER_TYPES = useDropdownOptions("passenger_type" as any);

  // Approval validity days + fine amount from app_settings (mirrors submissions logic)
  const [validityDays, setValidityDays] = useState<number>(30);
  const [fineAmount, setFineAmount] = useState<number>(0);
  useEffect(() => {
    supabase.from("app_settings").select("value").eq("key", "approval_validity_days").maybeSingle()
      .then(({ data }) => {
        const v = (data as any)?.value?.v;
        if (typeof v === "number" && v > 0) setValidityDays(v);
      });
    supabase.from("app_settings").select("value").eq("key", "approval_expiry_fine").maybeSingle()
      .then(({ data }) => {
        const v = (data as any)?.value?.v;
        if (typeof v === "number" && v >= 0) setFineAmount(v);
      });
  }, []);

  // Pure date compare in Africa/Cairo. today <= expiry → جارية, today > expiry → منتهية.
  const computeValidity = (e: Execution): { expiry: string; expired: boolean } | null => {
    if (!(e as any).approval_validity_enabled) return null;
    const expiry = computeApprovalExpiry((e as any).issue_date ?? null, validityDays);
    if (!expiry) return null;
    const today = cairoToday();
    return { expiry, expired: today > expiry };
  };

  // Prefill from a submission (if user clicked "تحويل التقديم إلى تنفيذ").
  // Read synchronously in the useState initializer so React StrictMode's
  // double-mount in dev cannot collapse the form back to the list before
  // the user has saved (a useEffect-based read would remove the key on the
  // first mount and find nothing on the second).
  const initialPrefill = (() => {
    if (typeof window === "undefined") return null;
    try {
      const raw = sessionStorage.getItem("execution:fromSubmission");
      if (!raw) return null;
      const sub = JSON.parse(raw);
      if (!sub || typeof sub !== "object" || Array.isArray(sub)) return null;
      const submissionServices = Array.isArray(sub.services) ? sub.services : [];
      return {
        id: "",
        submission_id: sub.id,
        passenger_name: sub.passenger_name,
        national_id: sub.national_id,
        dob: sub.dob,
        passport: sub.passport,
        passport_expiry_date: normalizePassportExpiryDate(sub.passport_expiry_date),
        birth_place: sub.birth_place,
        agent_id: sub.agent_id,
        status: "",
        operation_status: "",
        departure_from: sub.departure_from,
        destination: null, airline: null, travel_date: null,
        notes: sub.notes,
        approval_company_id: sub.approval_company_id || null,
        passenger_type: sub.passenger_type || null,
        issue_date: sub.issue_date || null,
        approval_validity_enabled: !!sub.approval_validity_enabled,
        services: submissionServices.map((s: string) => ({ service_type: String(s || ""), count: 1, agent_price: 0, company_price: 0, company_value: 0 })).filter((s: { service_type: string }) => s.service_type),
        created_at: "", updated_at: "",
      } as any as Execution;
    } catch { return null; }
  })();

  const [tab, setTab] = useState<"list" | "add">(initialPrefill ? "add" : "list");
  const [editing, setEditing] = useState<Execution | null>(initialPrefill);
  const activeCompanies = useMemo(() => companies.filter((c) => (c.status || "نشط") === "نشط"), [companies]);
  const companyName = (id: string | null | undefined) =>
    (id && companies.find((c) => c.id === id)?.company_name) || "—";
  const agentName = (id: string | null) => agents.find((a) => a.id === id)?.name || "—";

  // Clear the prefill key only after both StrictMode mounts have read it.
  useEffect(() => {
    if (!initialPrefill) return;
    const t = setTimeout(() => {
      try { sessionStorage.removeItem("execution:fromSubmission"); } catch {}
    }, 0);
    return () => clearTimeout(t);

  }, []);

  // This may target a row from another page or from the archive.
  useEffect(() => {
    const openId = sessionStorage.getItem("executions:openId");
    if (!openId || !perm.view) return;
    const controller = new AbortController();
    void supabase.from("executions").select("*").eq("id", openId)
      .abortSignal(controller.signal).maybeSingle().then(({ data, error }) => {
        if (controller.signal.aborted) return;
        if (error) { toast.error("تعذر فتح التنفيذ المطلوب"); return; }
        if (sessionStorage.getItem("executions:openId") !== openId) return;
        sessionStorage.removeItem("executions:openId");
        if (!data) { toast.error("التنفيذ المطلوب غير متاح"); return; }
        setEditing(data as unknown as Execution);
        setTab("add");
      });
    return () => controller.abort();
  }, [perm.view]);

  const svcText = (e: Execution, side: "company" | "agent") => {
    const svcs = Array.isArray(e.services) ? e.services : [];
    const isCompanySvc = (s: any) => s?.kind === "company" || (!s?.kind && Number(s?.company_price || 0) > 0);
    const isAgentSvc = (s: any) => s?.kind === "agent" || (!s?.kind && Number(s?.agent_price || 0) > 0);
    const list = svcs.filter(side === "company" ? isCompanySvc : isAgentSvc);
    return list.map((s: any) => s?.service_type).filter(Boolean).join(" + ");
  };



  // Column definitions
  const EXECUTION_COLUMNS: (ColumnDef & { accessor: (e: Execution) => string } & (
    | { filter: "multi"; key: ExecutionListFacet | "validity" }
    | { filter?: "text" | "date" }
  ))[] = [
    { key: "name", label: "الاسم", filter: "text", accessor: (e) => e.passenger_name || "" },
    { key: "nid", label: "الرقم القومي", filter: "text", accessor: (e) => e.national_id || "" },
    { key: "dob", label: "تاريخ الميلاد", filter: "date", accessor: (e) => e.dob || "" },
    { key: "passport", label: "رقم الجواز", filter: "text", accessor: (e) => e.passport || "" },
    { key: "birth_place", label: "محل الميلاد", filter: "text", accessor: (e) => e.birth_place || "" },
    { key: "agent", label: "الوكيل", filter: "multi", accessor: (e) => agentName(e.agent_id) },
    { key: "status", label: "الحالة", filter: "multi", accessor: (e) => e.status || "" },
    { key: "op_status", label: "حالة العملية", filter: "multi", accessor: (e) => e.operation_status || "" },
    { key: "departure", label: "جهة المغادرة", filter: "multi", accessor: (e) => e.departure_from || "" },
    { key: "destination", label: "الوجهة", filter: "multi", accessor: (e) => e.destination || "" },
    { key: "airline", label: "الطيران", filter: "multi", accessor: (e) => e.airline || "" },
    { key: "travel_date", label: "تاريخ المغادرة", filter: "date", accessor: (e) => e.travel_date || "" },
    { key: "company", label: "جهة الموافقة", filter: "multi", accessor: (e) => companyName((e as any).approval_company_id) },
    { key: "company_services", label: "خدمات الشركة", filter: "multi", accessor: (e) => svcText(e, "company") },
    { key: "agent_services", label: "خدمات الوكيل", filter: "multi", accessor: (e) => svcText(e, "agent") },
    { key: "passenger_type", label: "نوع المسافر", filter: "multi", accessor: (e) => (e as any).passenger_type || "" },
    { key: "notes", label: "ملاحظات", filter: "text", accessor: (e) => e.notes || "" },
    { key: "validity", label: "صلاحية الموافقة", filter: "multi", accessor: (e) => {
      const r = computeValidity(e); return r ? `${r.expiry} (${r.expired ? "منتهية" : "جارية"})` : "-";
    } },
    { key: "created_at", label: "تاريخ إنشاء التنفيذ", accessor: (e) => toDisplayDate(e.created_at) },
  ];

  const initialFilters = (): Record<string, CF.ColumnFilterState> => {
    const o: Record<string, CF.ColumnFilterState> = {};
    for (const c of EXECUTION_COLUMNS) {
      o[c.key] = c.filter === "date" ? CF.emptyDateRange() : c.filter === "multi" ? CF.emptyMultiSelect() : CF.emptyText();
    }
    return o;
  };
  const [filters, setFilters] = useState<Record<string, CF.ColumnFilterState>>(() => CF.sanitizeFilterMap(undefined, initialFilters()));
  const setF = (k: string, s: CF.ColumnFilterState) => {
    setRequestedPage(0);
    setFilters((p) => CF.sanitizeFilterMap({ ...p, [k]: s }, initialFilters()));
  };
  const resetAll = () => { setRequestedPage(0); setFilters(initialFilters()); };
  const safeFilters = filters;
  const anyActive = Object.values(safeFilters).some(CF.isFilterActive);

  const [visible, setVisible] = usePersistentColumnVisibility("executions", EXECUTION_COLUMNS);
  const visibleColumns = EXECUTION_COLUMNS.filter((c) => visible[c.key] !== false);

  const todayISO = cairoToday();
  const [archiveMode, setArchiveMode] = useState(false);
  const [archiveMonth, setArchiveMonth] = useState("");
  const [requestedPage, setRequestedPage] = useState(0);
  const [pageSize, setPageSize] = useState(50);
  const debouncedFilters = useDebouncedValue(filters, 250);
  const settlingFilters = filters !== debouncedFilters;
  const scope = {
    today: todayISO, archive: archiveMode, month: archiveMonth,
    filters: executionListFilters(debouncedFilters), validityDays,
  };
  const { meta, result } = useExecutionListData(scope, requestedPage, pageSize, tab === "list", settlingFilters);
  const page = result.data?.page ?? requestedPage;
  const pageRows = settlingFilters ? [] : result.data?.rows ?? [];
  const total = result.data?.total ?? 0;
  const archiveMonthOptions = [...(meta.data?.months ?? [])].sort().reverse();
  const refreshReadModel = () => void queryClient.invalidateQueries({ queryKey: EXECUTION_LIST_QUERY_KEY });

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const onDelete = async (row: Execution) => {
    if (!perm.delete) return;
    if (!row?.id || !UUID_RE.test(row.id)) {
      toast.error("معرّف العملية غير صحيح");
      return;
    }
    const ok = await confirmDialog(`سيتم حذف التنفيذ "${row.passenger_name}" وإلغاء كل الحركات المالية المرتبطة. هل تريد المتابعة؟`, { confirmLabel: "حذف" });
    if (!ok) return;
    try {
      await deleteExecutionWithFinancials(row.id, row);
      refreshReadModel();
      toast.success("تم الحذف وإلغاء الحركات المالية");
    } catch (e: any) {
      toast.error(e?.message || "حدث خطأ");
    }
  };

  const applyTodayFilter = () => {
    const base = initialFilters();
    base["travel_date"] = { type: "dateRange", from: todayISO, to: todayISO } as CF.ColumnFilterState;
    setRequestedPage(0);
    setFilters(base);
    setTab("list");
  };

  const buildExportData = async () => {
    const exportRows = await readExecutionExport(supabase, scope);
    const cols = [{ header: "م", key: "n" }, ...visibleColumns.map((c) => ({ header: c.label, key: c.key }))];
    return {
      title: "كشف التنفيذ",
      fileName: "كشف-التنفيذ",
      columns: cols,
      rows: exportRows.map((e, i) => {
        const row: Record<string, string | number> = { n: i + 1 };
        for (const c of visibleColumns) {
          if (c.key === "dob") row[c.key] = toDisplayDate(e.dob) || "";
          else row[c.key] = c.accessor(e);
        }
        return row;
      }),
    };
  };


  return (
    <div dir="rtl" style={{ display: "grid", gap: 14 }}>
      {/* Navy hero header */}
      <div style={{
        padding: "16px 20px", borderRadius: 14, border: "1px solid #1e3a8a44",
        background: `linear-gradient(135deg, ${NAVY} 0%, #1e3a8a 60%, #1e40af 100%)`,
        boxShadow: `0 10px 30px ${NAVY}2e`, color: "#fff", overflow: "hidden", position: "relative",
      }}>
        <div aria-hidden style={{ position: "absolute", top: -40, left: -40, width: 200, height: 200, borderRadius: "50%", background: `radial-gradient(circle, ${GOLD}30, transparent 65%)` }} />
        <div style={{ position: "relative", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
          <div style={{ display: "flex", gap: 12, alignItems: "center", minWidth: 0, flex: "1 1 320px" }}>
            <div style={{ width: 42, height: 42, borderRadius: 11, background: `linear-gradient(135deg, ${GOLD}, #e0b65c)`, color: NAVY, display: "grid", placeItems: "center", fontSize: 22, boxShadow: `0 6px 16px ${GOLD}55` }}>⚙️</div>
            <div>
              <h1 style={{ margin: 0, fontSize: 18, fontWeight: 900, letterSpacing: "-0.01em" }}>التنفيذ</h1>
              <p style={{ margin: "2px 0 0", fontSize: 12, color: "#cbd5e1" }}>اعتماد الخدمات ماليًا — يؤثر على حسابات الوكلاء والشركات والداشبورد</p>
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button onClick={() => setTab("list")} style={{ height: 38, padding: "0 14px", borderRadius: 10, background: "rgba(255,255,255,.08)", color: "#fff", border: "1px solid rgba(255,255,255,.22)", fontWeight: 700, fontSize: 12.5, cursor: "pointer" }}>📋 القائمة</button>
            {perm.create && <button onClick={() => { setEditing(null); setTab("add"); }} style={{ height: 38, padding: "0 16px", borderRadius: 10, background: `linear-gradient(135deg, ${GOLD}, #e0b65c)`, color: NAVY, border: 0, fontWeight: 800, fontSize: 12.5, cursor: "pointer", boxShadow: `0 6px 16px ${GOLD}4d`, display: "inline-flex", alignItems: "center", gap: 6 }}><Plus size={14} /> إضافة تنفيذ</button>}
          </div>
        </div>
      </div>

      {/* KPI strip */}
      <div style={{ display: "grid", gap: 10, gridTemplateColumns: "repeat(auto-fit,minmax(170px,1fr))" }}>
        <KpiCard icon="📋" label="إجمالي التنفيذ" value={meta.data?.total ?? "—"} tone="navy" />
        <KpiCard icon="✅" label="منفذ" value={meta.data?.done ?? "—"} tone="emerald" />
        <KpiCard icon="⏳" label="قيد التنفيذ" value={meta.data?.pending ?? "—"} tone="sky" />
        <KpiCard icon="📅" label="تنفيذ اليوم" value={meta.data?.today ?? "—"} tone="amber" onClick={applyTodayFilter} />
      </div>


      {fineAmount > 0 && <ExistingExecutionFines validityDays={validityDays} fineAmount={fineAmount} />}

      {tab === "list" ? (
        <>
          <div className="card" style={{ padding: 12, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", justifyContent: "space-between" }}>
            <span style={{ fontSize: 12, color: "#64748b" }}>
              {result.data && !settlingFilters ? total.toLocaleString("ar") : "—"} سجل — {archiveMode ? "الأرشيف" : "الشهر الحالي والقادم"}
            </span>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <button
                type="button"
                className="action-btn"
                onClick={() => { setArchiveMode((v) => !v); setArchiveMonth(""); setRequestedPage(0); }}
              >
                {archiveMode ? "عرض الحالي" : `الأرشيف (${meta.data?.archived.toLocaleString("ar") ?? "—"})`}
              </button>
              {archiveMode && (
                <select value={archiveMonth} onChange={(e) => { setArchiveMonth(e.target.value); setRequestedPage(0); }} style={{ height: 34, borderRadius: 8 }}>
                  <option value="">كل الأرشيف</option>
                  {archiveMonthOptions.map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              )}
              {anyActive && <button type="button" className="action-btn" onClick={resetAll}>مسح جميع الفلاتر</button>}
              <ColumnVisibility columns={EXECUTION_COLUMNS} visible={visible} onChange={setVisible} />
              <ExportButton disabled={!result.data || settlingFilters || result.isError || total === 0} getData={() => buildExportData()} whatsapp={{ phone: null }} />
            </div>
          </div>


          {meta.isError && <div role="alert">تعذر تحميل معلومات الأرشيف. <button type="button" onClick={() => void meta.refetch()}>إعادة المحاولة</button></div>}
          <div className="card" style={{ padding: 0, overflow: "hidden" }}>
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 1300, fontSize: 13 }}>
                <thead>
                  <tr style={{ background: "#f8fafc" }}>
                    <th style={thStyle}>م</th>
                    {visibleColumns.map((c) => {
                      const facet = c.filter === "multi" && c.key !== "validity" ? c.key : undefined;
                      return <th key={c.key} style={thStyle}>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
                          <span>{c.label}</span>
                          {c.filter && (
                            <CF.ColumnFilter
                              label={c.label}
                              state={safeFilters[c.key]}
                              onChange={(s) => setF(c.key, s)}
                              options={c.key === "validity" ? ["جارية", "منتهية"] : undefined}
                              renderBody={facet ? (state, onChange) =>
                                <ExecutionFacetBody today={todayISO} facet={facet} state={state} onChange={onChange} />
                              : undefined}
                            />
                          )}
                        </span>
                      </th>;
                    })}
                    <th style={thStyle}>إجراءات</th>
                  </tr>
                </thead>
                <tbody>
                  {!settlingFilters && result.isError ? (
                    <tr><td colSpan={visibleColumns.length + 2} role="alert">{result.error.message} <button type="button" onClick={() => void result.refetch()}>إعادة المحاولة</button></td></tr>
                  ) : settlingFilters || result.isPending ? (
                    <tr><td colSpan={visibleColumns.length + 2} role="status">جارٍ تحميل التنفيذات…</td></tr>
                  ) : pageRows.length === 0 ? (
                    <tr><td colSpan={visibleColumns.length + 2} style={{ padding: 40, textAlign: "center", color: "#64748b" }}>لا توجد عمليات تنفيذ</td></tr>
                  ) : pageRows.map((e, i) => {
                    const ageBg = paxAgeBg(e.dob, e.created_at);
                    const defaultBg = i % 2 ? "#fafbfd" : "#fff";
                    return (
                    <tr key={e.id} style={isAbsentStatus(e.status) ? { ...ABSENT_ROW_STYLE, borderBottom: "1px solid #f1f5f9" } : { background: ageBg || defaultBg, borderBottom: "1px solid #f1f5f9" }}>

                      <td style={tdStyle}>{page * pageSize + i + 1}</td>
                      {visibleColumns.map((c) => {
                        if (c.key === "name") return <td key={c.key} style={{ ...tdStyle, fontWeight: 700 }}>{e.passenger_name}</td>;
                        if (c.key === "status") return <td key={c.key} style={tdStyle}><span style={approvalBadge(e.status)}>{e.status}</span></td>;
                        if (c.key === "op_status") return <td key={c.key} style={tdStyle}><span style={statusBadge(e.operation_status)}>{e.operation_status}</span></td>;
                        if (c.key === "dob") return <td key={c.key} style={tdStyle}>{toDisplayDate(e.dob) || "—"}</td>;
                        if (c.key === "validity") {
                          const r = computeValidity(e);
                          if (!r) return <td key={c.key} style={tdStyle}>-</td>;
                          const color = r.expired ? "#b91c1c" : "#15803d";
                          const bg = r.expired ? "#fef2f2" : "#dcfce7";
                          const bd = r.expired ? "#fecaca" : "#bbf7d0";
                          return <td key={c.key} style={tdStyle}><span style={{ padding: "3px 9px", borderRadius: 999, background: bg, color, border: `1px solid ${bd}`, fontWeight: 700, fontSize: 11 }}>{r.expiry} • {r.expired ? "منتهية" : "جارية"}</span></td>;
                        }
                        const v = c.accessor(e);
                        return <td key={c.key} style={tdStyle}>{v || "—"}</td>;
                      })}
                      <td style={{ ...tdStyle, textAlign: "end", whiteSpace: "nowrap" }}>
                        {perm.edit && <button title="تعديل" onClick={() => { setEditing(e); setTab("add"); }} style={iconBtn}><Pencil size={14} /></button>}
                        {perm.delete && <button title="حذف" onClick={() => onDelete(e)} style={{ ...iconBtn, color: "#b91c1c" }}><Trash2 size={14} /></button>}
                      </td>
                    </tr>
                    );
                  })}

                </tbody>
              </table>
            </div>
            {result.data && !settlingFilters && !result.isError && (
              <PaginationControls page={page} pageSize={pageSize} total={total} setPage={setRequestedPage}
                setPageSize={(size) => { setPageSize(size); setRequestedPage(0); }} />
            )}
          </div>
        </>
      ) : (
        <ExecutionForm
          editing={editing}
          agents={agents}
          companies={companies}
          activeCompanies={activeCompanies}
          merchants={merchants}
          approvalStatuses={APPROVAL_STATUSES}
          operationStatuses={OPERATION_STATUSES}

          departures={DEPARTURES}
          destinations={DESTINATIONS}
          airlines={AIRLINES}
          serviceKinds={SERVICE_KIND_OPTS.length ? SERVICE_KIND_OPTS : [...SERVICE_KINDS]}
          passengerTypes={PASSENGER_TYPES}
          onDone={() => { refreshReadModel(); setTab("list"); setEditing(null); }}
        />
      )}
    </div>
  );
}

function ExecutionFacetBody({ today, facet, state, onChange }: {
  today: string;
  facet: ExecutionListFacet;
  state: CF.ColumnFilterState;
  onChange: (state: CF.ColumnFilterState) => void;
}) {
  const options = useExecutionFacet(today, facet);
  return (
    <>
      {options.isPending && <div role="status">جارٍ تحميل اختيارات الفلتر…</div>}
      {options.isError && <div role="alert">تعذر تحميل اختيارات الفلتر. <button type="button" onClick={() => void options.refetch()}>إعادة المحاولة</button></div>}
      {(options.data || (state.type === "multiSelect" && state.selected.length > 0)) &&
        <CF.ColumnFilterBody state={state} onChange={onChange} options={options.data} />}
    </>
  );
}

// Compatibility for installations that explicitly still enable this old rule.
// It is not part of the list read model and never mounts when fines are disabled.
function ExistingExecutionFines({ validityDays, fineAmount }: { validityDays: number; fineAmount: number }) {
  const { rows } = useCompleteFinancialTable<Execution>("executions");
  useEffect(() => {
    if (!rows.length) return;
    void ensureApprovalFines("execution", rows.map((e) => ({
      id: e.id, agent_id: e.agent_id, approval_company_id: e.approval_company_id,
      issue_date: (e as any).issue_date ?? null,
      approval_validity_enabled: Boolean((e as any).approval_validity_enabled),
      services: e.services,
    })), validityDays, fineAmount);
  }, [rows, validityDays, fineAmount]);
  return null;
}

function KpiCard({ icon, label, value, tone, onClick }: { icon: string; label: string; value: number | string; tone: "navy" | "emerald" | "sky" | "rose" | "amber"; onClick?: () => void }) {
  const tones: Record<string, { bg: string; fg: string; bd: string }> = {
    navy:    { bg: "#eef2ff", fg: NAVY,      bd: "#dbe3ee" },
    emerald: { bg: "#ecfdf5", fg: "#047857", bd: "#a7f3d0" },
    sky:     { bg: "#f0f9ff", fg: "#0369a1", bd: "#bae6fd" },
    rose:    { bg: "#fef2f2", fg: "#b91c1c", bd: "#fecaca" },
    amber:   { bg: "#fffbeb", fg: "#b45309", bd: "#fde68a" },
  };
  const t = tones[tone];
  const clickable = typeof onClick === "function";
  return (
    <div
      onClick={onClick}
      role={clickable ? "button" : undefined}
      tabIndex={clickable ? 0 : undefined}
      onKeyDown={clickable ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onClick?.(); } } : undefined}
      style={{ minHeight: 84, padding: 14, borderRadius: 12, background: "#fff", border: "1px solid #eef2f7", display: "flex", alignItems: "center", gap: 12, boxShadow: "0 1px 2px rgba(15,23,42,.04)", cursor: clickable ? "pointer" : "default" }}
    >
      <div style={{ width: 42, height: 42, borderRadius: 10, background: t.bg, color: t.fg, border: `1px solid ${t.bd}`, display: "grid", placeItems: "center", fontSize: 20 }}>{icon}</div>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontSize: 11, color: "#64748b", fontWeight: 700, marginBottom: 3 }}>{label}</div>
        <div style={{ fontSize: 18, color: "#0f172a", fontWeight: 800 }}>{typeof value === "number" ? value.toLocaleString("ar") : value}</div>
      </div>
    </div>
  );
}

function ExecutionForm({
  editing, agents, companies, activeCompanies, merchants, approvalStatuses, operationStatuses, departures, destinations, airlines, serviceKinds, passengerTypes, onDone,
}: {
  editing: Execution | null;
  agents: Agent[];
  companies: IssuingCompany[];
  activeCompanies: IssuingCompany[];
  merchants: Merchant[];
  approvalStatuses: readonly string[];
  operationStatuses: readonly string[];
  departures: readonly string[];
  destinations: readonly string[];
  airlines: readonly string[];
  serviceKinds: readonly string[];
  passengerTypes: readonly string[];
  onDone: () => void;
}) {
  const { permissions, roles, isSuperAdmin, profileLoaded } = useAuth();
  const canViewNetProfit = profileLoaded && canViewProfitPermission(permissions, { roles, isSuperAdmin }, NET_PROFIT_PERMISSION_KEY);
  const classification = usePassengerClassification();
  const draftKey = `draft:execution:${editing?.id || "new"}`;
  const [form, setForm, clearForm] = usePersistentState(`${draftKey}:form`, {
    passenger_name: editing?.passenger_name || "",
    national_id: editing?.national_id || "",
    dob: toDisplayDate(editing?.dob) || "",
    dob_source: (editing?.id && editing?.dob ? "manual" : "auto") as "manual" | "auto",
    passport: editing?.passport || "",
    passport_expiry_date: editing?.passport_expiry_date || "",
    birth_place: editing?.birth_place || "",
    agent_id: editing?.agent_id || "",
    status: editing?.status || "",
    operation_status: editing?.operation_status || "",
    departure_from: editing?.departure_from || "",
    destination: editing?.destination || "",
    airline: editing?.airline || "",
    travel_date: editing?.travel_date || "",
    notes: editing?.notes || "",
    approval_company_id: (editing as any)?.approval_company_id || "",
    passenger_type: (editing as any)?.passenger_type || "",
    passenger_type_auto: Boolean((editing as any)?.passenger_type_auto),
    passenger_type_dirty: false,
    sex: (editing as any)?.sex || null as string | null,
    issue_date: (editing as any)?.issue_date || "",
    approval_validity_enabled: Boolean((editing as any)?.approval_validity_enabled),
    submission_id: editing?.submission_id || null as string | null,
  });
  const [passengerWarning, setPassengerWarning] = useState("");
  const [passportSaveError, setPassportSaveError] = useState<string | null>(null);
  const dobSource = form.dob_source ?? (form.dob ? "manual" : "auto");
  const nationalDob = deriveDobIsoFromEgyptianNationalId(form.national_id);
  const dobMismatch = dobSource === "manual" && !!form.dob && !!nationalDob && parseDisplayDate(form.dob) !== nationalDob;
  function updatePassengerIdentity(patch: Partial<typeof form>) {
    const next = { ...form, dob_source: dobSource, ...patch,
      ...("dob" in patch ? { dob_source: "manual" as const } : {}) };
    const existingDob = deriveDobIsoFromEgyptianNationalId(next.national_id);
    if (existingDob && next.dob_source !== "manual") next.dob = toDisplayDate(existingDob) || "";
    if (!classification.data) {
      setForm({ ...next, passenger_type: "", passenger_type_auto: true, passenger_type_dirty: true });
      setPassengerWarning("تعذر تحديد النوع قبل تحميل إعدادات الربط؛ اختر النوع من القائمة.");
      return;
    }
    const result = resolvePassengerType({ national_id: next.national_id, dob: parseDisplayDate(next.dob), dob_source: next.dob_source, sex: next.sex, travel_date: next.travel_date }, classification.data);
    setForm({ ...next, ...(result.identity ? { dob: toDisplayDate(result.identity.dob) || "" } : {}), passenger_type: result.value || "", passenger_type_auto: true, passenger_type_dirty: true });
    setPassengerWarning(result.warning);
  }
  useEffect(() => {
    if (!classification.data || !form.passenger_type_auto || form.passenger_type) return;
    const result = resolvePassengerType({ ...form, dob_source: dobSource, dob: parseDisplayDate(form.dob) }, classification.data);
    if (!result.value) return;
    setForm(current => current.passenger_type || !current.passenger_type_auto ||
      current.national_id !== form.national_id || current.dob !== form.dob ||
      current.dob_source !== form.dob_source || current.travel_date !== form.travel_date ? current : {
        ...current, dob_source: dobSource, dob: toDisplayDate(result.identity?.dob) || current.dob,
        passenger_type: result.value!, passenger_type_dirty: true,
      });
    setPassengerWarning(result.warning);
  }, [classification.data, form.passenger_type_auto, form.passenger_type, form.national_id, form.dob, dobSource, form.sex, form.travel_date]);
  const initialServices = useMemo(() => {
    const raw = editing?.services;
    const src: any[] = Array.isArray(raw) ? raw : [];
    // ترقية بيانات قديمة (بدون kind) إلى نموذج الشراء/البيع — مع حماية ضد القيم الفاسدة.
    const out: ExecutionServiceDraft[] = [];
    for (const s of src) {
      if (!s || typeof s !== "object") continue;
      const service_type = (s.service_type as string) || (serviceKinds[0] || "تذكرة طيران");
      const note = s.note ?? null;
      if (s.kind === "company" || s.kind === "agent") {
        out.push({ ...s, service_type, note });
        continue;
      }
      // legacy
      if (s.company_id && ((Number(s.company_value) || 0) > 0 || (Number(s.company_price) || 0) > 0)) {
        out.push({ kind: "company", service_type, company_id: s.company_id, count: Number(s.count) || 1, company_price: Number(s.company_price) || 0, company_value: Number(s.company_value) || 0, note });
      }
      if ((Number(s.agent_price) || 0) > 0) {
        out.push({ kind: "agent", service_type, count: Number(s.count) || 1, agent_price: Number(s.agent_price) || 0, note });
      }
    }
    if (out.length === 0) {
      out.push({ kind: "company", service_type: serviceKinds[0] || "تذكرة طيران", company_id: null, count: 1, company_price: 0, company_value: 0 });
      out.push({ kind: "agent", service_type: serviceKinds[0] || "تذكرة طيران", count: 1, agent_price: 0 });
    }

    return out;
  }, [editing, serviceKinds]);
  const [services, setServices, clearServices] = usePersistentState<ExecutionServiceDraft[]>(`${draftKey}:services`, initialServices);
  const pricing = useExecutionServicePricing(form, services, agents, setServices);
  const priceHint = (index: number) => {
    const status = pricing.statuses[index];
    if (!status || status.state === "saved" || status.state === "matched") return null;
    return <div role="status" style={{ marginTop: 4, fontSize: 11, color: status.state === "loading" ? "#475569" : "#b45309" }}>
      {status.state === "loading" ? "جاري جلب السعر..." : status.message}
    </div>;
  };
  const [saving, setSaving] = useState(false);
  const [dupWarning, setDupWarning] = useState<{ matches: any[] } | null>(null);

  const companyServices = services.map((s, idx) => ({ s, idx })).filter((x) => x.s.kind === "company");
  const agentServices = services.map((s, idx) => ({ s, idx })).filter((x) => x.s.kind === "agent");
  const companyTotal = companyServices.reduce((sum, { s }) => {
    const cnt = Number(s.count) || 1;
    const cv = Number(s.company_value) || 0;
    const cp = Number(s.company_price) || 0;
    return sum + (cv > 0 ? cv : cp * cnt);
  }, 0);
  const agentTotal = agentServices.reduce((sum, { s }) => sum + ((Number(s.agent_price) || 0) * (Number(s.count) || 1)), 0);
  const companyCurrencies = Array.from(new Set(companyServices.map(({ s }) => ((s as any).currency || "EGP")).filter(Boolean)));
  const agentCurrencies = Array.from(new Set(agentServices.map(({ s }) => ((s as any).currency || "EGP")).filter(Boolean)));
  const companyCurrency = companyCurrencies.length === 1 ? companyCurrencies[0] : null;
  const agentCurrency = agentCurrencies.length === 1 ? agentCurrencies[0] : null;
  // Per-currency totals & profit: never sum across currencies.
  const companyTotalByCurrency: Record<string, number> = {};
  const agentTotalByCurrency: Record<string, number> = {};
  const profitByCurrency: Record<string, number> = {};
  for (const { s } of companyServices) {
    const cur = ((s as any).currency || "EGP") as string;
    const cnt = Number(s.count) || 1;
    const cv = Number(s.company_value) || 0;
    const cp = Number(s.company_price) || 0;
    const amt = cv > 0 ? cv : cp * cnt;
    companyTotalByCurrency[cur] = (companyTotalByCurrency[cur] || 0) + amt;
    profitByCurrency[cur] = (profitByCurrency[cur] || 0) - amt;
  }
  for (const { s } of agentServices) {
    const cur = ((s as any).currency || "EGP") as string;
    const amt = (Number(s.agent_price) || 0) * (Number(s.count) || 1);
    agentTotalByCurrency[cur] = (agentTotalByCurrency[cur] || 0) + amt;
    profitByCurrency[cur] = (profitByCurrency[cur] || 0) + amt;
  }
  const profitCurrencies = Object.keys(profitByCurrency);
  const singleProfitCurrency = profitCurrencies.length === 1 ? profitCurrencies[0] : null;
  const profit = singleProfitCurrency ? profitByCurrency[singleProfitCurrency] : 0;
  const profitCurrency = singleProfitCurrency;
  // Fixed display order for currencies across all cards.
  const CURRENCY_ORDER = ["EGP", "USD", "LYD"];
  const sortCurrencies = (curs: string[]) => {
    const rank = (c: string) => {
      const i = CURRENCY_ORDER.indexOf(c);
      return i === -1 ? CURRENCY_ORDER.length : i;
    };
    return [...curs].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  };

  // ─── Net-profit preview (EGP) — SAME central source used by Dashboard.
  // Read-only preview: never writes fx_locks. Resolves historical rates
  // via `resolveRateFromRows(rows, cur, travel_date)` and feeds them as
  // synthetic locks to `computeExecutionProfitEGP`. If any required
  // currency has no rate on/before travel_date, preview is "pending".
  const [buyRows, setBuyRows] = useState<CurrencyBuyRow[]>([]);
  useEffect(() => {
    let alive = true;
    loadCurrencyBuyRows(supabase)
      .then((rows) => { if (alive) setBuyRows(rows); })
      .catch(() => { if (alive) setBuyRows([]); });
    return () => { alive = false; };
  }, []);
  const profitPreview = useMemo(() => {
    const synthetic = {
      id: editing?.id || "preview",
      travel_date: form.travel_date || null,
      operation_status: "منفذ",
      services,
      fx_locks: ((editing as any)?.fx_locks as FxLocks | null) || null,
      fx_locked_at: (editing as any)?.fx_locked_at || null,
    };
    // If already locked historically, use those locks verbatim.
    const existing: FxLocks = { ...(synthetic.fx_locks || {}) };
    const { salesByCur, costByCur } = aggregateExecutionByCurrency(synthetic);
    const foreign = Array.from(
      new Set([...Object.keys(salesByCur), ...Object.keys(costByCur)].filter((c) => c !== "EGP")),
    );
    const missingForPreview: string[] = [];
    const previewLocks: FxLocks = { ...existing };
    if (form.travel_date) {
      for (const cur of foreign) {
        if (Number(previewLocks[cur]) > 0) continue;
        const rate = resolveRateFromRows(buyRows, cur, form.travel_date);
        if (rate !== null) previewLocks[cur] = rate;
        else missingForPreview.push(cur);
      }
    } else {
      for (const cur of foreign) if (!(Number(previewLocks[cur]) > 0)) missingForPreview.push(cur);
    }
    if (foreign.length > 0 && missingForPreview.length > 0) {
      return {
        status: "pending" as const,
        profitEGP: null as number | null,
        missing: missingForPreview,
        reason: !form.travel_date
          ? "أدخل تاريخ المغادرة أولاً لحساب الربح بالجنيه."
          : `لا يمكن حساب الربح حتى يتم تسجيل سعر شراء للعملات: ${missingForPreview.join(", ")}`,
      };
    }
    const res = computeExecutionProfitEGP({ ...synthetic, fx_locks: previewLocks });
    return {
      status: res.status,
      profitEGP: res.profitEGP,
      missing: res.missingCurrencies,
      reason: res.reason,
    };
  }, [services, form.travel_date, buyRows, editing?.id, (editing as any)?.fx_locks]);


  const addCompanyService = () => setServices((s) => [...s, { kind: "company", service_type: serviceKinds[0] || "تذكرة طيران", company_id: null, count: 1, company_price: 0, company_value: 0 }]);
  const addAgentService = () => setServices((s) => [...s, { kind: "agent", service_type: serviceKinds[0] || "تذكرة طيران", count: 1, agent_price: 0 }]);


  const saveLock = useRef(false);
  const save = async (skipDupCheck = false) => {
    const expiryError = passportExpirySaveError(form.passport_expiry_date, cairoToday());
    if (expiryError) { setPassportSaveError(expiryError); return; }
    if (pricing.pending) { toast.error("انتظر اكتمال تحديث أسعار الخدمات"); return; }
    if (saveLock.current) return;
    saveLock.current = true;
    try {
    if (!form.passenger_name.trim()) { toast.error("الاسم مطلوب"); return; }
    if (services.length === 0) { toast.error("أضف خدمة واحدة على الأقل"); return; }
    if (form.dob && !isValidDisplayDate(form.dob)) {
      toast.error("تاريخ الميلاد غير صحيح. الصيغة المطلوبة: DD/MM/YYYY");
      return;
    }
    // Duplicate check by passport OR national_id (case/space-insensitive, ignore cancelled)
    const passportNorm = (form.passport || "").trim().toLowerCase();
    const nationalNorm = (form.national_id || "").trim().toLowerCase();
    if (!skipDupCheck && (passportNorm || nationalNorm)) {
      try {
        const filters: string[] = [];
        if (passportNorm) filters.push(`passport.ilike.${passportNorm}`);
        if (nationalNorm) filters.push(`national_id.ilike.${nationalNorm}`);
        const { data: dups } = await supabase
          .from("executions")
          .select("id,passenger_name,passport,national_id,operation_status,status,travel_date,created_at,services")
          .or(filters.join(","));
        const matches = (dups || []).filter((d: any) => {
          if (d.id === editing?.id) return false;
          const op = (d.operation_status || "").toString();
          if (op.includes("ملغي") || op.includes("ملغاة")) return false;
          const pMatch = passportNorm && (d.passport || "").trim().toLowerCase() === passportNorm;
          const nMatch = nationalNorm && (d.national_id || "").trim().toLowerCase() === nationalNorm;
          return pMatch || nMatch;
        });
        if (matches.length > 0) {
          setDupWarning({ matches });
          return;
        }
      } catch { /* if check fails, don't block save */ }
    }
    if (saving) return;
    setSaving(true);
    if (!editing?.id || form.passenger_type_auto || form.passenger_type_dirty) {
      try {
        const context = await classification.getCurrent(true);
        const message = passengerDraftError({ ...form, dob_source: dobSource, dob: parseDisplayDate(form.dob) }, context);
        if (message) { setSaving(false); toast.error(message); return; }
      } catch (error: any) { setSaving(false); toast.error(error?.message || "تعذر التحقق من نوع المسافر"); return; }
    }
    const payload = {
      passenger_name: form.passenger_name.trim(),
      national_id: form.national_id || null,
      dob: parseDisplayDate(form.dob),
      passport: form.passport || null,
      passport_expiry_date: normalizePassportExpiryDate(form.passport_expiry_date),
      birth_place: form.birth_place || null,
      agent_id: form.agent_id || null,
      status: form.status,
      operation_status: form.operation_status,
      departure_from: form.departure_from || null,
      destination: form.destination || null,
      airline: form.airline || null,
      travel_date: form.travel_date || null,
      notes: form.notes || null,
      approval_company_id: form.approval_company_id || null,
      passenger_type: form.passenger_type || null,
      issue_date: form.issue_date || null,
      approval_validity_enabled: !!form.approval_validity_enabled,
      services: executionServicesForSave(services),
      submission_id: form.submission_id,
    };
    try {
      const { executionId } = await postExecutionFinancials({
        executionId: editing?.id || undefined,
        executionPatch: payload,
        expectedExecution: editing?.id ? editing : undefined,
      });
      // Try to lock FX rates for this execution (once, on first success).
      // If no buy rate exists yet for a currency, the execution stays "pending"
      // and is excluded from all profit aggregates until the lock succeeds.
      try {
        if (form.operation_status === "منفذ") {
          const { data: exRow } = await supabase
            .from("executions")
            .select("id, travel_date, created_at, operation_status, services, fx_locks, fx_locked_at")
            .eq("id", executionId)
            .maybeSingle();
          if (exRow) {
            const { ensureExecutionFxLocks } = await import("@/lib/executionProfit");
            await ensureExecutionFxLocks(supabase as any, exRow as any);
          }
        }
      } catch (fxErr) {
        console.warn("[fx-lock] failed for execution", executionId, fxErr);
      }
      toast.success(form.operation_status === "منفذ" ? "تم التنفيذ واعتماد الحركات المالية" : "تم الحفظ");
      clearForm();
      clearServices();
      onDone();
    } catch (e: any) {
      if (isPassportExpirySaveError(e?.message)) setPassportSaveError(e.message);
      else toast.error(e?.message || "حدث خطأ أثناء الحفظ");
    } finally {
      setSaving(false);
    }


    } finally { saveLock.current = false; }
  };

  return (
    <div className="card" style={{ padding: 20 }}>
      <PassportExpirySaveDialog message={passportSaveError} onClose={() => setPassportSaveError(null)} />
      <h3 style={{ marginTop: 0 }}>{editing?.id ? "تعديل التنفيذ" : "تنفيذ جديد"}</h3>

      <div className="form-grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(220px,1fr))", gap: 12 }}>
        <Field label="الاسم"><input value={form.passenger_name} onChange={(e) => setForm({ ...form, passenger_name: e.target.value })} style={inputStyle} /></Field>
        <Field label="الرقم القومي"><input value={form.national_id} onChange={e => updatePassengerIdentity({ national_id: e.target.value })} style={inputStyle} /></Field>
        <Field label="تاريخ الميلاد">
          <DateInput value={parseDisplayDate(form.dob) || ""} onChange={iso => updatePassengerIdentity({ dob: toDisplayDate(iso) || "" })} />
          {dobMismatch && <small role="status" style={{ color: "#b45309" }}>تاريخ الميلاد المدخل مختلف عن الرقم القومي ({toDisplayDate(nationalDob!)}). سيُعتمد التاريخ المدخل في الحفظ وحساب العمر.</small>}
        </Field>
        <Field label="رقم الجواز">
          <input value={form.passport} onChange={(e) => setForm({ ...form, passport: e.target.value })} style={inputStyle} />
          <PassportExpiryNotice expiryDate={form.passport_expiry_date} />
        </Field>
        <Field label="تاريخ انتهاء الجواز">
          <DateInput value={form.passport_expiry_date || ""} ariaLabel="تاريخ انتهاء الجواز"
            onChange={iso => setForm({ ...form, passport_expiry_date: iso })} />
        </Field>
        <Field label="محل الميلاد"><input value={form.birth_place} onChange={(e) => setForm({ ...form, birth_place: e.target.value })} style={inputStyle} /></Field>
        <Field label="الوكيل">
          <SearchableSelect
            value={form.agent_id}
            onChange={(v) => setForm({ ...form, agent_id: v })}
            options={activeOptions(agents, form.agent_id, (a) => a.name)}
          />
        </Field>
        <Field label="حالة الموافقة">
          <div style={isAbsentStatus(form.status) ? { padding: 6, borderRadius: 8, border: "1px solid #ef4444", ...ABSENT_FIELD_STYLE } : undefined}>
            <SearchableSelect
              value={form.status}
              onChange={(v) => setForm({ ...form, status: v })}
              options={withSelected(approvalStatuses, form.status)}
              placeholder="اختر الحالة..."
            />
          </div>
        </Field>
        <Field label="حالة العملية">
          <SearchableSelect
            value={form.operation_status}
            onChange={(v) => setForm({ ...form, operation_status: v })}
            options={withSelected(operationStatuses, form.operation_status)}
            placeholder="اختر حالة العملية..."
          />
        </Field>

        <Field label="جهة المغادرة">
          <SearchableSelect
            value={form.departure_from}
            onChange={(v) => setForm({ ...form, departure_from: v })}
            options={withSelected(departures, form.departure_from)}
          />
        </Field>
        <Field label="الوجهة">
          <SearchableSelect
            value={form.destination}
            onChange={(v) => setForm({ ...form, destination: v })}
            options={withSelected(destinations, form.destination)}
          />
        </Field>
        <Field label="الطيران">
          <SearchableSelect
            value={form.airline}
            onChange={(v) => setForm({ ...form, airline: v })}
            options={withSelected(airlines, form.airline)}
          />
        </Field>
        <Field label="تاريخ المغادرة"><DateInput value={form.travel_date} onChange={iso => updatePassengerIdentity({ travel_date: iso })} /></Field>
        <Field label="جهة الموافقة (الشركة الصادرة)">
          <SearchableSelect
            value={form.approval_company_id}
            onChange={(v) => setForm({ ...form, approval_company_id: v })}
            options={(() => {
              const opts = activeCompanies.map((c) => ({ value: c.id, label: c.company_name }));
              if (form.approval_company_id && !activeCompanies.find((c) => c.id === form.approval_company_id)) {
                const inactive = companies.find((c) => c.id === form.approval_company_id);
                if (inactive) opts.push({ value: inactive.id, label: `${inactive.company_name} (غير نشطة)` });
              }
              return opts;
            })()}
          />
        </Field>
        <Field label="نوع المسافر">
          <SearchableSelect
            value={form.passenger_type}
            onChange={(v) => { setForm({ ...form, passenger_type: v, passenger_type_auto: false, passenger_type_dirty: true }); setPassengerWarning(""); }}
            options={withSelected(passengerTypes, form.passenger_type)}
          />
          {(passengerWarning || (!form.passenger_type && form.passenger_type_auto)) && <small role="status" style={{ color: "#b45309" }}>{passengerWarning || "اختر نوع المسافر من القائمة؛ التصنيف غير مرتبط بخيار نشط."}</small>}
        </Field>
        <Field label="تاريخ الصدور"><DateInput value={form.issue_date} onChange={(iso) => setForm({ ...form, issue_date: iso })} /></Field>
        <Field label="ملاحظات" full><textarea value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} rows={2} style={{ ...inputStyle, height: "auto", padding: 10 }} /></Field>
        <Field label="تفعيل صلاحية الموافقة" full>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 10, cursor: "pointer", padding: "8px 12px", borderRadius: 10, border: "1px solid #e2e8f0", background: "#fff" }}>
            <span style={{ position: "relative", display: "inline-block", width: 40, height: 22 }}>
              <input type="checkbox" checked={!!form.approval_validity_enabled} onChange={(e) => setForm({ ...form, approval_validity_enabled: e.target.checked })} style={{ opacity: 0, width: 0, height: 0 }} />
              <span style={{ position: "absolute", inset: 0, borderRadius: 999, background: form.approval_validity_enabled ? "#15803d" : "#cbd5e1", transition: "background .15s" }} />
              <span style={{ position: "absolute", top: 2, [form.approval_validity_enabled ? "right" : "left"]: 2, width: 18, height: 18, borderRadius: "50%", background: "#fff", boxShadow: "0 1px 2px rgba(0,0,0,.2)", transition: "all .15s" } as any} />
            </span>
            <span style={{ fontSize: 12.5, color: "#334155", fontWeight: 700 }}>{form.approval_validity_enabled ? "مفعلة — تُحسب من تاريخ الصدور" : "غير مفعلة"}</span>
          </label>
        </Field>
      </div>

      {/* خدمات الشركات الصادرة (شراء) */}
      <div style={{ marginTop: 20 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
          <h4 style={{ margin: 0, fontSize: 14, fontWeight: 800, color: "#0f1b3d" }}>أ) خدمات الشركات الصادرة (شراء)</h4>
          <button type="button" className="btn" onClick={addCompanyService}><Plus size={12} /> إضافة خدمة شركة صادرة</button>
        </div>
        <div style={{ display: "grid", gap: 10 }}>
          {companyServices.length === 0 && (
            <div style={{ padding: 12, fontSize: 12, color: "#64748b", border: "1px dashed #cbd5e1", borderRadius: 10, textAlign: "center", background: "#fff" }}>لا توجد خدمات شراء من شركات صادرة</div>
          )}
          {companyServices.map(({ s, idx: i }) => {
            const cnt = Number(s.count) || 1;
            const cp = Number(s.company_price) || 0;
            const total = (Number(s.company_value) || 0) > 0 ? Number(s.company_value) : cp * cnt;
            return (
              <div key={i} style={isAbsentStatus(form.status) ? { border: "1px solid #ef4444", borderRadius: 10, padding: 12, ...ABSENT_FIELD_STYLE } : { border: "1px solid #c7d2fe", borderRadius: 10, padding: 12, background: "#eef2ff" }}>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))", gap: 10 }}>
                  <Field label="الشركة الصادرة">
                    <SearchableSelect
                      value={s.company_id || ""}
                      onChange={(v) => pricing.changeService(i, { company_id: v || null })}
                      options={activeOptions(companies, s.company_id, (c) => c.company_name)}
                    />
                  </Field>
                  <Field label="نوع الخدمة">
                    <SearchableSelect
                      value={s.service_type}
                      onChange={(v) => pricing.changeService(i, { service_type: v })}
                      options={withSelected(serviceKinds, s.service_type)}
                      allowClear={false}
                    />
                  </Field>
                  <Field label="العدد"><NumberInput value={Number(s.count) || 0} onChange={(n) => setServices((arr) => arr.map((x, k) => k === i ? { ...x, count: n || 1 } : x))} min={1} /></Field>
                  <Field label={`سعر الشركة (للوحدة) — ${currencyShortLabel((s as any).currency || "EGP")}`}>
                    <div style={{ display: "flex", gap: 4 }}>
                      <NumberInput disabled={saving} value={Number(s.company_price) || 0} onChange={(n) => pricing.setManualPrice(i, n)} min={0} />
                      <button type="button" className="btn" title="جلب سعر الشركة من ملف التسعير" aria-label="جلب سعر الشركة" disabled={saving} onClick={() => pricing.fetchPrice(i)} style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", alignSelf: "center", width: 32, height: 32, padding: 0, flexShrink: 0, borderRadius: 6, background: "#0284c7", borderColor: "#0284c7", color: "#fff" }}><RefreshCw size={16} aria-hidden="true" /></button>
                    </div>
                    {priceHint(i)}
                  </Field>
                  <Field label="الإجمالي"><input value={`${total.toLocaleString("ar")} ${currencyShortLabel((s as any).currency || "EGP")}`} readOnly style={{ ...inputStyle, background: "#f1f5f9", fontWeight: 700 }} /></Field>
                  <Field label="ملاحظات"><input value={s.note || ""} onChange={(e) => setServices((arr) => arr.map((x, k) => k === i ? { ...x, note: e.target.value || null } : x))} style={inputStyle} /></Field>
                </div>
                <div style={{ marginTop: 8, textAlign: "end" }}>
                  <button type="button" onClick={() => setServices((arr) => arr.filter((_, k) => k !== i))} style={{ ...iconBtn, color: "#b91c1c" }}><Trash2 size={12} /> إزالة</button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* خدمات الوكيل (بيع) */}
      <div style={{ marginTop: 20 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
          <h4 style={{ margin: 0, fontSize: 14, fontWeight: 800, color: "#0f1b3d" }}>ب) خدمات الوكيل (بيع)</h4>
          <button type="button" className="btn" onClick={addAgentService}><Plus size={12} /> إضافة خدمة وكيل</button>
        </div>
        <div style={{ display: "grid", gap: 10 }}>
          {agentServices.length === 0 && (
            <div style={{ padding: 12, fontSize: 12, color: "#64748b", border: "1px dashed #cbd5e1", borderRadius: 10, textAlign: "center", background: "#fff" }}>لا توجد خدمات بيع للوكيل</div>
          )}
          {agentServices.map(({ s, idx: i }) => {
            const cnt = Number(s.count) || 1;
            const ap = Number(s.agent_price) || 0;
            const total = ap * cnt;
            return (
              <div key={i} style={isAbsentStatus(form.status) ? { border: "1px solid #ef4444", borderRadius: 10, padding: 12, ...ABSENT_FIELD_STYLE } : { border: "1px solid #a7f3d0", borderRadius: 10, padding: 12, background: "#ecfdf5" }}>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))", gap: 10 }}>
                  <Field label="نوع الخدمة المباعة">
                    <SearchableSelect
                      value={s.service_type}
                      onChange={(v) => pricing.changeService(i, { service_type: v })}
                      options={withSelected(serviceKinds, s.service_type)}
                      allowClear={false}
                    />
                  </Field>
                  <Field label="العدد"><NumberInput value={Number(s.count) || 0} onChange={(n) => setServices((arr) => arr.map((x, k) => k === i ? { ...x, count: n || 1 } : x))} min={1} /></Field>
                  <Field label={`سعر البيع للوكيل (للوحدة) — ${currencyShortLabel((s as any).currency || "EGP")}`}>
                    <div style={{ display: "flex", gap: 4 }}>
                      <NumberInput disabled={saving} value={Number(s.agent_price) || 0} onChange={(n) => pricing.setManualPrice(i, n)} min={0} />
                      <button type="button" className="btn" title="جلب سعر البيع من ملف التسعير" aria-label="جلب سعر البيع" disabled={saving} onClick={() => pricing.fetchPrice(i)} style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", alignSelf: "center", width: 32, height: 32, padding: 0, flexShrink: 0, borderRadius: 6, background: "#0284c7", borderColor: "#0284c7", color: "#fff" }}><RefreshCw size={16} aria-hidden="true" /></button>
                    </div>
                    {priceHint(i)}
                  </Field>
                  <Field label="الإجمالي"><input value={`${total.toLocaleString("ar")} ${currencyShortLabel((s as any).currency || "EGP")}`} readOnly style={{ ...inputStyle, background: "#f1f5f9", fontWeight: 700 }} /></Field>
                  <Field label="ملاحظات"><input value={s.note || ""} onChange={(e) => setServices((arr) => arr.map((x, k) => k === i ? { ...x, note: e.target.value || null } : x))} style={inputStyle} /></Field>
                </div>
                <div style={{ marginTop: 8, textAlign: "end" }}>
                  <button type="button" onClick={() => setServices((arr) => arr.filter((_, k) => k !== i))} style={{ ...iconBtn, color: "#b91c1c" }}><Trash2 size={12} /> إزالة</button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {canViewNetProfit && (
      <div style={{ marginTop: 16, display: "grid", gap: 10, gridTemplateColumns: "repeat(auto-fit,minmax(180px,1fr))" }}>
        <div style={{ padding: 12, borderRadius: 10, background: "#eef2ff", border: "1px solid #c7d2fe" }}>
          <div style={{ fontSize: 11, color: "#475569", fontWeight: 700 }}>
            {companyCurrency ? "إجمالي تكاليف الشركات الصادرة" : "إجمالي تكاليف الشركة حسب العملة"}
          </div>
          {companyCurrency ? (
            <div style={{ fontSize: 18, fontWeight: 800, color: "#1e3a8a", marginTop: 4 }}>
              {companyTotal.toLocaleString("ar")} {currencyShortLabel(companyCurrency)}
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 6 }}>
              {sortCurrencies(Object.keys(companyTotalByCurrency)).map((cur) => (
                <div key={cur} style={{ display: "flex", justifyContent: "space-between", gap: 12, fontSize: 13, fontWeight: 800, color: "#1e3a8a" }}>
                  <span style={{ color: "#475569", fontWeight: 700 }}>{currencyShortLabel(cur)}</span>
                  <span>{(companyTotalByCurrency[cur] || 0).toLocaleString("ar")}</span>
                </div>
              ))}
            </div>
          )}
        </div>
        <div style={{ padding: 12, borderRadius: 10, background: "#ecfdf5", border: "1px solid #a7f3d0" }}>
          <div style={{ fontSize: 11, color: "#475569", fontWeight: 700 }}>
            {agentCurrency ? "إجمالي بيع الوكيل" : "إجمالي بيع الوكيل حسب العملة"}
          </div>
          {agentCurrency ? (
            <div style={{ fontSize: 18, fontWeight: 800, color: "#047857", marginTop: 4 }}>
              {agentTotal.toLocaleString("ar")} {currencyShortLabel(agentCurrency)}
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 6 }}>
              {sortCurrencies(Object.keys(agentTotalByCurrency)).map((cur) => (
                <div key={cur} style={{ display: "flex", justifyContent: "space-between", gap: 12, fontSize: 13, fontWeight: 800, color: "#047857" }}>
                  <span style={{ color: "#475569", fontWeight: 700 }}>{currencyShortLabel(cur)}</span>
                  <span>{(agentTotalByCurrency[cur] || 0).toLocaleString("ar")}</span>
                </div>
              ))}
            </div>
          )}
        </div>
        {(() => {
          const pending = profitPreview.status !== "locked" || profitPreview.profitEGP === null;
          const val = Number(profitPreview.profitEGP || 0);
          const bg = pending ? "#f8fafc" : (val >= 0 ? "#fffbeb" : "#fef2f2");
          const border = pending ? "#e2e8f0" : (val >= 0 ? "#fde68a" : "#fecaca");
          return (
            <div style={{ padding: 12, borderRadius: 10, background: bg, border: `1px solid ${border}` }}>
              <div style={{ fontSize: 11, color: "#475569", fontWeight: 700 }}>صافي الربح (بالجنيه)</div>
              {pending ? (
                <div style={{ fontSize: 12, color: "#b45309", fontWeight: 700, marginTop: 6, lineHeight: 1.5 }}>
                  {profitPreview.reason || "لا يمكن حساب الربح حالياً."}
                </div>
              ) : (
                <div style={{ fontSize: 18, fontWeight: 800, color: val >= 0 ? "#b45309" : "#b91c1c", marginTop: 4 }}>
                  {val.toLocaleString("ar")} ج.م
                </div>
              )}
            </div>
          );
        })()}
      </div>
      )}


      <div style={{ marginTop: 16, padding: 12, borderRadius: 10, background: form.operation_status === "منفذ" ? "#ecfdf5" : "#f8fafc", border: `1px solid ${form.operation_status === "منفذ" ? "#a7f3d0" : "#e2e8f0"}`, fontSize: 12, color: "#475569" }}>
        <CheckCircle2 size={14} style={{ verticalAlign: "middle", marginInlineEnd: 6 }} />
        {form.operation_status === "منفذ"
          ? "عند الحفظ بحالة العملية «منفذ» سيتم إنشاء الحركات المالية على حساب الوكيل والشركة."
          : "الحركات المالية تُنشأ فقط عند حالة العملية «منفذ». حالة الموافقة لا تؤثر ماليًا."}
      </div>


      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 16 }}>
        <button className="btn" onClick={onDone} disabled={saving}>إلغاء</button>
        <button data-confirm-save={editing?.id ? "تأكيد حفظ تعديل التنفيذ" : "تأكيد حفظ التنفيذ"} onClick={() => save()} disabled={saving || pricing.pending} style={{ height: 38, padding: "0 18px", borderRadius: 10, background: "linear-gradient(135deg, #d4af37, #e0b65c)", color: "#0f1b3d", border: 0, fontWeight: 800, fontSize: 13, cursor: saving || pricing.pending ? "not-allowed" : "pointer", boxShadow: "0 6px 16px #d4af374d", opacity: saving || pricing.pending ? 0.7 : 1 }}>{saving ? "جارٍ الحفظ..." : pricing.pending ? "جارٍ تحديث الأسعار..." : "حفظ"}</button>
      </div>

      <Modal
        open={!!dupWarning}
        onClose={() => setDupWarning(null)}
        title="تنبيه: تنفيذ مكرر لنفس رقم الجواز"
        maxWidth={560}
        zIndex={100001}
        footer={
          <>
            <button className="btn" onClick={() => setDupWarning(null)}>إلغاء الحفظ</button>
            <button
              className="btn"
              style={{ background: "#b45309", color: "#fff", border: 0, fontWeight: 800 }}
              onClick={() => { setDupWarning(null); void save(true); }}
            >
              تأكيد الحفظ على أي حال
            </button>
          </>
        }
      >
        <div style={{ fontSize: 13, color: "#334155", lineHeight: 1.9 }}>
          <div style={{ padding: 10, borderRadius: 8, background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", marginBottom: 12, fontWeight: 700 }}>
            هذا المسافر تم تسجيل تنفيذ له من قبل بنفس رقم الجواز.
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 10, maxHeight: 320, overflowY: "auto" }}>
            {dupWarning?.matches.map((m: any) => {
              const svcNames = Array.isArray(m.services)
                ? m.services.map((s: any) => s?.service_type).filter(Boolean).join("، ")
                : "";
              return (
                <div key={m.id} style={{ padding: 10, borderRadius: 8, border: "1px solid #e2e8f0", background: "#f8fafc" }}>
                  <div><b>الاسم:</b> {m.passenger_name || "—"}</div>
                  <div><b>رقم الجواز:</b> {m.passport || "—"}</div>
                  <div><b>الرقم القومي:</b> {m.national_id || "—"}</div>
                  <div><b>حالة العملية:</b> {m.operation_status || "—"}</div>
                  <div><b>تاريخ التنفيذ:</b> {toDisplayDate(m.created_at) || "—"}</div>
                  <div><b>تاريخ السفر:</b> {toDisplayDate(m.travel_date) || "—"}</div>
                  {svcNames && <div><b>الخدمة:</b> {svcNames}</div>}
                  <div style={{ color: "#64748b", fontSize: 11 }}>رقم العملية: {m.id}</div>
                </div>
              );
            })}
          </div>
        </div>
      </Modal>
    </div>
  );
}

// ---- shared styles ----
const inputStyle: React.CSSProperties = { height: 38, padding: "0 12px", borderRadius: 10, border: "1px solid #e2e8f0", background: "#fff", fontSize: 13, color: "#0f172a", outline: "none", width: "100%" };
const labelStyle: React.CSSProperties = { display: "block", fontSize: 12, fontWeight: 700, color: "#475569", marginBottom: 6 };
const thStyle: React.CSSProperties = { padding: "10px 12px", textAlign: "right", fontSize: 11.5, fontWeight: 800, color: "#475569", borderBottom: "1px solid #e2e8f0", whiteSpace: "nowrap" };
const tdStyle: React.CSSProperties = { padding: "10px 12px", color: "#0f172a", fontSize: 12.5 };
const iconBtn: React.CSSProperties = { background: "#fff", border: "1px solid #e2e8f0", borderRadius: 8, padding: 6, marginInlineStart: 4, cursor: "pointer", color: "#475569" };
const clearBtnStyle: React.CSSProperties = { position: "absolute", insetInlineEnd: 8, top: "50%", transform: "translateY(-50%)", width: 20, height: 20, borderRadius: 6, border: 0, background: "#f1f5f9", color: "#64748b", cursor: "pointer", display: "grid", placeItems: "center" };

function statusBadge(status: string): React.CSSProperties {
  const k = status || "";
  if (k.includes("منفذ")) return { padding: "3px 10px", borderRadius: 999, fontSize: 11.5, fontWeight: 700, background: "#ecfdf5", color: "#047857", border: "1px solid #a7f3d0" };
  if (k.includes("ملغي")) return { padding: "3px 10px", borderRadius: 999, fontSize: 11.5, fontWeight: 700, background: "#fef2f2", color: "#b91c1c", border: "1px solid #fecaca" };
  if (k.includes("مؤجل")) return { padding: "3px 10px", borderRadius: 999, fontSize: 11.5, fontWeight: 700, background: "#fffbeb", color: "#b45309", border: "1px solid #fde68a" };
  return { padding: "3px 10px", borderRadius: 999, fontSize: 11.5, fontWeight: 700, background: "#eff6ff", color: "#1d4ed8", border: "1px solid #bfdbfe" };
}

function paxAgeBg(dob: string | null | undefined, execDate: string | null | undefined): string | null {
  if (!dob || !execDate) return null;
  const b = new Date(dob);
  const e = new Date(execDate);
  if (isNaN(b.getTime()) || isNaN(e.getTime())) return null;
  let years = e.getFullYear() - b.getFullYear();
  const m = e.getMonth() - b.getMonth();
  if (m < 0 || (m === 0 && e.getDate() < b.getDate())) years--;
  if (years < 2) return "#dcfce7";
  if (years < 8) return "#fef9c3";
  return null;
}

function approvalBadge(status: string): React.CSSProperties {
  const k = status || "";
  if (k.includes("رفض")) return { padding: "3px 10px", borderRadius: 999, fontSize: 11.5, fontWeight: 700, background: "#fef2f2", color: "#b91c1c", border: "1px solid #fecaca" };
  if (k.includes("سريع")) return { padding: "3px 10px", borderRadius: 999, fontSize: 11.5, fontWeight: 700, background: "#ecfdf5", color: "#047857", border: "1px solid #a7f3d0" };
  if (k.includes("بطيء")) return { padding: "3px 10px", borderRadius: 999, fontSize: 11.5, fontWeight: 700, background: "#fffbeb", color: "#b45309", border: "1px solid #fde68a" };
  return { padding: "3px 10px", borderRadius: 999, fontSize: 11.5, fontWeight: 700, background: "#eff6ff", color: "#1d4ed8", border: "1px solid #bfdbfe" };
}

function Field({ label, children, full }: { label: string; children: React.ReactNode; full?: boolean }) {
  return (
    <div style={{ gridColumn: full ? "1 / -1" : undefined }}>
      <label style={labelStyle}>{label}</label>
      {children}
    </div>
  );
}
