export const PRICING_CURRENCIES = ["EGP", "USD", "LYD"] as const;

// Pricing identity follows the factors used by the existing company pricing
// editor and execution lookup. Currency/price/commission are NOT match factors.
export const PRICING_MATCH_FIELDS = [
  "company_id", "service_type", "agent_tier", "departure_from", "destination",
  "airline", "approval_company_id", "status", "passenger_type",
] as const;

export function pricingRuleKey(row: Record<string, any>): string {
  // Null and empty both represent an unrestricted factor in resolveAgentPrice.
  return JSON.stringify(PRICING_MATCH_FIELDS.map(field => row[field] == null || row[field] === "" ? null : String(row[field])));
}

/** Price content is not identity: used only to explain divergent duplicates. */
export function pricingValueKey(row: Record<string, any>): string {
  return JSON.stringify([
    Number(row.company_price ?? 0), row.commission_type ?? "percentage",
    Number(row.commission_value ?? 0), String(row.currency || "EGP").toUpperCase(),
  ]);
}

export const PRICING_UNIQUE_INDEX = "company_pricing_rules_unique_factors";
export function isPricingDuplicateError(error: any): boolean {
  return error?.code === "23505" && String(error?.message || "").includes(PRICING_UNIQUE_INDEX);
}
