import type { Agent, IssuingCompany } from "@/lib/db";

export type WithStatus = { status?: string | null };

// Visibility uses the persisted status. Accounting and directory searches
// use the complete entity data.
export const ACTIVE_STATUS = "نشط";
export const ACTIVE_AGENT_STATUS = ACTIVE_STATUS;
export const ACTIVE_AGENT_REQUIRED = "اختر وكيلًا نشطًا";
export const ACTIVE_COMPANY_REQUIRED = "اختر شركة صادرة نشطة";
export const ACTIVE_MERCHANT_REQUIRED = "اختر تاجر كاش نشطًا";

export function isActive(entity?: WithStatus | null): boolean {
  return entity?.status === ACTIVE_STATUS;
}

export function findActive<T extends WithStatus & { id: string }>(
  rows: readonly T[],
  id: string | null | undefined,
): T | undefined {
  if (!id) return undefined;
  return rows.find((row) => row.id === id && isActive(row));
}

export function activeOptions<T extends WithStatus & { id: string }>(
  rows: readonly T[],
  labelOf: (row: T) => string,
) {
  return rows.filter(isActive).map((row) => ({ value: row.id, label: labelOf(row) }));
}

export const isActiveAgent = isActive;
export const findActiveAgent = findActive;

export function activeAgentOptions(agents: readonly Pick<Agent, "id" | "name" | "status">[]) {
  return activeOptions(agents, (agent) => agent.name);
}

export const isActiveCompany = isActive;
export const findActiveCompany = findActive;

export function activeCompanyOptions(companies: readonly Pick<IssuingCompany, "id" | "status" | "company_name">[]) {
  return activeOptions(companies, (company) => company.company_name);
}
