import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { supabase } from "@/integrations/supabase/client";
import { useDropdownOptions, useLive, type IssuingCompany } from "@/lib/db";
import { ACTIVE_COMPANY_REQUIRED, findActiveCompany, isActiveCompany } from "@/lib/activeFilter";
import { NumberInput } from "@/components/inputs/NumberInput";
import { SearchableSelect } from "@/components/inputs/SearchableSelect";
import { toast } from "sonner";
import { confirmDialog } from "@/lib/confirm";
import { checkPerm } from "@/hooks/usePerm";
import { useAuth } from "@/hooks/useAuth";
import { pricingRuleKey, pricingValueKey, isPricingDuplicateError } from "@/lib/pricingRuleKey";
import type { PricingRule } from "@/lib/pricingMatch";
import { currencyShortLabel, PRICING_CURRENCIES } from "@/lib/pricingMatch";
import { PriceLookup } from "@/components/PriceLookup";
import { Wallet, Search, Download, Plus, Pencil, CopyPlus, Trash2, Check, X } from "lucide-react";
import { usePersistentState } from "@/hooks/usePersistentState";

type Row = Omit<PricingRule, "id" | "agent_price"> & { id?: string };

const CURRENCY_LABEL: Record<string, string> = {
  EGP: "جنيه مصري (EGP)",
  USD: "دولار أمريكي (USD)",
  LYD: "دينار ليبي (LYD)",
};

const EMPTY = (companyId: string, defaultService: string, defaultTier: string): Row => ({
  company_id: companyId,
  service_type: defaultService,
  agent_tier: defaultTier,
  departure_from: null,
  destination: null,
  airline: null,
  approval_company_id: null,
  status: null,
  passenger_type: null,
  company_price: 0,
  commission_type: "percentage",
  commission_value: 0,
  currency: "EGP",
});

function computeAgentPrice(r: Pick<Row, "company_price" | "commission_type" | "commission_value">): number {
  const cp = Number(r.company_price) || 0;
  const cv = Number(r.commission_value) || 0;
  if (r.commission_type === "fixed") return Math.round((cp + cv) * 100) / 100;
  return Math.round((cp * (1 + cv / 100)) * 100) / 100;
}

type CompanyPricingProps = {
  companyId: string;
  /** Optional presentation used by the service-pricing route; other callers keep the full file. */
  tierPages?: { tier?: string; onSelectTier: (tier: string | undefined) => void };
};

export function CompanyPricingTab({ companyId, tierPages }: CompanyPricingProps) {
  return <CompanyPricingEditor key={JSON.stringify([companyId, !!tierPages, tierPages?.tier])} companyId={companyId} tierPages={tierPages} />;
}

