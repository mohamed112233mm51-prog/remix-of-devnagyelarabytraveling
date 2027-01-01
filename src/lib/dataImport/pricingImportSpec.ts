import type { ImportSpec, FieldSpec } from "./specs.ts";
import { pricingRuleKey, pricingValueKey, PRICING_CURRENCIES } from "../pricingRuleKey.ts";
import { normalizeImportText } from "./validate.ts";

export const PRICING_IMPORT_ID = "company_pricing_rules";

export const PRICING_OPTION_CATEGORIES = {
  service_type: "service_type",
  agent_tier: "agent_tier",
  departure_from: "departure_from",
  destination: "destination",
  airline: "airline",
  status: "submission_status",
  passenger_type: "passenger_type",
} as const;

export type PricingOptions = Record<keyof typeof PRICING_OPTION_CATEGORIES, string[]>;
export type PricingCompany = { id: string; company_name: string; status: string | null };

const field = (key: string, label: string, synonyms: string[], required = false): FieldSpec =>
  ({ key, label, synonyms, type: "string", required, strict: true, enum: [] });

export const pricingImportSpec: ImportSpec = {
  id: PRICING_IMPORT_ID,
  label: "تسعير الخدمات",
  table: PRICING_IMPORT_ID,
  createMissingLookups: false,
  exactHeaders: true,
  fields: [
    { key: "company", label: "اسم الشركة الصادرة", type: "lookup", lookup: "company", dbColumn: "company_id", required: true, strict: true, synonyms: ["الشركة الصادرة", "اسم الشركة", "الشركة", "Company", "company_id"] },
    field("service_type", "نوع الخدمة", ["الخدمة", "Service"], true),
    field("agent_tier", "شريحة الوكيل", ["الشريحة", "Agent Tier"], true),
    field("departure_from", "جهة المغادرة", ["المطار", "المنفذ", "Departure"]),
    field("destination", "الوجهة", ["وجهة السفر", "Destination"]),
    field("airline", "شركة الطيران", ["الطيران", "Airline"]),
    { key: "approval_company", label: "جهة الموافقة", type: "lookup", lookup: "company", dbColumn: "approval_company_id", strict: true, synonyms: ["شركة الموافقة", "Approval Company", "approval_company_id"] },
    field("status", "حالة الموافقة", ["الحالة", "Status"]),
    field("passenger_type", "نوع المسافر", ["فئة المسافر", "Passenger Type"]),
    { key: "company_price", label: "سعر الشركة", type: "number", required: true, strict: true, synonyms: ["سعر التكلفة", "Company Price", "Cost"] },
    { ...field("commission_type", "نوع العمولة", ["Commission Type"]), default: "percentage", enum: ["percentage", "fixed"], valueAliases: { "نسبة": "percentage", "نسبة %": "percentage", "نسبة مئوية": "percentage", "مبلغ": "fixed", "مبلغ ثابت": "fixed" } },
    { key: "commission_value", label: "قيمة العمولة", type: "number", strict: true, default: 0, synonyms: ["قيمة الربح", "العمولة", "Commission Value"] },
    { ...field("currency", "العملة", ["Currency"]), default: "EGP", enum: [...PRICING_CURRENCIES], valueAliases: { "جنيه مصري": "EGP", "جنيه": "EGP", "ج.م": "EGP", "دولار أمريكي": "USD", "دولار": "USD", "دينار ليبي": "LYD", "دينار": "LYD" } },
  ],
  transformRow: row => {
    if (row.approval_company_id && row.approval_company_id === row.company_id) {
      throw new Error("جهة الموافقة يجب أن تكون شركة أخرى نشطة.");
    }
    return row; // agent_price is always calculated by trg_cpr_calc, never imported.
  },
  dedupeKey: pricingRuleKey,
  dedupeValueKey: pricingValueKey,
};

export function withPricingImportOptions(spec: ImportSpec, options: PricingOptions): ImportSpec {
  if (spec.id !== PRICING_IMPORT_ID) return spec;
  return {
    ...spec,
    fields: spec.fields.map(f => Object.hasOwn(PRICING_OPTION_CATEGORIES, f.key)
      ? { ...f, enum: options[f.key as keyof PricingOptions] }
      : f),
  };
}

// Existing active companies only. Ambiguous normalised names are not guessed.
export function pricingCompanyLookup(companies: PricingCompany[]): Map<string, string> {
  const map = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const company of companies) {
    if (company.status !== "نشط") continue;
    const name = normalizeImportText(company.company_name);
    if (!name) continue;
    if (map.has(name) && map.get(name) !== company.id) ambiguous.add(name);
    else map.set(name, company.id);
  }
  for (const name of ambiguous) map.delete(name);
  return map;
}
