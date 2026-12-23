import { useEffect, useMemo, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "sonner";
import { useLive, useDropdownOptions, type Agent, type Merchant, type IssuingCompany } from "@/lib/db";
import { SearchableSelect } from "@/components/inputs/SearchableSelect";
import { NumberInput } from "@/components/inputs/NumberInput";
import { DateInput } from "@/components/inputs/DateInput";
import { usePersistentState } from "@/hooks/usePersistentState";
import { ACTIVE_AGENT_REQUIRED, ACTIVE_COMPANY_REQUIRED, ACTIVE_MERCHANT_REQUIRED, activeAgentOptions, activeCompanyOptions, activeOptions, findActive, findActiveAgent, findActiveCompany } from "@/lib/activeFilter";
import { postMovement } from "@/lib/financialEngine";
import { confirmFinancialOperation, financialConfirmationToastId, financialOperationFingerprint, getOrCreateFinancialOperationId, FINANCIAL_CONFIRMING_MESSAGE, FINANCIAL_SUCCESS_MESSAGE, isLikelyNetworkError } from "@/lib/financialIdempotency";
import { logCreate } from "@/lib/financialAudit";
import { resolveCompanyCashBoxForSplit } from "@/lib/balanceGuard";
import { postAgentCompanyDirectTransfer } from "@/lib/agentCompanyDirectTransfer";
import { usePerm } from "@/hooks/usePerm";
import { DIRECT_TRANSFER_PAYMENT_METHODS, isDirectTransferPaymentMethod } from "@/lib/directTransferPaymentMethod";

type CashBox = { id: string; name: string; currency: string; balance: number; is_active: boolean };

type Currency = "EGP" | "USD" | "LYD";
type Source = "company" | "merchant" | "issuing_company";

type SplitRow = {
  uid: string;
  source: Source;
  currency: Currency;
  merchant_id: string;
  issuing_company_id: string;
  method: string; // chosen label key from method dropdown
  amount: string;
};

const CURRENCY_OPTIONS: { value: Currency; label: string }[] = [
  { value: "EGP", label: "جنيه مصري" },
  { value: "USD", label: "دولار" },
  { value: "LYD", label: "دينار ليبي" },
];

// Company method keys
const COMPANY_METHODS = [
  { key: "company_cash", label: "نقدي الشركة" },
  { key: "company_instapay", label: "إنستا الشركة" },
];

const newRow = (): SplitRow => ({
  uid: Math.random().toString(36).slice(2),
  source: "company",
  currency: "EGP",
  merchant_id: "",
  issuing_company_id: "",
  method: "company_cash",
  amount: "",
});

export function AgentPaymentForm({
  agents,
  merchants,
  lockedAgentId,
  onDone,
}: {
  agents: Agent[];
  merchants: Merchant[];
  lockedAgentId?: string;
  onDone: () => void;
}) {
  const { rows: cashBoxes } = useLive<CashBox>("cash_boxes");
  const { rows: issuingCompanies } = useLive<IssuingCompany>("issuing_companies");
  const companyPerm = usePerm("companies");
  const SERVICE_TYPES = useDropdownOptions("service_type");
  const DESTINATIONS = useDropdownOptions("destination");

  const draftKey = `draft:agent-payment:${lockedAgentId || "new"}`;
  const [form, setForm, clearForm] = usePersistentState(`${draftKey}:form`, {
    agent_id: lockedAgentId || "",
    date: new Date().toISOString().slice(0, 10),
    service_type: "",
    destination: "",
    count: "0",
    price: "",
    note: "",
    statement: "",
  });

  const [splits, setSplits, clearSplits] = usePersistentState<SplitRow[]>(`${draftKey}:splits`, [newRow()]);
  const [saving, setSaving] = useState(false);
  const resetDraft = () => { clearForm(); clearSplits(); };

  useEffect(() => {
    if (lockedAgentId) setForm((p) => ({ ...p, agent_id: lockedAgentId }));
  }, [lockedAgentId]);

  const set = (k: string, v: string) => setForm((p) => ({ ...p, [k]: v }));
  const tripValueNum = (Number(form.count) || 0) * (Number(form.price) || 0);

  const updateSplit = (uid: string, patch: Partial<SplitRow>) =>
    setSplits((rows) => rows.map((r) => (r.uid === uid ? { ...r, ...patch } : r)));
  const removeSplit = (uid: string) =>
    setSplits((rows) => (rows.length === 1 ? rows : rows.filter((r) => r.uid !== uid)));
  const addSplit = () => setSplits((rows) => [...rows, newRow()]);

  const methodsForSplit = (row: SplitRow): { key: string; label: string }[] => {
    if (row.source === "company") return COMPANY_METHODS;
    if (row.source === "issuing_company") return DIRECT_TRANSFER_PAYMENT_METHODS;
    const m = findActive(merchants, row.merchant_id);
    if (!m) return [];
    const opts: { key: string; label: string }[] = [];
    if (m.supports_instapay) opts.push({ key: "merchant_instapay", label: "انستا" });
    if (m.supports_cash_wallet) opts.push({ key: "merchant_wallet", label: "فودافون كاش" });
    if (m.supports_physical_cash) opts.push({ key: "merchant_physical", label: "نقدي" });
    return opts;
  };

  const splitBreakdown = (r: SplitRow) => {
    const gross = Number(r.amount) || 0;
    const hasCommission = r.method === "merchant_wallet";
    const rate = hasCommission ? 1 : 0;
    const commission = hasCommission ? Math.round(gross * 0.01) : 0;
    const net = gross - commission;
    return { gross, rate, commission, net, hasCommission };
  };

  const totalGross = useMemo(
    () => splits.reduce((s, r) => s + (Number(r.amount) || 0), 0),
    [splits],
  );
  const totalNet = useMemo(
    () => splits.reduce((s, r) => s + splitBreakdown(r).net, 0),
    [splits],
  );

  const save = async () => {
    if (!findActiveAgent(agents, form.agent_id)) return toast.error(ACTIVE_AGENT_REQUIRED);
    if (!form.date) return toast.error("التاريخ مطلوب");

    const validSplits = splits.filter((r) => Number(r.amount) > 0);
    if (validSplits.length === 0) return toast.error("أضف وسيلة دفع واحدة على الأقل بمبلغ");

    for (const r of validSplits) {
      if (!r.currency) return toast.error("يجب اختيار العملة");
      if (r.source === "merchant" && !findActive(merchants, r.merchant_id)) return toast.error(ACTIVE_MERCHANT_REQUIRED);
      if (r.source === "issuing_company" && !findActiveCompany(issuingCompanies, r.issuing_company_id)) {
        return toast.error(ACTIVE_COMPANY_REQUIRED);
      }
      if (!r.method) return toast.error("اختر وسيلة الدفع لكل سطر");
      const allowed = methodsForSplit(r).map((m) => m.key);
      if (!allowed.includes(r.method)) return toast.error("وسيلة الدفع غير مفعلة لهذا التاجر");
    }
    const selectedCurrency = validSplits[0]?.currency;
    if (!selectedCurrency) return toast.error("يجب اختيار العملة");
    if (validSplits.some((r) => r.currency !== selectedCurrency)) {
      return toast.error("لا يمكن حفظ دفعة واحدة بأكثر من عملة؛ أضف دفعة منفصلة لكل عملة");
    }

    const directRows = validSplits.filter((r) => r.source === "issuing_company");
    if (directRows.length > 0) {
      if (directRows.length !== 1 || validSplits.length !== 1) {
        return toast.error("الدفع المباشر للشركة الصادرة يجب أن يكون في حركة مستقلة بدون خلطه بخزنة الشركة أو التاجر");
      }
      if (tripValueNum > 0) {
        return toast.error("الدفع المباشر للشركة الصادرة تسوية مالية فقط؛ اترك العدد والسعر فارغين");
      }
      const direct = directRows[0];
      if (!isDirectTransferPaymentMethod(direct.method)) return toast.error("اختر وسيلة الدفع للتحويل المباشر");
      const amount = Number(direct.amount) || 0;
      const fingerprint = financialOperationFingerprint({
        type: "agent_company_direct",
        companyId: direct.issuing_company_id,
        agentId: form.agent_id,
        date: form.date,
        currency: selectedCurrency,
        amount,
        paymentMethod: direct.method,
        destination: form.destination || null,
        serviceType: form.service_type || null,
        statement: form.statement.trim() || null,
        note: form.note.trim() || null,
      });
      const operationId = getOrCreateFinancialOperationId("agent-company-direct", fingerprint);
      const toastId = financialConfirmationToastId(operationId);
      setSaving(true);
      toast.loading(FINANCIAL_CONFIRMING_MESSAGE, { id: toastId });

      const directRes = await postAgentCompanyDirectTransfer({
        operationId,
        fingerprint,
        companyId: direct.issuing_company_id,
        agentId: form.agent_id,
        date: form.date,
        currency: selectedCurrency,
        amount,
        paymentMethod: direct.method,
        destination: form.destination || null,
        serviceType: form.service_type || null,
        statement: form.statement.trim() || null,
        note: form.note.trim() || null,
      });
      if (!directRes.ok) {
        setSaving(false);
        toast.error(
          isLikelyNetworkError(directRes.error)
            ? "تعذر تأكيد العملية الآن بسبب الاتصال. أعد المحاولة بنفس البيانات."
            : (directRes.error || "تعذر حفظ التحويل المباشر"),
          { id: toastId },
        );
        return;
      }

      try { await logCreate("company_transactions", directRes.companyTransactionId, directRes.companyRow, "دفع مباشر من وكيل"); } catch { /* non-blocking audit */ }
      try { await logCreate("transactions", directRes.agentTransactionId, directRes.agentRow, "دفع مباشر للشركة"); } catch { /* non-blocking audit */ }

      confirmFinancialOperation(operationId);
      setSaving(false);
      toast.success(FINANCIAL_SUCCESS_MESSAGE, { id: toastId });
      resetDraft();
      onDone();
      return;
    }

    // Company-funded rows must resolve to a real company cash box BEFORE any
    // parent financial record is created. Never allow an orphan treasury split.
    for (const r of validSplits) {
      if (r.source !== "company") continue;
      const box = resolveCompanyCashBoxForSplit(cashBoxes, r.currency, r.method);
      if (!box) return toast.error(`لا توجد خزنة شركة مطابقة لوسيلة الدفع المختارة بعملة ${r.currency}`);
    }

    // Aggregate amounts onto the transaction record (used by ledger)
    let instapay = 0, cash = 0, merchantWalletGross = 0, merchantWalletNet = 0, merchantPhysical = 0;
    for (const r of validSplits) {
      const a = Number(r.amount) || 0;
      const b = splitBreakdown(r);
      if (r.method === "company_instapay" || r.method === "merchant_instapay") instapay += a;
      else if (r.method === "company_cash") cash += a;
      else if (r.method === "merchant_wallet") { merchantWalletGross += b.gross; merchantWalletNet += b.net; }
      else if (r.method === "merchant_physical") merchantPhysical += a;
    }

    const firstMerchant = validSplits.find((r) => r.source === "merchant")?.merchant_id || null;
    const firstMethodKey = validSplits[0].method;
    const firstMethodLabel =
      firstMethodKey === "company_instapay" ? "إنستاباي"
        : firstMethodKey === "company_cash" ? "نقدي"
        : firstMethodKey === "merchant_instapay" ? "إنستاباي"
        : firstMethodKey === "merchant_wallet" ? "تاجر الكاش"
        : "كاش نقدي تاجر";

    const payload: any = {
      agent_id: form.agent_id,
      date: form.date,
      destination: form.destination || null,
      service_type: form.service_type || null,
      count: Number(form.count) || 0,
      price: Number(form.price) || 0,
      payment_method: firstMethodLabel,
      instapay_amount: instapay,
      cash_amount: cash,
      merchant_cash_amount: merchantWalletGross,
      merchant_cash_net_amount: merchantWalletNet,
      merchant_cash_physical_amount: merchantPhysical,
      arabic_tourism_cash_amount: 0,
      arabic_tourism_cash_net_amount: 0,
      mobile_cash_amount: 0,
      mobile_cash_net_amount: 0,
      total_paid: totalNet,
      paid: totalNet,
      currency: selectedCurrency,
      merchant_id: firstMerchant,
      // لا نستخدم أي fallback نصي — يبقى فارغاً إن لم يكتب المستخدم شيئاً
      note: form.note.trim() ? form.note.trim() : null,
      statement: form.statement.trim() ? form.statement.trim() : null,
      source_service_type: "payment",
    };


    const engineSplits = validSplits.map((r) => {
      const b = splitBreakdown(r);
      let methodLabel = "نقدي";
      let cashBoxId: string | null = null;
      if (r.method === "company_instapay") {
        methodLabel = "إنستاباي";
        cashBoxId = resolveCompanyCashBoxForSplit(cashBoxes, r.currency, r.method)?.id || null;
      } else if (r.method === "company_cash") {
        methodLabel = "نقدي";
        cashBoxId = resolveCompanyCashBoxForSplit(cashBoxes, r.currency, r.method)?.id || null;
      } else if (r.method === "merchant_instapay") methodLabel = "انستا";
      else if (r.method === "merchant_wallet") methodLabel = "فودافون كاش";
      else if (r.method === "merchant_physical") methodLabel = "نقدي";
      return {
        method: methodLabel,
        currency: r.currency,
        cashBoxId,
        requiresCashBox: r.source === "company",
        amount: b.net,
        direction: "in" as const,
        grossAmount: b.gross,
        commissionRate: b.rate,
        commissionAmount: b.commission,
        netAmount: b.net,
        exchangeRate: 1,
        egpEquivalent: r.currency === "EGP" ? b.net : 0,
      };
    });

    const operationFingerprint = financialOperationFingerprint({
      agentId: form.agent_id,
      date: form.date,
      destination: form.destination || null,
      serviceType: form.service_type || null,
      count: Number(form.count) || 0,
      price: Number(form.price) || 0,
      splits: validSplits.map((r) => ({
        source: r.source,
        currency: r.currency,
        merchantId: r.merchant_id || null,
        method: r.method,
        amount: Number(r.amount) || 0,
      })),
    });
    const operationId = getOrCreateFinancialOperationId("agent-payment", operationFingerprint);
    const confirmationToastId = `financial:${operationId}`;

    setSaving(true);
    toast.loading("جارٍ تأكيد العملية...", { id: confirmationToastId });

    const engineRes = await postMovement({
      partyType: "agent",
      partyId: form.agent_id,
      kind: "receipt",
      date: form.date,
      note: form.note.trim() ? form.note.trim() : undefined,
      statement: form.statement.trim() ? form.statement.trim() : undefined,
      splits: engineSplits,
      operationId,
      atomicFingerprint: operationFingerprint,
      atomicParent: {
        table: "transactions",
        id: operationId,
        payload,
      },
    });

    if (!engineRes.ok) {
      setSaving(false);
      toast.error(
        isLikelyNetworkError(engineRes.error)
          ? "تعذر تأكيد العملية الآن بسبب الاتصال. أعد المحاولة بنفس البيانات."
          : (engineRes.error || "تعذر تحديث الأرصدة"),
        { id: confirmationToastId },
      );
      return;
    }

    // The parent and every payment split committed in the SAME PostgreSQL
    // transaction. No cleanup/rollback request is needed on the client.
    const txnRow = { id: engineRes.transactionId || operationId };

    try {
      await logCreate("transactions", txnRow.id, { ...payload, id: txnRow.id }, "دفعة وكيل");
    } catch { /* audit logging must not turn a confirmed financial write into a failed UI state */ }



    try {
      const { data: u } = await supabase.auth.getUser();
      await supabase.from("activity_logs").insert({
        user_id: u.user?.id ?? null,
        user_email: u.user?.email ?? null,
        action: "agent_payment_added",
        entity: "transactions",
        details: { agent_id: form.agent_id, gross: totalGross, net: totalNet, splits: validSplits.length, date: form.date },
      });
    } catch { /* ignore */ }


    confirmFinancialOperation(operationId);
    setSaving(false);
    toast.success("تم تسجيل العملية وتحديث الأرصدة بنجاح", { id: confirmationToastId });
    resetDraft();
    onDone();
  };

  return (
    <div className="card">
      <div className="card-header"><div className="card-title">💳 إضافة دفعة من الوكيل</div></div>
      <div className="form-grid">
        <div className="form-group"><label>الوكيل *</label>
          <SearchableSelect
            value={form.agent_id}
            onChange={(v) => set("agent_id", v)}
            options={activeAgentOptions(agents)}
            disabled={!!lockedAgentId}
            placeholder="اختر..."
          />
        </div>
        <div className="form-group"><label>التاريخ *</label>
          <DateInput value={form.date} onChange={(iso) => set("date", iso)} defaultToday />
        </div>
        <div className="form-group"><label>نوع الخدمة (اختياري)</label>
          <SearchableSelect value={form.service_type} onChange={(v) => set("service_type", v)} options={SERVICE_TYPES as unknown as string[]} placeholder="— بدون خدمة —" />
        </div>
        <div className="form-group"><label>وجهة السفر (اختياري)</label>
          <SearchableSelect value={form.destination} onChange={(v) => set("destination", v)} options={DESTINATIONS as unknown as string[]} />
        </div>
        <div className="form-group"><label>العدد (اختياري)</label>
          <NumberInput value={Number(form.count) || 0} onChange={(n) => set("count", n === 0 ? "" : String(n))} min={0} />
        </div>
        <div className="form-group"><label>السعر (اختياري)</label>
          <NumberInput value={Number(form.price) || 0} onChange={(n) => set("price", n === 0 ? "" : String(n))} min={0} />
        </div>
        <div className="form-group"><label>قيمة الرحلة (محسوبة)</label>
          <input type="number" value={tripValueNum || ""} disabled readOnly />
        </div>
        <div className="form-group full"><label>البيان</label>
          <input value={form.statement} onChange={(e) => set("statement", e.target.value)} placeholder="" />
        </div>
        <div className="form-group full"><label>ملاحظات</label>
          <input value={form.note} onChange={(e) => set("note", e.target.value)} placeholder="" />
        </div>

      </div>

      <div className="card-header" style={{ marginTop: 8 }}>
        <div className="card-title">وسيلة الدفع</div>
        <button type="button" className="btn btn-sm" onClick={addSplit}>+ إضافة سطر</button>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: 8 }}>
        {splits.map((row) => {
          const methods = methodsForSplit(row);
          const b = splitBreakdown(row);
          return (
            <div key={row.uid} className="form-grid" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 8 }}>
              <div className="form-group"><label>جهة التحصيل</label>
                <SearchableSelect
                  value={row.source}
                  onChange={(v) => updateSplit(row.uid, { source: v as Source, merchant_id: "", issuing_company_id: "", method: v === "company" ? "company_cash" : "" })}
                  options={[{ value: "company", label: "الشركة" }, { value: "merchant", label: "تاجر" }, ...(companyPerm.create ? [{ value: "issuing_company", label: "شركة صادرة" }] : [])]}
                  allowClear={false}
                />
              </div>
              <div className="form-group"><label>العملة</label>
                <SearchableSelect
                  value={row.currency}
                  onChange={(v) => updateSplit(row.uid, { currency: v as Currency })}
                  options={CURRENCY_OPTIONS.map((c) => ({ value: c.value, label: c.label }))}
                  allowClear={false}
                />
              </div>
              {row.source === "merchant" && (
                <div className="form-group"><label>التاجر</label>
                  <SearchableSelect
                    value={row.merchant_id}
                    onChange={(v) => updateSplit(row.uid, { merchant_id: v, method: "" })}
                    options={activeOptions(merchants, (m) => m.merchant_name)}
                    placeholder="اختر..."
                  />
                </div>
              )}
              {row.source === "issuing_company" && (
                <div className="form-group"><label>الشركة الصادرة</label>
                  <SearchableSelect
                    value={row.issuing_company_id}
                    onChange={(v) => updateSplit(row.uid, { issuing_company_id: v })}
                    options={activeCompanyOptions(issuingCompanies)}
                    placeholder="اختر..."
                  />
                </div>
              )}
              <div className="form-group"><label>وسيلة الدفع</label>
                <SearchableSelect
                  value={row.method}
                  onChange={(v) => updateSplit(row.uid, { method: v })}
                  options={methods.map((m) => ({ value: m.key, label: m.label }))}
                  placeholder="اختر..."
                />
              </div>
              <div className="form-group"><label>{b.hasCommission ? "المبلغ المستلم من الوكيل" : "المبلغ"}</label>
                <NumberInput value={Number(row.amount) || 0} onChange={(n) => updateSplit(row.uid, { amount: n === 0 ? "" : String(n) })} min={0} />
              </div>
              {b.hasCommission && (
                <>
                  <div className="form-group"><label>عمولة تاجر الكاش 1%</label>
                    <input type="number" value={b.commission || ""} disabled readOnly />
                  </div>
                  <div className="form-group"><label>الصافي المخصوم من الوكيل</label>
                    <input type="number" value={b.net || ""} disabled readOnly style={{ fontWeight: 700, color: "var(--green)" }} />
                  </div>
                </>
              )}
              <div className="form-group" style={{ alignSelf: "end" }}>
                <button type="button" className="btn btn-sm btn-danger" onClick={() => removeSplit(row.uid)} disabled={splits.length === 1}>حذف</button>
              </div>
            </div>
          );
        })}
      </div>

      <div className="form-footer" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <div style={{ fontWeight: 700 }}>
          الصافي المخصوم من الوكيل: {totalNet.toLocaleString()}
          {totalGross !== totalNet && (
            <span style={{ fontWeight: 400, marginInlineStart: 12, color: "var(--muted)" }}>
              (المستلم: {totalGross.toLocaleString()} − عمولة تاجر الكاش: {(totalGross - totalNet).toLocaleString()})
            </span>
          )}
        </div>
        <button data-confirm-save="تأكيد حفظ الدفعة" className="btn btn-gold" onClick={save} disabled={saving}>💾 حفظ الدفعة</button>
      </div>
    </div>
  );
}
