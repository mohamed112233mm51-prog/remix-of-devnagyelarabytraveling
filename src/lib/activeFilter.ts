import type { Agent, IssuingCompany } from "@/lib/db";

export type WithStatus = { status?: string | null };

// Agent visibility uses the persisted status. Keep the complete agent table
// available to accounting and to explicit lookup in the agent directory.
export const ACTIVE_STATUS = "نشط";
export const ACTIVE_AGENT_STATUS = ACTIVE_STATUS;
export const ACTIVE_AGENT_REQUIRED = "اختر وكيلًا نشطًا";

export function isActiveAgent(agent?: Pick<Agent, "status"> | null): boolean {
  return agent?.status === ACTIVE_AGENT_STATUS;
}

export function findActiveAgent<T extends Pick<Agent, "id" | "status">>(
  agents: readonly T[],
  id: string | null | undefined,
): T | undefined {
  if (!id) return undefined;
  return agents.find((agent) => agent.id === id && isActiveAgent(agent));
}

export function activeAgentOptions(agents: readonly Pick<Agent, "id" | "name" | "status">[]) {
  return agents.filter(isActiveAgent).map(({ id, name }) => ({ value: id, label: name }));
}

export const ACTIVE_COMPANY_REQUIRED = "اختر شركة صادرة نشطة";

export function isActiveCompany(company?: Pick<IssuingCompany, "status"> | null): boolean {
  return company?.status === ACTIVE_STATUS;
}

export function findActiveCompany<T extends Pick<IssuingCompany, "id" | "status">>(
  companies: readonly T[],
  id: string | null | undefined,
): T | undefined {
  if (!id) return undefined;
  return companies.find((company) => company.id === id && isActiveCompany(company));
}

export function activeCompanyOptions(companies: readonly Pick<IssuingCompany, "id" | "status" | "company_name">[]) {
  return companies.filter(isActiveCompany).map(({ id, company_name }) => ({ value: id, label: company_name }));
}

export function isActive(entity?: WithStatus | null): boolean {
  if (!entity) return true;
  return (entity.status || "نشط") === "نشط";
}

export function filterActive<T extends WithStatus>(rows: T[]): T[] {
  return rows.filter((r) => isActive(r));
}

/**
 * Returns rows whose status is active, plus the currently-selected row
 * (even if inactive) so old records keep showing the entity.
 */
export function activeWithSelected<T extends WithStatus & { id: string }>(
  rows: T[],
  selectedId?: string | null,
): T[] {
  const active = rows.filter((r) => isActive(r));
  if (!selectedId) return active;
  if (active.some((r) => r.id === selectedId)) return active;
  const sel = rows.find((r) => r.id === selectedId);
  return sel ? [...active, sel] : active;
}

/**
 * Build a dropdown option list from rows: actives only, but keep the
 * selected one (marked as "(غير نشط)") if it was deactivated after being saved.
 */
export function activeOptions<T extends WithStatus & { id: string }>(
  rows: T[],
  selectedId: string | null | undefined,
  labelOf: (r: T) => string,
): Array<{ value: string; label: string }> {
  const out: Array<{ value: string; label: string }> = [];
  for (const r of rows) {
    if (isActive(r)) out.push({ value: r.id, label: labelOf(r) });
  }
  if (selectedId && !out.some((o) => o.value === selectedId)) {
    const sel = rows.find((r) => r.id === selectedId);
    if (sel) out.push({ value: sel.id, label: `${labelOf(sel)} (غير نشط)` });
  }
  return out;
}
