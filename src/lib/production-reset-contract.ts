// Read-only mirror of the explicit scope in the database migration. One DB RPC
// owns all deletion/reset operations and verifies them before it commits.
export const RESET_OPERATIONAL_TABLES = [
  "payment_splits", "expense_deductions", "merchant_cash_collections",
  "investor_transactions", "currency_supplier_transactions", "usd_treasury_transactions",
  "company_transactions", "transactions", "expenses", "executions", "submissions",
  "import_batches", "activity_logs", "financial_operation_requests", "financial_audit_log",
] as const;
export const RESET_CORE_TABLES = [
  "company_pricing_rules", "agents", "issuing_companies", "merchants", "currency_suppliers", "investors",
] as const;
export const RESET_WIPE_TABLES = [...RESET_OPERATIONAL_TABLES, ...RESET_CORE_TABLES] as const;
export const RESET_PRESERVED_TABLES = [
  "profiles", "user_roles", "app_settings", "system_dropdown_options", "backup_logs", "cash_boxes",
] as const;

export function requireResetProof(value: unknown, wipeCoreEntities: boolean) {
  const result = value as {
    success?: boolean; wipeCoreEntities?: boolean; remainingTotal?: number;
    remaining?: Record<string, number>; deleted?: Record<string, number>;
    before?: Record<string, number>; preserved?: Record<string, number>;
    resetCounts?: Record<string, number>; adminStillPresent?: boolean;
    totalDeleted?: number; computed?: { cashBoxBalancesZero?: boolean; openingBalancesZero?: boolean };
  } | null;
  const targets = wipeCoreEntities ? RESET_WIPE_TABLES : RESET_OPERATIONAL_TABLES;
  const preserved = wipeCoreEntities ? RESET_PRESERVED_TABLES : [...RESET_PRESERVED_TABLES, ...RESET_CORE_TABLES];
  if (!result || result.success !== true || result.wipeCoreEntities !== wipeCoreEntities
    || result.remainingTotal !== 0 || result.adminStillPresent !== true
    || !result.computed?.cashBoxBalancesZero || !result.computed?.openingBalancesZero
    || targets.some((t) => result.remaining?.[t] !== 0 || !Number.isSafeInteger(result.deleted?.[t]) || result.deleted?.[t] !== result.before?.[t])
    || preserved.some((t) => !Number.isSafeInteger(result.preserved?.[t]) || result.preserved?.[t] !== result.before?.[t])
    || result.totalDeleted !== Object.values(result.deleted ?? {}).reduce((sum, n) => sum + n, 0)
    || !Number.isSafeInteger(result.resetCounts?.cash_boxes_reset)) {
    throw new Error("فشل التحقق من نطاق ونتيجة التهيئة الذرّية");
  }
  return {
    summary: result.deleted!,
    totalDeleted: result.totalDeleted!,
    cashBoxesReset: result.resetCounts!.cash_boxes_reset,
    remaining: result.remaining!,
    remainingTotal: 0,
    preserved: result.preserved!,
    adminStillPresent: true,
    resetProof: result,
    status: "clean" as const,
  };
}
