import { createFileRoute } from "@tanstack/react-router";
import { Fragment, useEffect, useMemo, useState, type CSSProperties } from "react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { checkPerm } from "@/hooks/usePerm";
import { Modal } from "@/components/Modal";
import { toast } from "sonner";
import { fmtCurrency } from "@/lib/db";
import { ACTIVE_AGENT_STATUS, ACTIVE_STATUS } from "@/lib/activeFilter";
import { FileClock, Search, Eye, RefreshCcw } from "lucide-react";
import { ExportButton } from "@/components/ExportButton";

export const Route = createFileRoute("/audit-log")({
  component: AuditLogPage,
});

type AuditRow = {
  id: string;
  table_name: string;
  record_id: string;
  action: "create" | "edit" | "cancel" | "restore" | "delete";
  reason: string | null;
  reference_no: string | null;
  entity_type: string | null;
  entity_id: string | null;
  before_value: any;
  after_value: any;
  performed_by: string | null;
  performed_at: string;
};

const TABLE_LABEL: Record<string, string> = {
  transactions: "حركة وكيل",
  company_transactions: "حركة شركة",
  currency_supplier_transactions: "حركة مورد عملة",
  merchant_cash_collections: "تحصيل تاجر كاش",
  usd_treasury_transactions: "خزينة دولار",
  expense_deductions: "خصم مصروف",
  payment_splits: "تقسيم دفع",
};
const ACTION_LABEL: Record<string, string> = {
  create: "إنشاء",
  edit: "تعديل",
  cancel: "إلغاء",
  restore: "إعادة تفعيل",
  delete: "حذف",
};
const ACTION_BADGE: Record<string, string> = {
  create: "badge-green",
  edit: "badge-blue",
  cancel: "badge-red",
  restore: "badge-gold",
  delete: "badge-red",
};
const ENTITY_LABEL: Record<string, string> = {
  agent: "وكيل",
  company: "شركة",
  currency_supplier: "مورد عملة",
  merchant: "تاجر كاش",
  usd_treasury: "الخزينة الدولارية",
  expense: "مصروف",
  payment_split: "تقسيم دفع",
};

// Arabic labels for DB column names
const FIELD_LABEL: Record<string, string> = {
  cash_amount: "المبلغ النقدي",
  amount: "المبلغ",
  total_paid: "إجمالي المدفوع",
  total_amount: "الإجمالي",
  statement: "البيان",
  note: "ملاحظة",
  notes: "ملاحظات",
  reason: "السبب",
  currency: "العملة",
  payment_method: "وسيلة الدفع",
  cash_box_id: "الخزينة",
  merchant_id: "تاجر الكاش",
  agent_id: "الوكيل",
  company_id: "الشركة",
  supplier_id: "مورد العملة",
  reference_no: "رقم المرجع",
  date: "التاريخ",
  transaction_date: "تاريخ الحركة",
  collection_date: "تاريخ التحصيل",
  status: "الحالة",
  is_active: "مفعّل",
  cancelled: "ملغى",
  cancelled_at: "تاريخ الإلغاء",
  cancelled_by: "أُلغي بواسطة",
  cancel_reason: "سبب الإلغاء",
  restored_at: "تاريخ إعادة التفعيل",
  restored_by: "أعاد التفعيل",
  price: "السعر",
  count: "العدد",
  quantity: "الكمية",
  rate: "سعر التحويل",
  fx_rate: "سعر الصرف",
  buy_price: "سعر الشراء",
  sell_price: "سعر البيع",
  usd_amount: "المبلغ بالدولار",
  egp_amount: "المبلغ بالجنيه",
  lyd_amount: "المبلغ بالدينار",
  from_currency: "من عملة",
  to_currency: "إلى عملة",
  from_cash_box_id: "من خزينة",
  to_cash_box_id: "إلى خزينة",
  category: "التصنيف",
  type: "النوع",
  kind: "النوع",
  direction: "الاتجاه",
  service_id: "الخدمة",
  execution_id: "التنفيذ",
  submission_id: "الطلب",
  invoice_no: "رقم الفاتورة",
  created_by: "أنشئ بواسطة",
  updated_by: "عُدل بواسطة",
};