function CompanyPricingEditor({ companyId, tierPages }: CompanyPricingProps) {
  const selectedTier = tierPages?.tier;
  const { permissions, isAdmin } = useAuth();
  const canManage = checkPerm(permissions, isAdmin, "service_pricing_manage", "view");
  const canSearch = checkPerm(permissions, isAdmin, "service_price_search", "view");
  const perm = {
    view: canManage || canSearch,
    create: canManage,
    edit: canManage,
    delete: canManage,
    export: canManage,
    search: canSearch,
  };
  const services = useDropdownOptions("service_type");
  const tiers = useDropdownOptions("agent_tier" as any);
  const departures = useDropdownOptions("departure_from" as any);
  const destinations = useDropdownOptions("destination");
  const airlines = useDropdownOptions("airline");
  const statuses = useDropdownOptions("execution_status");
  const passengers = useDropdownOptions("passenger_type" as any);
  const { rows: allCompanies } = useLive<IssuingCompany>("issuing_companies");
  const approvalCompanies = useMemo(
    () => allCompanies.filter((c) => c.id !== companyId && isActiveCompany(c)),
    [allCompanies, companyId],
  );

  const [rules, setRules] = useState<PricingRule[]>([]);
  const tierOptions = useMemo(
    () => Array.from(new Set([
      ...(tiers.length ? tiers : ["A", "B", "C"]),
      ...rules.map((rule) => rule.agent_tier).filter(Boolean),
    ])),
    [tiers, rules],
  );
  const pageRules = useMemo(
    () => selectedTier ? rules.filter((rule) => rule.agent_tier === selectedTier) : rules,
    [rules, selectedTier],
  );
  const [filteredRules, setFilteredRules] = useState<PricingRule[]>([]);
  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState<Row | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  // Buffer that preserves the in-progress new row across cancel/reopen.
  // Only used for new (no id) drafts. Cleared on successful save or explicit reset.
  const [addBuffer, setAddBuffer, clearAddBuffer] = usePersistentState<Row | null>(
    selectedTier ? `form:pricing:add:${JSON.stringify([companyId, selectedTier])}` : `form:pricing:add:${companyId}`,
    null,
  );
  const [showImport, setShowImport] = useState(false);
  const [showLookup, setShowLookup] = useState(false);
  const [filtersActive, setFiltersActive] = useState(false);
  const [resetKey, setResetKey] = useState(0);
  const [savedRowId, setSavedRowId] = useState<string | null>(null);
  const clearSavedRow = useCallback(() => setSavedRowId(null), []);
  const tableContainerRef = useRef<HTMLDivElement>(null);
  const [tableMinWidth, setTableMinWidth] = useState<number>();
  const pendingScroll = useRef<{ element: HTMLElement; top: number; left: number }[] | null>(null);

  // Capture at completion, so scrolling while the request is pending is respected.
  const preserveViewport = () => {
    const container = tableContainerRef.current;
    if (!container) return;
    const positions = [];
    for (let element: HTMLElement | null = container; element; element = element.parentElement) {
      positions.push({ element, top: element.scrollTop, left: element.scrollLeft });
    }
    pendingScroll.current = positions;
    // Inline inputs can be wider than display cells. Keep enough width to avoid
    // the browser clamping horizontal scroll when the editor closes (also RTL).
    if (container.scrollLeft !== 0) setTableMinWidth(container.scrollWidth);
  };
  useLayoutEffect(() => {
    const positions = pendingScroll.current;
    if (!positions) return;
    pendingScroll.current = null;
    for (const { element, top, left } of positions) {
      element.scrollTop = top;
      element.scrollLeft = left;
    }
  });

  const displayRules = useMemo(() => {
    if (!filtersActive) return pageRules;
    const matchingIds = new Set(filteredRules.map((rule) => rule.id));
    // Keep a just-saved row visible even if its edited factors no longer match.
    // The next explicit filter change restores the ordinary filtered view.
    return pageRules.filter((rule) => matchingIds.has(rule.id) || rule.id === savedRowId);
  }, [pageRules, filtersActive, filteredRules, savedRowId]);

  const load = async (): Promise<PricingRule[] | null> => {
    setLoading(true);
    try {
      const all: PricingRule[] = [];
      const pageSize = 500;
      for (let offset = 0; ; offset += pageSize) {
        const { data, error } = await supabase
          .from("company_pricing_rules" as any)
          .select("*")
          .eq("company_id", companyId)
          .order("service_type", { ascending: true })
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .range(offset, offset + pageSize - 1);
        if (error || !Array.isArray(data)) throw new Error(error?.message || "تعذر تحميل أسعار الشركة");
        all.push(...data as unknown as PricingRule[]);
        if (data.length < pageSize) break;
      }
      setRules(all);
      return all;
    } catch (error: any) {
      toast.error(error.message);
      return null;
    } finally { setLoading(false); }
  };
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [companyId]);

  const startNew = () => {
    if (!perm.create || draft || savingRef.current) return;
    setDraft({
      ...(addBuffer ?? EMPTY(companyId, services[0] || "", selectedTier || tiers[0] || "A")),
      company_id: companyId,
      ...(selectedTier ? { agent_tier: selectedTier } : {}),
    });
  };
  const startEdit = (r: PricingRule) => setDraft({ ...r });

  // Mirror the in-progress new row into the buffer so cancelling the row
  // doesn't lose it. Editing existing rows is not buffered.
  useEffect(() => {
    if (draft && !draft.id) setAddBuffer(draft);
  }, [draft, setAddBuffer]);

  const closeDraft = () => { if (!savingRef.current) setDraft(null); };



  // Only offer an explicit edit of the existing row, never an insert or an
  // implicit overwrite. A second save click is required after reviewing it.
  const offerExistingPrice = async (current: Row, candidates: PricingRule[]) => {
    if (candidates.length !== 1) {
      toast.error("توجد أسعار متكررة قديمة لنفس العوامل. راجعها قبل الحفظ.");
      return;
    }
    const dup = candidates[0];
    if (!perm.edit) { toast.error("تم تسعير هذه الخدمة من قبل، ولا تملك صلاحية تعديل السعر الموجود."); return; }
    const same = pricingValueKey(current) === pricingValueKey(dup);
    const msg = same
      ? `تم تسعير هذه الخدمة من قبل بنفس العوامل والأسعار.
سعر الشركة: ${dup.company_price} ${dup.currency}
سعر الوكيل: ${dup.agent_price} ${dup.currency}`
      : `تم تسعير هذه الخدمة من قبل بنفس العوامل ولكن بأسعار مختلفة.
السابق: الشركة ${dup.company_price} / الوكيل ${dup.agent_price} ${dup.currency}
المقترح: الشركة ${current.company_price} / الوكيل ${computeAgentPrice(current)} ${current.currency}
يمكنك مراجعة السعر الموجود وتعديله دون إنشاء سعر مكرر.`;
    const ok = await confirmDialog(msg, { confirmLabel: "تعديل السعر الموجود", cancelLabel: "إلغاء" });
    if (!ok) return;
    if (!current.id) clearAddBuffer();
    setFiltersActive(false);
    setSavedRowId(dup.id);
    setDraft({
      ...dup, company_price: current.company_price,
      commission_type: current.commission_type, commission_value: current.commission_value,
      currency: current.currency,
    });
  };

  const save = async () => {
    if (!draft || savingRef.current) return;
    if (draft.id ? !perm.edit : !perm.create) return toast.error("لا تملك صلاحية الحفظ");
    if (!draft.service_type) return toast.error("اختر الخدمة");
    if (!draft.agent_tier) return toast.error("اختر شريحة الوكيل");
    if (draft.approval_company_id && !findActiveCompany(approvalCompanies, draft.approval_company_id)
      && !rules.some((rule) => rule.id === draft.id && rule.approval_company_id === draft.approval_company_id)) {
      return toast.error(ACTIVE_COMPANY_REQUIRED);
    }
    savingRef.current = true;
    setSaving(true);
    try {
      const payload: any = {
        ...draft,
        company_price: Number(draft.company_price) || 0,
        commission_value: Number(draft.commission_value) || 0,
        currency: (draft.currency || "EGP").toUpperCase(),
      };
      delete payload.id;
      delete payload.agent_price;
      delete payload.created_at;
      delete payload.updated_at;

      const matching = (items: PricingRule[]) => items.filter(r => r.id !== draft.id && pricingRuleKey(r) === pricingRuleKey(draft));
      const duplicates = matching(rules);
      if (duplicates.length) {
        await offerExistingPrice(draft, duplicates);
        return;
      }

      // Trigger recomputes agent_price; we don't send it.
      const query = draft.id
        ? supabase.from("company_pricing_rules" as any).update(payload).eq("id", draft.id)
        : supabase.from("company_pricing_rules" as any).insert(payload);
      const { data, error } = await query.select("*").single();
      if (error) {
        // Another user/import may have created the same rule since the list
        // was loaded. PostgreSQL is authoritative; never retry as an insert.
        if (isPricingDuplicateError(error)) {
          const fresh = await load();
          const conflicts = fresh ? matching(fresh) : [];
          if (conflicts.length) await offerExistingPrice(draft, conflicts);
          else toast.error("تم تسعير هذه الخدمة من قبل. حدّث القائمة وراجع السعر الموجود.");
          return;
        }
        return toast.error(error.message);
      }
      const saved = data as unknown as PricingRule;
      const wasNew = !draft.id;
      preserveViewport();
      // Replace in place; a new price occupies the draft's first-row position.
      // The returned row includes the database trigger's canonical agent_price.
      setRules((current) => wasNew ? [saved, ...current] : current.map((rule) => rule.id === saved.id ? saved : rule));
      setSavedRowId(saved.id);
      setDraft(null);
      if (wasNew) clearAddBuffer();
      toast.success("تم حفظ السعر");
    } catch (error: any) {
      toast.error(error?.message || "تعذر حفظ السعر");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const remove = async (id: string) => {
    if (!perm.delete) return toast.error("لا تملك صلاحية الحذف");
    const ok = await confirmDialog(
      "تأكيد حذف سعر الخدمة\nهل أنت متأكد من حذف هذا السعر؟ لا يمكن التراجع عن هذا الإجراء.",
      { confirmLabel: "حذف", cancelLabel: "إلغاء" },
    );
    if (!ok) return;
    const { error } = await supabase.from("company_pricing_rules" as any).delete().eq("id", id);
    if (error) { console.error(error); return toast.error("تعذر حذف سعر الخدمة"); }
    await load();
    toast.success("تم حذف سعر الخدمة بنجاح");
  };

  const duplicate = (r: PricingRule) => {
    if (!perm.create || draft || savingRef.current) return;
    // Copy only into an unsaved draft. Saving uses the same identity check
    // and database constraint as a new manual price or Excel import.
    const { id, agent_price, created_at, updated_at, ...rest } = r as PricingRule & { created_at?: string; updated_at?: string };
    setDraft({ ...rest, company_id: companyId });
  };

  const renderDraftRow = () => draft ? (
    <InlinePricingRow
      key={draft.id || "new-price"}
      draft={draft}
      setDraft={setDraft}
      onCancel={closeDraft}
      onSave={save}
      saving={saving}
      services={services}
      tiers={tiers.length ? tiers : ["A", "B", "C"]}
      lockedTier={selectedTier}
      departures={departures}
      destinations={destinations}
      airlines={airlines}
      statuses={statuses}
      passengers={passengers}
      approvalCompanies={approvalCompanies}
    />
  ) : null;

  if (!perm.view) {
    return <div className="card"><div className="card-body" style={{ textAlign: "center", padding: 24 }}>لا تملك صلاحية عرض ملف التسعير.</div></div>;
  }

  // Only the service-pricing route opts into tier pages. The same loaded rules,
  // editor and database writers remain the source for both presentations.
  if (tierPages && (!selectedTier || !tierOptions.includes(selectedTier))) {
    return (
      <div className="card" style={{ marginTop: 12 }}>
        <div className="card-header" style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "space-between" }}>
          <h2 className="card-title">شرائح تسعير الخدمات</h2>
          {perm.create && !selectedTier && <button type="button" className="btn btn-outline" disabled={loading} onClick={() => setShowImport(true)}>استيراد من شركة أخرى</button>}
        </div>
        <div className="card-body">
          {loading ? <div role="status">جاري تحميل الشرائح...</div> : selectedTier ? (
            <div>
              <p>الشريحة المطلوبة غير موجودة في إعدادات الشرائح أو الأسعار المسجلة.</p>
              <button type="button" className="btn btn-outline" onClick={() => tierPages.onSelectTier(undefined)}>العودة إلى الشرائح</button>
            </div>
          ) : (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: 12 }}>
              {tierOptions.map((tier) => (
                <button key={tier} type="button" className="card" onClick={() => tierPages.onSelectTier(tier)} aria-label={`فتح أسعار الشريحة ${tier}`} style={{ margin: 0, padding: 20, textAlign: "start", cursor: "pointer", fontFamily: "inherit", color: "var(--text)", display: "grid", gap: 10 }}>
                  <span style={{ fontSize: 16, fontWeight: 800 }}>الشريحة {tier}</span>
                  <span style={{ color: "var(--muted)", fontSize: 13 }}>{rules.filter((rule) => rule.agent_tier === tier).length} سعر مسجل</span>
                  <span style={{ color: "var(--gold)", fontSize: 13 }}>عرض أسعار الشريحة</span>
                </button>
              ))}
            </div>
          )}
        </div>
        {showImport && <ImportFromCompanyModal targetCompanyId={companyId} companies={approvalCompanies} services={services} onClose={() => setShowImport(false)} onDone={async () => { setShowImport(false); await load(); }} />}
      </div>
    );
  }

  return (
    <div className="card" style={{ marginTop: 12, boxShadow: "none", border: "1px solid var(--border)" }}>
      <div className="card-header" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <div className="card-title" style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <Wallet size={16} strokeWidth={2.2} /> {selectedTier ? `أسعار الشريحة ${selectedTier}` : "ملف التسعير"}
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
          {tierPages && <button type="button" className="btn btn-outline" disabled={saving} onClick={() => tierPages.onSelectTier(undefined)}>العودة إلى الشرائح</button>}
          {perm.search && (
            <button
              type="button"
              className={`btn btn-outline${showLookup ? " active" : ""}`}
              onClick={() => setShowLookup((prev) => !prev)}
              title="بحث داخل ملف التسعير"
              style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
            >
              <Search size={14} strokeWidth={2} /> بحث سعر خدمة
            </button>
          )}
          {perm.create && !tierPages && (
            <button
              type="button"
              className="btn btn-outline"
              onClick={() => setShowImport(true)}
              disabled={!!draft || saving}
              title="استيراد ملف التسعير من شركة أخرى"
              style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
            >
              <Download size={14} strokeWidth={2} /> استيراد من شركة أخرى
            </button>
          )}
          {perm.create && (
            <button
              type="button"
              className="btn btn-gold"
              disabled={loading || !!draft || saving}
              onClick={startNew}
              title="إضافة سعر جديد"
              style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
            >
              <Plus size={14} strokeWidth={2.4} /> إضافة سعر
            </button>
          )}
        </div>
      </div>
      <div className="card-body">
        {showLookup && (
          <div style={{ marginBottom: 10, padding: 10, border: "1px solid var(--border)", borderRadius: 8, background: "var(--card)" }}>
            <PriceLookup
              mode="company"
              companyId={companyId}
              agentTier={selectedTier}
              rules={pageRules}
              onFilteredChange={setFilteredRules}
              onActiveChange={setFiltersActive}
              onFiltersChange={clearSavedRow}
              resetKey={resetKey}
              bare
            />
          </div>
        )}

        {filtersActive && (
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "6px 10px", marginBottom: 8, background: "color-mix(in srgb, var(--gold, #b8860b) 10%, transparent)", border: "1px solid var(--border)", borderRadius: 6, fontSize: 12 }}>
            <span>تم تطبيق فلترة على الأسعار ({filteredRules.length} / {pageRules.length})</span>
            <button type="button" className="action-btn" onClick={() => setResetKey((k) => k + 1)}>مسح الفلاتر</button>
          </div>
        )}

        {loading ? (
          <div style={{ textAlign: "center", padding: 16 }}>جاري التحميل...</div>
        ) : (
          <div ref={tableContainerRef} style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", minWidth: tableMinWidth, borderCollapse: "collapse", fontSize: 12 }}>
              <thead>
                <tr style={{ background: "var(--card)" }}>
                  <th style={{ padding: 6 }}>الخدمة</th>
                  <th style={{ padding: 6 }}>المغادرة</th>
                  <th style={{ padding: 6 }}>الوجهة</th>
                  <th style={{ padding: 6 }}>الطيران</th>
                  <th style={{ padding: 6 }}>جهة الموافقة</th>
                  <th style={{ padding: 6 }}>الحالة</th>
                  <th style={{ padding: 6 }}>نوع المسافر</th>
                  <th style={{ padding: 6 }}>سعر الشركة</th>
                  <th style={{ padding: 6 }}>الشريحة</th>
                  <th style={{ padding: 6 }}>نوع العمولة</th>
                  <th style={{ padding: 6 }}>قيمة الربح</th>
                  <th style={{ padding: 6 }}>سعر الوكيل</th>
                  <th style={{ padding: 6 }}>العملة</th>
                  <th style={{ padding: 6 }}>إجراءات</th>
                </tr>
              </thead>
              <tbody>
                {draft && !draft.id && renderDraftRow()}
                {(() => {
                  if (displayRules.length === 0) {
                    if (draft && !draft.id) return null;
                    return (
                      <tr><td colSpan={14} style={{ padding: 12, textAlign: "center", color: "var(--muted)" }}>
                        {pageRules.length === 0 ? (selectedTier ? "لا توجد أسعار لهذه الشريحة بعد" : "لا توجد قواعد تسعير بعد") : "هذه الخدمة لم تُسعّر من قبل حسب الخانات المختارة"}
                      </td></tr>
                    );
                  }
                  return displayRules.map((r) => draft?.id === r.id ? renderDraftRow() : (
                    <tr key={r.id} data-pricing-row-id={r.id} style={{ borderTop: "1px solid var(--border)" }}>
                      <td style={{ padding: 6, fontWeight: 700 }}>{r.service_type}</td>
                      <td style={{ padding: 6 }}>{r.departure_from || "—"}</td>
                      <td style={{ padding: 6 }}>{r.destination || "—"}</td>
                      <td style={{ padding: 6 }}>{r.airline || "—"}</td>
                      <td style={{ padding: 6 }}>{approvalCompanies.find((c) => c.id === r.approval_company_id)?.company_name || "—"}</td>
                      <td style={{ padding: 6 }}>{r.status || "—"}</td>
                      <td style={{ padding: 6 }}>{r.passenger_type || "—"}</td>
                      <td style={{ padding: 6 }}>{Number(r.company_price).toFixed(2)} {currencyShortLabel(r.currency)}</td>
                      <td style={{ padding: 6 }}>{r.agent_tier}</td>
                      <td style={{ padding: 6 }}>{r.commission_type === "fixed" ? "مبلغ" : "نسبة"}</td>
                      <td style={{ padding: 6 }}>{Number(r.commission_value).toFixed(2)}{r.commission_type === "fixed" ? ` ${currencyShortLabel(r.currency)}` : "%"}</td>
                      <td style={{ padding: 6, fontWeight: 700, color: "var(--gold, #b8860b)" }}>{Number(r.agent_price).toFixed(2)} {currencyShortLabel(r.currency)}</td>
                      <td style={{ padding: 6, fontWeight: 600 }}>{(r.currency || "EGP").toUpperCase()}</td>
                      <td style={{ padding: 6 }}>
                        <div style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
                          {perm.edit && (
                            <button
                              type="button"
                              className="action-btn icon-only"
                              disabled={!!draft || saving}
                              onClick={() => startEdit(r)}
                              title="تعديل"
                              aria-label="تعديل"
                              style={{ width: 28, height: 28, padding: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", borderRadius: 6 }}
                            >
                              <Pencil size={14} strokeWidth={2} />
                            </button>
                          )}
                          {perm.create && (
                            <button
                              type="button"
                              className="action-btn icon-only"
                              disabled={!!draft || saving}
                              onClick={() => duplicate(r)}
                              title="تكرار"
                              aria-label="تكرار"
                              style={{ width: 28, height: 28, padding: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", borderRadius: 6, color: "var(--green, #16a34a)" }}
                            >
                              <CopyPlus size={14} strokeWidth={2} />
                            </button>
                          )}
                          {perm.delete && (
                            <button
                              type="button"
                              className="action-btn icon-only"
                              disabled={!!draft || saving}
                              onClick={() => remove(r.id)}
                              title="حذف"
                              aria-label="حذف"
                              style={{ width: 28, height: 28, padding: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", borderRadius: 6, color: "var(--red, #dc2626)" }}
                            >
                              <Trash2 size={14} strokeWidth={2} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ));
                })()}
              </tbody>
            </table>
          </div>
        )}
      </div>


      {showImport && (
        <ImportFromCompanyModal
          targetCompanyId={companyId}
          companies={approvalCompanies}
          services={services}
          onClose={() => setShowImport(false)}
          onDone={async () => { setShowImport(false); await load(); }}
        />
      )}

    </div>
  );
}

type InlinePricingRowProps = {
  draft: Row;
  setDraft: (r: Row | null) => void;
  onCancel: () => void;
  
  onSave: () => void;
  saving: boolean;
  services: readonly string[];
  tiers: readonly string[];
  lockedTier?: string;
  departures: readonly string[];
  destinations: readonly string[];
  airlines: readonly string[];
  statuses: readonly string[];
  passengers: readonly string[];
  approvalCompanies: IssuingCompany[];
};

/** New and existing prices use the same fields, options and save controls. */
function InlinePricingRow(props: InlinePricingRowProps) {
  const { draft, setDraft, saving } = props;
  const upd = (patch: Partial<Row>) => setDraft({ ...draft, ...patch });
  const fieldStyle: CSSProperties = {
    width: "100%", height: 40, boxSizing: "border-box", padding: "0 10px",
    lineHeight: "24px", fontSize: 13, fontFamily: "inherit", textAlign: "center",
  };
  const nativeSelectStyle: CSSProperties = { ...fieldStyle, textAlignLast: "center", minWidth: 150 };
  const fieldWidths = { service_type: 200, departure_from: 190, destination: 160, airline: 160, status: 140, passenger_type: 170, agent_tier: 100 };
  const select = (field: "service_type" | "agent_tier" | "departure_from" | "destination" | "airline" | "status" | "passenger_type", options: readonly string[], required = false) => (
    <SearchableSelect
      value={draft[field] || ""}
      onChange={(v) => upd({ [field]: required ? v : v || null })}
      options={options}
      placeholder={draft[field] || "— اختر —"}
      disabled={saving}
      menuMinWidth={260}
      style={{ ...fieldStyle, minWidth: fieldWidths[field] }}
    />
  );
  const cellStyle = { padding: 6, verticalAlign: "middle" as const, textAlign: "center" as const };
  return (
    <tr aria-label={draft.id ? "تعديل سعر الخدمة" : "إضافة سعر الخدمة"} style={{ borderTop: "1px solid var(--border)", background: "color-mix(in srgb, var(--gold, #b8860b) 8%, var(--card))" }}>
      <td style={cellStyle}>{select("service_type", props.services, true)}</td>
      <td style={cellStyle}>{select("departure_from", props.departures)}</td>
      <td style={cellStyle}>{select("destination", props.destinations)}</td>
      <td style={cellStyle}>{select("airline", props.airlines)}</td>
      <td style={cellStyle}>
        <select aria-label="جهة الموافقة" disabled={saving} value={draft.approval_company_id || ""} onChange={(e) => upd({ approval_company_id: e.target.value || null })} style={{ ...nativeSelectStyle, minWidth: 190 }}>
          <option value="">—</option>
          {draft.approval_company_id && !findActiveCompany(props.approvalCompanies, draft.approval_company_id)
            && <option value={draft.approval_company_id} disabled>جهة موافقة سابقة</option>}
          {props.approvalCompanies.map((c) => <option key={c.id} value={c.id}>{c.company_name}</option>)}
        </select>
      </td>
      <td style={cellStyle}>{select("status", props.statuses)}</td>
      <td style={cellStyle}>{select("passenger_type", props.passengers)}</td>
      <td style={cellStyle}><NumberInput ariaLabel="سعر الشركة" disabled={saving} value={Number(draft.company_price) || 0} onChange={(n) => upd({ company_price: n })} min={0} style={{ ...fieldStyle, minWidth: 130 }} /></td>
      <td style={cellStyle}>{props.lockedTier ? <span aria-label="شريحة الوكيل">{props.lockedTier}</span> : select("agent_tier", props.tiers, true)}</td>
      <td style={cellStyle}>
        <select aria-label="نوع العمولة" disabled={saving} value={draft.commission_type} onChange={(e) => upd({ commission_type: e.target.value as Row["commission_type"] })} style={nativeSelectStyle}>
          <option value="percentage">نسبة %</option>
          <option value="fixed">مبلغ ثابت</option>
        </select>
      </td>
      <td style={cellStyle}><NumberInput ariaLabel="قيمة الربح" disabled={saving} value={Number(draft.commission_value) || 0} onChange={(n) => upd({ commission_value: n })} min={0} style={{ ...fieldStyle, minWidth: 120 }} /></td>
      <td style={{ ...cellStyle, fontWeight: 700, color: "var(--gold, #b8860b)", whiteSpace: "nowrap" }}>
        <output aria-label="سعر الوكيل المحسوب">{computeAgentPrice(draft).toFixed(2)} {currencyShortLabel(draft.currency)}</output>
      </td>
      <td style={cellStyle}>
        <select aria-label="العملة" disabled={saving} value={draft.currency || "EGP"} onChange={(e) => upd({ currency: e.target.value })} style={{ ...nativeSelectStyle, minWidth: 180 }}>
          {PRICING_CURRENCIES.map((c) => <option key={c} value={c}>{CURRENCY_LABEL[c] || c}</option>)}
        </select>
      </td>
      <td style={cellStyle}>
        <div style={{ display: "flex", gap: 4, whiteSpace: "nowrap" }}>
          <button type="button" className="btn btn-gold" disabled={saving} onClick={props.onSave} aria-label={draft.id ? "حفظ تعديل السعر" : "حفظ السعر الجديد"} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}><Check size={14} />{saving ? "جاري الحفظ..." : "حفظ"}</button>
          <button type="button" className="btn btn-outline" disabled={saving} onClick={props.onCancel} aria-label={draft.id ? "إلغاء تعديل السعر" : "إلغاء إضافة السعر"} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}><X size={14} />إلغاء</button>
        </div>
      </td>
    </tr>
  );
}

function ImportFromCompanyModal(props: {
  targetCompanyId: string;
  companies: IssuingCompany[];
  services: readonly string[];
  onClose: () => void;
  onDone: () => void;
}) {
  const [sourceId, setSourceId] = useState("");
  const [service, setService] = useState<string>(""); // empty = all
  const [mode, setMode] = useState<"merge" | "replace">("merge");
  const [busy, setBusy] = useState(false);

  const run = async () => {
    if (!findActiveCompany(props.companies, sourceId)) return toast.error(ACTIVE_COMPANY_REQUIRED);
    setBusy(true);
    try {
      if (mode === "replace" && !(await confirmDialog(
        "سيتم استبدال أسعار الشركة المستهدفة للخدمات المحددة. هل تريد المتابعة؟",
        { confirmLabel: "استبدال", cancelLabel: "إلغاء" },
      ))) return;
      const { data, error } = await supabase.rpc("copy_company_pricing_rules_atomic" as any, {
        p_source_company_id: sourceId, p_target_company_id: props.targetCompanyId,
        p_service_type: service || null, p_replace: mode === "replace",
      } as any);
      if (error) throw error;
      const result = data as unknown as { inserted: number; skipped: number };
      toast.success(`تم استيراد ${result.inserted} سعر${result.skipped ? ` — تم تجاوز ${result.skipped} سعر موجود بنفس العوامل؛ عدّله من ملف التسعير عند الحاجة` : ""}`);
      props.onDone();
    } catch (e: any) {
      toast.error(e?.message || "فشل الاستيراد");
    } finally { setBusy(false); }
  };

  return (
    <div onClick={props.onClose} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 10020, padding: 16 }}>
      <div onClick={(e) => e.stopPropagation()} className="card" style={{ width: "100%", maxWidth: 520, margin: 0 }}>
        <div className="card-header"><div className="card-title">📥 استيراد ملف تسعير من شركة أخرى</div></div>
        <div className="form-grid">
          <div className="form-group" style={{ gridColumn: "1 / -1" }}><label>الشركة المصدر</label>
            <select value={sourceId} onChange={(e) => setSourceId(e.target.value)}>
              <option value="">— اختر شركة —</option>
              {props.companies.map((c) => <option key={c.id} value={c.id}>{c.company_name}</option>)}
            </select>
          </div>
          <div className="form-group" style={{ gridColumn: "1 / -1" }}><label>الخدمة (اتركها فارغة لاستيراد جميع الخدمات)</label>
            <select value={service} onChange={(e) => setService(e.target.value)}>
              <option value="">جميع الخدمات</option>
              {props.services.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
          <div className="form-group" style={{ gridColumn: "1 / -1" }}><label>الوضع</label>
            <div style={{ display: "flex", gap: 12 }}>
              <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <input type="radio" checked={mode === "merge"} onChange={() => setMode("merge")} /> دمج (إضافة الأسعار الجديدة فقط)
              </label>
              <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <input type="radio" checked={mode === "replace"} onChange={() => setMode("replace")} /> استبدال الأسعار المحددة
              </label>
            </div>
          </div>
        </div>
        <div className="form-footer" style={{ display: "flex", gap: 8, justifyContent: "flex-end", padding: 12 }}>
          <button type="button" className="action-btn" onClick={props.onClose} disabled={busy}>إلغاء</button>
          <button type="button" className="btn btn-gold" onClick={run} disabled={busy}>{busy ? "جاري..." : "تنفيذ الاستيراد"}</button>
        </div>
      </div>
    </div>
  );
}
