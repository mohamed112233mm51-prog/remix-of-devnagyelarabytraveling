import type { Json } from "@/integrations/supabase/types";
import type { ColumnFilterState } from "@/components/ColumnFilter";
import type { Execution } from "@/lib/db";

export const EXECUTION_LIST_QUERY_KEY = ["execution-list-read"] as const;

export type ExecutionListScope = {
  today: string;
  archive: boolean;
  month: string;
  filters: Record<string, Json>;
  validityDays: number;
};
export type ExecutionListPage = { total: number; page: number; rows: Execution[] };
export type ExecutionArchiveMeta = ExecutionListSummary & { archived: number; months: string[] };
export type ExecutionListFacet = "agent" | "company" | "status" | "op_status" | "departure" | "destination" | "airline" | "passenger_type" | "company_services" | "agent_services";
export type ExecutionListSummary = { total: number; done: number; pending: number; today: number };
type ReadArgs = {
  p_mode: "summary" | "page" | "export";
  p_today: string;
  p_archive?: boolean;
  p_month?: string;
  p_filters?: Json;
  p_validity_days?: number;
  p_page?: number;
  p_limit?: number;
  p_start?: string;
  p_end?: string;
  p_after_at?: string;
  p_after_id?: string;
};
type ExecutionReadClient = { rpc(name: "read_execution_list", args: ReadArgs): {
  abortSignal(signal: AbortSignal): PromiseLike<ReadResponse>;
} & PromiseLike<ReadResponse> };
type ExecutionFilterClient = { rpc(name: "read_execution_list_filters", args: { p_today: string; p_facet?: ExecutionListFacet }): {
  abortSignal(signal: AbortSignal): PromiseLike<ReadResponse>;
} & PromiseLike<ReadResponse> };
type ReadResponse = { data: unknown; error: { message: string; code?: string } | null };

export function executionListFilters(filters: Record<string, ColumnFilterState>): Record<string, Json> {
  const query: Record<string, Json> = {};
  for (const [key, filter] of Object.entries(filters)) {
    if (filter.type === "text" && filter.value.trim()) query[key] = filter.value.trim().toLowerCase();
    if (filter.type === "multiSelect" && filter.selected.length) query[key] = filter.selected;
    if (filter.type === "dateRange" && (filter.from || filter.to)) {
      query[key] = { from: filter.from || null, to: filter.to || null };
    }
  }
  return query;
}

async function runRead(client: ExecutionReadClient, args: ReadArgs, signal?: AbortSignal) {
  return await readResponse(client.rpc("read_execution_list", args), signal);
}

async function readResponse(request: ReturnType<ExecutionReadClient["rpc"]>, signal?: AbortSignal) {
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error?.code === "PGRST202") throw new Error("يلزم تطبيق تحديث قراءة التنفيذات على قاعدة البيانات.");
  if (error) throw new Error(error.message);
  if (!data || typeof data !== "object") throw new Error("استجابة قراءة التنفيذات غير صالحة.");
  return data;
}

function scopeArgs(scope: ExecutionListScope) {
  return {
    p_today: scope.today, p_archive: scope.archive, p_month: scope.month ? scope.month + "-01" : undefined,
    p_filters: scope.filters, p_validity_days: scope.validityDays,
  };
}

export async function readExecutionPage(client: ExecutionReadClient, scope: ExecutionListScope, page: number, size: number, signal?: AbortSignal) {
  const data = await runRead(client, {
    ...scopeArgs(scope), p_mode: "page", p_page: page, p_limit: size,
  }, signal) as ExecutionListPage;
  if (!Array.isArray(data.rows) || data.rows.length > size ||
      !Number.isSafeInteger(data.total) || data.total < 0 || !Number.isSafeInteger(data.page) || data.page < 0) {
    throw new Error("تعذر تأكيد صفحة التنفيذات.");
  }
  return data;
}

export async function readExecutionArchive(client: ExecutionFilterClient, today: string, signal?: AbortSignal) {
  const data = await readResponse(client.rpc("read_execution_list_filters", { p_today: today }), signal) as ExecutionArchiveMeta;
  if (!Array.isArray(data.months) || !Number.isSafeInteger(data.archived)) throw new Error("تعذر تأكيد أرشيف التنفيذات.");
  return data;
}

export async function readExecutionFacet(client: ExecutionFilterClient, today: string, facet: ExecutionListFacet, signal?: AbortSignal) {
  const data = await readResponse(client.rpc("read_execution_list_filters", { p_today: today, p_facet: facet }), signal) as { options: unknown };
  if (!Array.isArray(data.options)) throw new Error("تعذر تأكيد اختيارات الفلتر.");
  return data.options.filter((value): value is string => typeof value === "string" && Boolean(value)).sort();
}

export async function readExecutionSummary(client: ExecutionReadClient, today: string, start: string | null, end: string | null, signal?: AbortSignal) {
  return await runRead(client, {
    p_mode: "summary", p_today: today, p_start: start || undefined, p_end: end || undefined,
  }, signal) as ExecutionListSummary;
}

/** Explicit export only. Keyset pages include all matching rows, independent of the visible page. */
export async function readExecutionExport(client: ExecutionReadClient, scope: ExecutionListScope): Promise<Execution[]> {
  const size = 200;
  const rows: Execution[] = [];
  let cursor: Pick<Execution, "id" | "created_at"> | undefined;
  for (;;) {
    const data = await runRead(client, {
      ...scopeArgs(scope), p_mode: "export", p_limit: size,
      p_after_id: cursor?.id, p_after_at: cursor?.created_at,
    }) as { rows: Execution[] };
    if (!Array.isArray(data.rows) || data.rows.length > size) throw new Error("تعذر تأكيد بيانات تصدير التنفيذات.");
    rows.push(...data.rows);
    if (data.rows.length < size) return rows;
    const next = data.rows.at(-1);
    if (!next?.id || !next.created_at || next.id === cursor?.id) throw new Error("تعذر متابعة صفحة تصدير التنفيذات.");
    cursor = next;
  }
}