const MONEY_FIELDS = new Set([
  "amount","cash_amount","total_paid","total_amount","price",
  "usd_amount","egp_amount","lyd_amount","buy_price","sell_price",
]);
const DATE_FIELDS = new Set([
  "date","transaction_date","collection_date",
  "cancelled_at","restored_at","created_at","updated_at",
]);
const BOOL_FIELDS = new Set(["is_active","cancelled"]);
const HIDDEN_FIELDS = new Set([
  "id","created_at","updated_at","org_id","tenant_id",
  "created_by","updated_by","record_id","deleted_at",
  "is_demo","paid",
  // FK IDs are already resolved in the "مسار الحركة المالية" section
  "agent_id","company_id","merchant_id","supplier_id",
  "cash_box_id","from_cash_box_id","to_cash_box_id",
  "user_id","performed_by","service_id","execution_id","submission_id",
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fieldLabel(k: string): string {
  return FIELD_LABEL[k] || k;
}

function resolveIdToName(v: string, lk?: Lookups): string | null {
  if (!lk) return null;
  return lk.agents[v] || lk.companies[v] || lk.merchants[v]
    || lk.suppliers[v] || lk.cashBoxes[v] || null;
}

const USER_FIELDS = new Set([
  "cancelled_by","restored_by","created_by","updated_by",
  "performed_by","user_id","deleted_by","approved_by",
]);

function formatValue(
  k: string,
  v: any,
  row: any,
  lk?: Lookups,
  users?: Record<string, string>,
): string {
  if (v === null || v === undefined || v === "") return "—";
  if (BOOL_FIELDS.has(k) || typeof v === "boolean") return v ? "نعم" : "لا";
  if (MONEY_FIELDS.has(k) && typeof v === "number") {
    const cur = row?.currency || row?.from_currency || "EGP";
    return fmtCurrency(v, cur);
  }
  if (DATE_FIELDS.has(k)) {
    try {
      const d = new Date(v);
      if (!isNaN(d.getTime())) return d.toLocaleString("ar-EG");
    } catch { /* noop */ }
  }
  if (typeof v === "string" && UUID_RE.test(v)) {
    if (USER_FIELDS.has(k)) return users?.[v] || "مستخدم غير معروف";
    return resolveIdToName(v, lk) || "—";
  }
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

type Lookups = {
  agents: Record<string, string>;
  companies: Record<string, string>;
  merchants: Record<string, string>;
  suppliers: Record<string, string>;
  cashBoxes: Record<string, string>;
};

const COMPANY_TREASURY_LABEL = "خزينة الشركة";

function resolveCashBox(id: string | null | undefined, lk: Lookups): string | null {
  if (!id) return null;
  return lk.cashBoxes[id] || COMPANY_TREASURY_LABEL;
}

function derivePaymentMethod(ctx: Record<string, any>): string | null {
  if (ctx.payment_method) return String(ctx.payment_method);
  const pairs: Array<[string, string]> = [
    ["cash_amount", "نقدي"],
    ["instapay_amount", "انستا باي"],
    ["mobile_cash_amount", "فودافون كاش"],
    ["arabic_tourism_cash_amount", "السياحة العربية كاش"],
    ["merchant_cash_amount", "عبر تاجر كاش"],
  ];
  const active = pairs.filter(([k]) => Number(ctx[k]) > 0).map(([, v]) => v);
  return active.length ? active.join(" + ") : null;
}

function pickAmount(ctx: Record<string, any>): { amount: number | null; currency: string | null } {
  const amt =
    Number(ctx.total_paid) ||
    Number(ctx.amount) ||
    Number(ctx.usd_amount) ||
    Number(ctx.bought_amount) ||
    Number(ctx.sold_amount) ||
    Number(ctx.cash_amount) ||
    null;
  const cur =
    ctx.currency ||
    ctx.payment_currency ||
    ctx.bought_currency ||
    ctx.sold_currency ||
    ctx.opening_currency ||
    null;
  return { amount: amt || null, currency: cur || null };
}

/**
 * Derive a "from → method → to" description of the underlying financial movement
 * from the audited row snapshot. Rules are heuristic per table_name.
 */
function deriveFlow(tableName: string, ctx: Record<string, any>, lk: Lookups, auditRow?: AuditRow) {
  // Fall back to audit row.entity_id when the snapshot didn't include the FK column.
  const et = auditRow?.entity_type || null;
  const eid = auditRow?.entity_id || null;
  const agentId = ctx.agent_id || (et === "agent" ? eid : null);
  const companyId = ctx.company_id || (et === "company" ? eid : null);
  const merchantId = ctx.merchant_id || (et === "merchant" ? eid : null);
  const supplierId = ctx.supplier_id || (et === "currency_supplier" ? eid : null);

  const agent = agentId ? (lk.agents[agentId] || "وكيل غير معروف") : null;
  const company = companyId ? (lk.companies[companyId] || "شركة غير معروفة") : null;
  const merchant = merchantId ? (lk.merchants[merchantId] || "تاجر كاش غير معروف") : null;
  const supplier = supplierId ? (lk.suppliers[supplierId] || "مورد عملة غير معروف") : null;
  const cashBox = resolveCashBox(ctx.cash_box_id, lk);
  const fromBox = resolveCashBox(ctx.from_cash_box_id, lk);
  const toBox = resolveCashBox(ctx.to_cash_box_id, lk);


  let from: string | null = null;
  let to: string | null = null;
  let method: string | null = derivePaymentMethod(ctx);

  const svc = String(ctx.service_type || "");
  const src = String(ctx.source_service_type || "");
  const txType = String(ctx.tx_type || "");
  const operationType = String(ctx.type || ctx.kind || "");
  const stmt = String(ctx.statement || "");
  // Direction is derived from operation/type fields only — never from amount sign.
  // `statement` is kept only as a legacy operation label fallback for old rows.
  const hay = `${svc} ${src} ${txType} ${operationType} ${stmt}`;
  const isCashOutToAgent =
    src === "agent_cash_out" ||
    src === "merchant_cash_out_to_agent" ||
    /صرف\s*نقدية\s*لوكيل|صرف\s*لوكيل|دفع\s*لوكيل/.test(hay);
  const isCashOutToMerchant =
    src === "merchant_cash_out" ||
    /صرف\s*نقدية\s*لتاجر|صرف\s*لتاجر\s*الكاش/.test(hay);
  const isAgentPayment =
    src === "payment" ||
    /دفعة\s*من\s*الوكيل|استلام\s*من\s*الوكيل|تحصيل\s*من\s*الوكيل/.test(hay);
  const isCompanyPayment =
    /دفع\s*لشركة|صادر\s*لشركة|سداد\s*لشركة/.test(hay) || src === "merchant_cash_out_to_company";
  const isMerchantCollection = /استلام\s*من\s*تاجر|تحصيل\s*من\s*تاجر/.test(hay);

  switch (tableName) {
    case "transactions":
      // Determine direction from OPERATION TYPE, never from amount sign.
      if (isCashOutToAgent) {
        from = cashBox || COMPANY_TREASURY_LABEL;
        to = agent || "الوكيل";
      } else {
        // Default agent-side flow: money coming FROM agent INTO company treasury
        // (ticket sale posting, payment received, opening balance, etc.)
        from = agent;
        to = cashBox || COMPANY_TREASURY_LABEL;
      }
      break;
    case "company_transactions":
      // Company transactions represent money paid TO the issuing company.
      from = merchant ? `تاجر الكاش ${merchant}` : (cashBox || COMPANY_TREASURY_LABEL);
      to = company;
      break;
    case "merchant_cash_collections":
      // Explicit collection: merchant → company treasury
      from = merchant ? `تاجر الكاش ${merchant}` : null;
      to = cashBox || COMPANY_TREASURY_LABEL;
      if (!method) method = "نقدي";
      break;
    case "currency_supplier_transactions": {
      // buy → company pays supplier; sell → supplier pays company
      const buying = txType.includes("buy") || /شراء/.test(hay);
      const selling = txType.includes("sell") || /بيع/.test(hay);
      if (buying) { from = cashBox || COMPANY_TREASURY_LABEL; to = supplier; }
      else if (selling) { from = supplier; to = cashBox || COMPANY_TREASURY_LABEL; }
      else { from = cashBox || COMPANY_TREASURY_LABEL; to = supplier; }
      break;
    }
    case "usd_treasury_transactions":
      // Explicit from/to boxes when present (transfers between treasuries).
      from = fromBox || cashBox || COMPANY_TREASURY_LABEL;
      to = toBox || company || (merchant ? `تاجر الكاش ${merchant}` : null) || COMPANY_TREASURY_LABEL;
      break;
    case "expense_deductions":
      from = cashBox || (merchant ? `تاجر الكاش ${merchant}` : COMPANY_TREASURY_LABEL);
      to = "مصروف";
      break;
    case "payment_splits": {
      // `direction` on payment_splits is the movement direction, authoritative.
      const outflow = String(ctx.direction || "in") === "out";
      const box = cashBox || COMPANY_TREASURY_LABEL;
      const counterparty =
        agent || (merchant ? `تاجر الكاش ${merchant}` : null) || supplier || company;
      if (outflow) { from = box; to = counterparty; }
      else { from = counterparty; to = box; }
      break;
    }
    default:
      from = agent || merchant || supplier || cashBox;
      to = company || cashBox;
  }

  // Cross-case operation-type overrides (e.g. keyword-only signals).
  if (isAgentPayment && tableName === "transactions") {
    from = agent; to = cashBox || COMPANY_TREASURY_LABEL;
  }
  if (isMerchantCollection) {
    from = merchant ? `تاجر الكاش ${merchant}` : from;
    to = cashBox || COMPANY_TREASURY_LABEL;
  }
  if (isCashOutToMerchant) {
    from = cashBox || COMPANY_TREASURY_LABEL;
    to = merchant ? `تاجر الكاش ${merchant}` : to;
  }
  if (isCompanyPayment && tableName === "company_transactions") {
    from = merchant ? `تاجر الكاش ${merchant}` : (cashBox || COMPANY_TREASURY_LABEL);
    to = company;
  }


  // Fallbacks — never leave everything empty when we do have entities.
  if (!from && !to) {
    from = agent || merchant || supplier || cashBox;
    to = company || cashBox;
  }

  const { amount, currency } = pickAmount(ctx);
  return {
    from: from || "—",
    method: method || "—",
    to: to || "—",
    amount,
    currency,
  };
}


function AuditLogPage() {
  const { permissions, isAdmin, isSuperAdmin } = useAuth();
  const allowed = isSuperAdmin || isAdmin || checkPerm(permissions, false, "audit_log_view", "view");
  const canExport = isSuperAdmin || isAdmin || checkPerm(permissions, false, "audit_log_view", "export");

  const PAGE_SIZE = 100;
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [users, setUsers] = useState<Record<string, string>>({});
  const [userOptions, setUserOptions] = useState<Record<string, string>>({});
  const [lookups, setLookups] = useState<Lookups>({
    agents: {}, companies: {}, merchants: {}, suppliers: {}, cashBoxes: {},
  });
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<AuditRow | null>(null);

  const [from, setFrom] = useState<string>("");
  const [to, setTo] = useState<string>("");
  const [action, setAction] = useState<string>("");
  const [tableName, setTableName] = useState<string>("");
  const [entityType, setEntityType] = useState<string>("");
  const [userId, setUserId] = useState<string>("");
  const [q, setQ] = useState<string>("");

  // Load entity name lookups once so the modal can render human names instead of IDs.
  useEffect(() => {
    (async () => {
      const [ag, co, me, su, cb] = await Promise.all([
        supabase.from("agents").select("id,name").eq("status", ACTIVE_AGENT_STATUS),
        supabase.from("issuing_companies").select("id,company_name").eq("status", ACTIVE_STATUS),
        supabase.from("merchants").select("id,merchant_name").eq("status", ACTIVE_STATUS),
        supabase.from("currency_suppliers").select("id,name").eq("status", ACTIVE_STATUS),
        supabase.from("cash_boxes").select("id,name,currency"),
      ]);
      const toMap = (rs: any[] | null, k: string) =>
        (rs || []).reduce<Record<string, string>>((m, r) => { if (r?.id && r?.[k]) m[r.id] = r[k]; return m; }, {});
      setLookups({
        agents: toMap(ag.data as any, "name"),
        companies: toMap(co.data as any, "company_name"),
        merchants: toMap(me.data as any, "merchant_name"),
        suppliers: toMap(su.data as any, "name"),
        cashBoxes: (cb.data || []).reduce<Record<string, string>>((m: any, r: any) => {
          if (!r?.id) return m;
          m[r.id] = r.currency ? `${r.name} — ${r.currency}` : r.name;
          return m;
        }, {}),
      });
    })();
  }, []);



  const applyFilters = (query: any) => {
    if (from) query = query.gte("performed_at", `${from}T00:00:00`);
    if (to) query = query.lte("performed_at", `${to}T23:59:59`);
    if (action) query = query.eq("action", action);
    if (tableName) query = query.eq("table_name", tableName);
    if (entityType) query = query.eq("entity_type", entityType);
    if (userId) query = query.eq("performed_by", userId);
    return query;
  };

  // Resolve labels for the performer plus any *_by field in before/after
  // snapshots — only for the rows handed in (current page, or export set).
  const resolveUserLabels = async (rowsToScan: AuditRow[]): Promise<Record<string, string>> => {
    const userIdSet = new Set<string>();
    rowsToScan.forEach((r: any) => {
      if (r.performed_by) userIdSet.add(r.performed_by);
      const scan = (obj: any) => {
        if (!obj || typeof obj !== "object") return;
        for (const [k, v] of Object.entries(obj)) {
          if (typeof v !== "string" || !UUID_RE.test(v)) continue;
          if (k.endsWith("_by") || k === "user_id" || k === "performed_by") {
            userIdSet.add(v);
          }
        }
      };
      scan(r.before_value);
      scan(r.after_value);
    });
    const uids = Array.from(userIdSet);
    if (!uids.length) return {};
    // profiles is intentionally self-only after the RLS hardening migration.
    // Resolve audit actors through the narrow, permission-gated RPC instead
    // of reopening profile rows to the browser.
    const { data: profs, error } = await (supabase as any).rpc(
      "get_audit_user_labels",
      { p_user_ids: uids },
    );
    if (error) throw error;
    const map: Record<string, string> = {};
    (profs || []).forEach((p: any) => {
      if (p?.id) map[p.id] = p.user_label || "مستخدم غير معروف";
    });
    return map;
  };

  // Server-side pagination: one page (PAGE_SIZE rows) + exact total count.
  const refresh = async () => {
    if (!allowed) return;
    setLoading(true);
    try {
      const query = applyFilters(
        supabase
          .from("financial_audit_log")
          .select("*", { count: "exact" })
          .order("performed_at", { ascending: false })
          .range(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE - 1),
      );
      const { data, error, count } = await query;
      if (error) throw error;
      const pageRows = (data || []) as AuditRow[];
      setRows(pageRows);
      setTotal(count ?? 0);
      setUsers(await resolveUserLabels(pageRows));
    } catch (e: any) {
      toast.error(e?.message || "تعذر تحميل السجل");
    } finally {
      setLoading(false);
    }
  };

  // Fetch ALL rows matching the current server-side filters. Used ONLY by the
  // explicit Export action — never during page load.
  const fetchAllFiltered = async (): Promise<AuditRow[]> => {
    const all: AuditRow[] = [];
    let offset = 0;
    while (true) {
      const query = applyFilters(
        supabase
          .from("financial_audit_log")
          .select("*")
          .order("performed_at", { ascending: false })
          .range(offset, offset + 999),
      );
      const { data, error } = await query;
      if (error) throw error;
      const chunk = (data || []) as AuditRow[];
      all.push(...chunk);
      if (chunk.length < 1000) break;
      offset += 1000;
    }
    return all;
  };

  // Lightweight distinct user list for the user filter dropdown — fetches
  // only the performed_by column (no before/after snapshots).
  const loadUserOptions = async () => {
    if (!allowed) return;
    try {
      const ids = new Set<string>();
      let offset = 0;
      while (true) {
        const { data, error } = await supabase
          .from("financial_audit_log")
          .select("performed_by")
          .order("performed_at", { ascending: false })
          .range(offset, offset + 999);
        if (error) throw error;
        (data || []).forEach((r: any) => { if (r?.performed_by) ids.add(r.performed_by); });
        if ((data || []).length < 1000 || offset >= 9000) break;
        offset += 1000;
      }
      if (!ids.size) { setUserOptions({}); return; }
      const { data: profs, error } = await (supabase as any).rpc(
        "get_audit_user_labels",
        { p_user_ids: Array.from(ids) },
      );
      if (error) throw error;
      const map: Record<string, string> = {};
      (profs || []).forEach((p: any) => {
        if (p?.id) map[p.id] = p.user_label || "مستخدم غير معروف";
      });
      setUserOptions(map);
    } catch { /* dropdown enrichment only — never block the page */ }
  };

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { loadUserOptions(); }, [allowed]);

  // Any filter change returns to page 1.
  useEffect(() => { setPage(0); }, [from, to, action, tableName, entityType, userId]);

  // Auto-refresh whenever any server-side filter or the page changes.
  useEffect(() => {
    const t = setTimeout(() => { refresh(); }, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from, to, action, tableName, entityType, userId, page, allowed]);

  // Free-text search: applied client-side to a given set of rows (the current
  // page on screen, or the full filtered set at export time).
  const matchesQ = (r: AuditRow, usersMap: Record<string, string>) => {
    const s = q.trim().toLowerCase();
    if (!s) return true;
    const hay = [
      r.reason,
      r.reference_no,
      r.record_id,
      r.entity_id,
      TABLE_LABEL[r.table_name],
      ACTION_LABEL[r.action],
      ENTITY_LABEL[r.entity_type || ""],
      usersMap[r.performed_by || ""],
    ].filter(Boolean).join(" ").toLowerCase();
    return hay.includes(s);
  };

  const filtered = useMemo(() => rows.filter((r) => matchesQ(r, users)), [rows, q, users]);

  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));

  if (!allowed) {
    return (
      <div className="page" dir="rtl">
        <div className="card"><div className="card-body" style={{ textAlign: "center", padding: 40, color: "var(--text3)" }}>لا تملك صلاحية عرض سجل التدقيق.</div></div>
      </div>
    );
  }

  // Runs only when the user explicitly clicks Export: loads every row matching
  // the current server-side filters, applies the free-text search to that set,
  // and resolves user labels for exactly those rows.
  const buildExportData = async () => {
    const allRows = await fetchAllFiltered();
    const allUsers = { ...(await resolveUserLabels(allRows)), ...users };
    const exportRows = allRows.filter((r) => matchesQ(r, allUsers));
    return {
      title: "سجل تدقيق الحركات المالية",
      subtitle: `عدد العمليات: ${exportRows.length}`,
      fileName: `سجل تدقيق الحركات المالية ${new Date().toISOString().slice(0, 10)}`,
      columns: [
        { header: "التاريخ والوقت", key: "when" },
        { header: "المستخدم", key: "user" },
        { header: "العملية", key: "action" },
        { header: "نوع الحركة", key: "table" },
        { header: "نوع الجهة", key: "entity" },
        { header: "رقم المرجع", key: "ref" },
        { header: "السبب", key: "reason" },
      ],
      rows: exportRows.map((r) => ({
        when: new Date(r.performed_at).toLocaleString("ar-EG"),
        user: allUsers[r.performed_by || ""] || (r.performed_by ? "مستخدم غير معروف" : "—"),
        action: ACTION_LABEL[r.action] || r.action,
        table: TABLE_LABEL[r.table_name] || r.table_name,
        entity: ENTITY_LABEL[r.entity_type || ""] || r.entity_type || "—",
        ref: r.reference_no || "—",
        reason: r.reason || "—",
      })),
    };
  };

  return (
    <div className="page" dir="rtl">
      <div className="page-header">
        <div className="page-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <FileClock size={20} strokeWidth={2} />
          <span>سجل تدقيق الحركات المالية</span>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button className="btn btn-outline" onClick={refresh} disabled={loading}>
            <RefreshCcw size={14} /> تحديث
          </button>
          {canExport && (
            <ExportButton getData={buildExportData} disabled={loading || total === 0} />
          )}
        </div>
      </div>


      <div className="card">
        <div className="card-header"><div className="card-title">🔍 الفلاتر</div></div>
        <div className="card-body">
          <div className="filter-bar">
            <input type="date" className="filter-select" value={from} onChange={(e)=>setFrom(e.target.value)} title="من تاريخ" />
            <input type="date" className="filter-select" value={to} onChange={(e)=>setTo(e.target.value)} title="إلى تاريخ" />
            <select className="filter-select" value={action} onChange={(e)=>setAction(e.target.value)}>
              <option value="">كل العمليات</option>
              {Object.entries(ACTION_LABEL).map(([k,v])=><option key={k} value={k}>{v}</option>)}
            </select>
            <select className="filter-select" value={tableName} onChange={(e)=>setTableName(e.target.value)}>
              <option value="">كل أنواع الحركات</option>
              {Object.entries(TABLE_LABEL).map(([k,v])=><option key={k} value={k}>{v}</option>)}
            </select>
            <select className="filter-select" value={entityType} onChange={(e)=>setEntityType(e.target.value)}>
              <option value="">كل الجهات</option>
              {Object.entries(ENTITY_LABEL).map(([k,v])=><option key={k} value={k}>{v}</option>)}
            </select>
            <select className="filter-select" value={userId} onChange={(e)=>setUserId(e.target.value)}>
              <option value="">كل المستخدمين</option>
              {Object.entries(userOptions).map(([k,v])=><option key={k} value={k}>{v}</option>)}
            </select>
            <div style={{ position: "relative", flex: 1, minWidth: 220 }}>
              <Search size={14} style={{ position: "absolute", top: 12, insetInlineEnd: 10, color: "var(--text3)" }} />
              <input
                className="search-input"
                value={q}
                onChange={(e)=>setQ(e.target.value)}
                placeholder="بحث في الصفحة الحالية: سبب / مرجع / جهة / مستخدم..."
                title="يبحث داخل الصفحة المعروضة حاليًا فقط، ويُطبَّق على كامل النتائج عند التصدير"
                style={{ paddingInlineEnd: 32 }}
              />
            </div>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-header"><div className="card-title">📋 السجل — {total.toLocaleString("ar")} عملية</div></div>
        <div className="card-body">
          <div className="table-wrap enterprise-table">
            <table className="mobile-cards">
              <thead>
                <tr>
                  <th>التاريخ والوقت</th>
                  <th>المستخدم</th>
                  <th>العملية</th>
                  <th>نوع الحركة</th>
                  <th>نوع الجهة</th>
                  <th>رقم المرجع</th>
                  <th>السبب</th>
                  <th style={{ textAlign: "center" }}>تفاصيل</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr><td colSpan={8}><div className="empty"><div className="empty-text">جارٍ التحميل…</div></div></td></tr>
                ) : filtered.length === 0 ? (
                  <tr><td colSpan={8}><div className="empty"><div className="empty-icon">📋</div><div className="empty-text">لا توجد سجلات مطابقة</div></div></td></tr>
                ) : filtered.map((r) => (
                  <tr key={r.id}>
                    <td data-label="التاريخ والوقت" style={{ whiteSpace: "nowrap" }}>{new Date(r.performed_at).toLocaleString("ar-EG")}</td>
                    <td data-label="المستخدم">{users[r.performed_by || ""] || (r.performed_by ? "مستخدم غير معروف" : "—")}</td>
                    <td data-label="العملية">
                      <span className={`badge pill-badge ${ACTION_BADGE[r.action] || ""}`}>{ACTION_LABEL[r.action] || r.action}</span>
                    </td>
                    <td data-label="نوع الحركة">{TABLE_LABEL[r.table_name] || r.table_name}</td>
                    <td data-label="نوع الجهة">{ENTITY_LABEL[r.entity_type || ""] || r.entity_type || "—"}</td>
                    <td data-label="رقم المرجع">{r.reference_no || "—"}</td>
                    <td data-label="السبب" style={{ maxWidth: 240, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={r.reason || ""}>{r.reason || "—"}</td>
                    <td data-label="تفاصيل" style={{ textAlign: "center" }}>
                      <button className="action-btn" onClick={()=>setSelected(r)} title="عرض التفاصيل">
                        <Eye size={14} /> عرض
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <PaginationBar
            page={page}
            pageCount={pageCount}
            total={total}
            pageSize={PAGE_SIZE}
            onPage={setPage}
          />
        </div>
      </div>

      {selected && (
        <DetailsModal
          row={selected}
          userLabel={users[selected.performed_by || ""] || (selected.performed_by ? "مستخدم غير معروف" : "—")}
          lookups={lookups}
          users={users}
          onClose={()=>setSelected(null)}
        />
      )}
    </div>
  );
}

function PaginationBar({
  page,
  pageCount,
  total,
  pageSize,
  onPage,
}: {
  page: number;
  pageCount: number;
  total: number;
  pageSize: number;
  onPage: (p: number) => void;
}) {
  if (total === 0) return null;
  const fromRow = page * pageSize + 1;
  const toRow = Math.min(total, (page + 1) * pageSize);

  // Compact window: first page, current ±1, last page — never thousands of buttons.
  const pages = new Set<number>([0, pageCount - 1]);
  for (let i = Math.max(1, page - 1); i <= Math.min(pageCount - 2, page + 1); i++) pages.add(i);
  const sorted = Array.from(pages).sort((a, b) => a - b);

  const btn: CSSProperties = {
    minWidth: 32,
    height: 32,
    padding: "0 10px",
    borderRadius: 8,
    border: "1px solid var(--border)",
    background: "var(--card)",
    color: "var(--primary)",
    fontSize: 12,
    fontWeight: 700,
    cursor: "pointer",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
  };
  const activeBtn: CSSProperties = { ...btn, background: "var(--primary)", color: "var(--card)", borderColor: "var(--primary)" };
  const disabledBtn: CSSProperties = { ...btn, opacity: 0.45, cursor: "not-allowed" };

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        flexWrap: "wrap",
        padding: "12px 4px 0",
        borderTop: "1px solid var(--border)",
        marginTop: 8,
      }}
    >
      <div style={{ fontSize: 12, color: "var(--text3)", fontWeight: 600 }}>
        عرض <b style={{ color: "var(--text)" }}>{fromRow.toLocaleString("ar")}</b>
        {" – "}
        <b style={{ color: "var(--text)" }}>{toRow.toLocaleString("ar")}</b>
        {" من أصل "}
        <b style={{ color: "var(--text)" }}>{total.toLocaleString("ar")}</b>
        {" عملية"}
      </div>
      {pageCount > 1 && (
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <button
            style={page === 0 ? disabledBtn : btn}
            disabled={page === 0}
            onClick={() => onPage(page - 1)}
            aria-label="السابق"
          >
            ‹ السابق
          </button>
          {sorted.map((p, i) => (
            <Fragment key={p}>
              {i > 0 && p - sorted[i - 1] > 1 && (
                <span style={{ color: "var(--text3)", padding: "0 4px" }}>…</span>
              )}
              <button
                style={p === page ? activeBtn : btn}
                onClick={() => onPage(p)}
                aria-current={p === page ? "page" : undefined}
              >
                {(p + 1).toLocaleString("ar")}
              </button>
            </Fragment>
          ))}
          <button
            style={page >= pageCount - 1 ? disabledBtn : btn}
            disabled={page >= pageCount - 1}
            onClick={() => onPage(page + 1)}
            aria-label="التالي"
          >
            التالي ›
          </button>
        </div>
      )}
    </div>
  );
}

function DetailsModal({ row, userLabel, lookups, users, onClose }: { row: AuditRow; userLabel: string; lookups: Lookups; users: Record<string, string>; onClose: () => void }) {
  const before = (row.before_value || {}) as Record<string, any>;
  const after = (row.after_value || {}) as Record<string, any>;
  const allKeys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)]))
    .filter((k) => !HIDDEN_FIELDS.has(k));

  // Unified rule for all actions (edit / cancel / restore / delete / create):
  // show every field whose value differs between before and after. When one
  // side is empty (create / cancel / delete / restore), this naturally
  // reduces to all populated fields on the non-empty side.
  const rowsToShow = allKeys.filter(
    (k) => JSON.stringify(before?.[k]) !== JSON.stringify(after?.[k]),
  );

  const context = { ...before, ...after };
  const flow = deriveFlow(row.table_name, context, lookups, row);


  return (
    <Modal
      open={true}
      onClose={onClose}
      maxWidth={960}
      title={
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          تفاصيل العملية
          <span className={`badge pill-badge ${ACTION_BADGE[row.action] || ""}`}>{ACTION_LABEL[row.action] || row.action}</span>
        </span>
      }
      footer={<button className="btn btn-outline" onClick={onClose}>إغلاق</button>}
    >
      <div dir="rtl" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {/* Operation info card */}
        <div className="card" style={{ margin: 0 }}>
          <div className="card-header"><div className="card-title">🧾 معلومات العملية</div></div>
          <div className="card-body">
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12 }}>
              <InfoCell label="نوع العملية" value={ACTION_LABEL[row.action] || row.action} />
              <InfoCell label="المستخدم" value={userLabel} />
              <InfoCell label="التاريخ والوقت" value={new Date(row.performed_at).toLocaleString("ar-EG")} />
              <InfoCell label="نوع الحركة" value={TABLE_LABEL[row.table_name] || row.table_name} />
              <InfoCell label="نوع الجهة" value={ENTITY_LABEL[row.entity_type || ""] || row.entity_type || "—"} />
              <InfoCell label="رقم المرجع" value={row.reference_no || "—"} />
              <InfoCell label="السبب" value={row.reason || "—"} full />
            </div>
          </div>
        </div>

        {/* Financial flow path card */}
        <div className="card" style={{ margin: 0 }}>
          <div className="card-header"><div className="card-title">🔀 مسار الحركة المالية</div></div>
          <div className="card-body">
            <div style={{ display: "grid", gridTemplateColumns: "1fr auto 1fr auto 1fr", gap: 10, alignItems: "stretch" }}>
              <FlowNode label="من" value={flow.from} tone="red" />
              <FlowArrow />
              <FlowNode label="وسيلة الدفع / الخزينة" value={flow.method} tone="gold" />
              <FlowArrow />
              <FlowNode label="إلى" value={flow.to} tone="green" />
            </div>
            <div style={{ marginTop: 12, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 10 }}>
              <InfoCell
                label="المبلغ"
                value={flow.amount != null ? fmtCurrency(flow.amount, flow.currency) : "—"}
              />
              <InfoCell label="العملة" value={flow.currency || "—"} />
            </div>
          </div>
        </div>


        {/* Comparison card */}
        <div className="card" style={{ margin: 0 }}>
          <div className="card-header">
            <div className="card-title">
              🔄 مقارنة الحقول
              <span style={{ color: "var(--text3)", fontWeight: 400, fontSize: 12, marginInlineStart: 8 }}>
                (الحقول المتغيرة فقط)
              </span>
            </div>
          </div>
          <div className="card-body">
            <div className="table-wrap enterprise-table" style={{ maxHeight: 420, overflow: "auto" }}>
              <table className="mobile-cards">
                <thead>
                  <tr>
                    <th style={{ width: "28%" }}>الحقل</th>
                    <th>قبل</th>
                    <th>بعد</th>
                  </tr>
                </thead>
                <tbody>
                  {rowsToShow.length === 0 ? (
                    <tr><td colSpan={3}><div className="empty"><div className="empty-text">لا توجد بيانات للمقارنة</div></div></td></tr>
                  ) : rowsToShow.map((k) => {
                    const b = formatValue(k, before?.[k], context, lookups, users);
                    const a = formatValue(k, after?.[k], context, lookups, users);
                    const isChanged = JSON.stringify(before?.[k]) !== JSON.stringify(after?.[k]);
                    return (
                      <tr key={k}>
                        <td data-label="الحقل" style={{ fontWeight: 700 }}>{fieldLabel(k)}</td>
                        <td data-label="قبل">
                          <span
                            className="badge pill-badge"
                            style={isChanged ? {
                              background: "color-mix(in oklab, var(--red) 12%, transparent)",
                              color: "var(--red)",
                              border: "1px solid color-mix(in oklab, var(--red) 30%, transparent)",
                            } : undefined}
                          >{b}</span>
                        </td>
                        <td data-label="بعد">
                          <span
                            className="badge pill-badge"
                            style={isChanged ? {
                              background: "color-mix(in oklab, var(--green) 12%, transparent)",
                              color: "var(--green)",
                              border: "1px solid color-mix(in oklab, var(--green) 30%, transparent)",
                            } : undefined}
                          >{a}</span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </Modal>
  );
}

function InfoCell({ label, value, full }: { label: string; value: string; full?: boolean }) {
  return (
    <div style={{
      background: "var(--card2, var(--card))",
      border: "1px solid var(--border)",
      borderRadius: 8,
      padding: "8px 10px",
      gridColumn: full ? "1 / -1" : undefined,
    }}>
      <div style={{ fontSize: 11, color: "var(--text3)", marginBottom: 4, fontWeight: 700 }}>{label}</div>
      <div style={{ fontSize: 13, color: "var(--text)", fontWeight: 600 }}>{value}</div>
    </div>
  );
}

function FlowNode({ label, value, tone }: { label: string; value: string; tone: "red" | "green" | "gold" }) {
  const color =
    tone === "red" ? "var(--red)" :
    tone === "green" ? "var(--green)" :
    "var(--gold2, #B45309)";
  return (
    <div style={{
      background: "var(--card2, var(--card))",
      border: `1px solid color-mix(in oklab, ${color} 35%, var(--border))`,
      borderRadius: 10,
      padding: "10px 12px",
      display: "flex",
      flexDirection: "column",
      gap: 4,
      minWidth: 0,
    }}>
      <div style={{ fontSize: 11, color, fontWeight: 800 }}>{label}</div>
      <div style={{ fontSize: 14, color: "var(--text)", fontWeight: 700, overflowWrap: "anywhere" }}>{value}</div>
    </div>
  );
}

function FlowArrow() {
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text3)", fontSize: 20, fontWeight: 700 }}>
      ←
    </div>
  );
}
