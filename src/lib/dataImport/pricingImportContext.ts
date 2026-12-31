import { supabase } from "@/integrations/supabase/client";
import { sanitizeDropdownOptions, type DropdownCategory } from "@/lib/db";
import { PRICING_MATCH_FIELDS, pricingRuleKey } from "../pricingRuleKey";
import { PRICING_OPTION_CATEGORIES, pricingCompanyLookup, type PricingCompany, type PricingOptions } from "./pricingImportSpec";

const PAGE = 500;

async function allRows(table: string, columns: string): Promise<any[]> {
  const rows: any[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await (supabase.from(table as any) as any)
      .select(columns).order("id", { ascending: true }).range(offset, offset + PAGE - 1);
    if (error || !Array.isArray(data)) throw new Error(error?.message || "تعذر تحميل بيانات التسعير");
    rows.push(...data);
    if (data.length < PAGE) return rows;
  }
}

export async function loadPricingImportContext() {
  const [companies, dropdowns, existing] = await Promise.all([
    allRows("issuing_companies", "id,company_name,status") as Promise<PricingCompany[]>,
    allRows("system_dropdown_options", "id,category,value,is_active"),
    allRows("company_pricing_rules", ["id", ...PRICING_MATCH_FIELDS].join(",")),
  ]);
  const options = Object.fromEntries(Object.entries(PRICING_OPTION_CATEGORIES).map(([field, category]) =>
    [field, sanitizeDropdownOptions(dropdowns, category as DropdownCategory)])) as PricingOptions;
  if (!options.service_type.length || !options.agent_tier.length) {
    throw new Error("يجب إعداد أنواع الخدمات وشرائح الوكلاء النشطة قبل استيراد الأسعار.");
  }
  return {
    options,
    companies: companies.filter(company => company.status === "نشط"),
    companyLookup: pricingCompanyLookup(companies),
    existingKeys: new Set(existing.map(pricingRuleKey)),
  };
}
export type PricingImportContext = Awaited<ReturnType<typeof loadPricingImportContext>>;
