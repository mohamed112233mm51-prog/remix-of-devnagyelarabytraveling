import { supabase } from "@/integrations/supabase/client";
import { patchLive } from "@/lib/db";
import { cancelFinancialTransaction } from "@/lib/financialEngine.cancel";
import { deleteExecutionWithFinancials } from "@/lib/executionPosting";
import { importFinancialRows } from "./specialImport";
import { importExecutionRows } from "./executionImport";

const BATCH = 100;

export async function batchInsert(
  table: string,
  rows: Record<string, any>[],
  onProgress: (done: number, total: number) => void,
): Promise<{ insertedIds: string[]; failed: number }> {
  // These tables have application-side accounting/workflow effects and must
  // never use the generic direct insert path.
  if (table === "executions") {
    return importExecutionRows(rows, onProgress);
  }
  if (table === "transactions" || table === "company_transactions") {
    return importFinancialRows(table, rows, onProgress);
  }

  const insertedIds: string[] = [];
  let failed = 0;
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH);
    const { data, error } = await (supabase.from(table as any) as any).insert(chunk).select("id");
    if (error) {
      for (const r of chunk) {
        const { data: d2, error: e2 } = await (supabase.from(table as any) as any).insert(r).select("id").single();
        if (e2) failed++;
        else if (d2?.id) {
          insertedIds.push(d2.id);
          if (table !== "company_pricing_rules") patchLive(table as any, { type: "insert", row: { ...r, id: d2.id, created_at: new Date().toISOString() } });
        }
      }
    } else if (Array.isArray(data)) {
      for (let j = 0; j < data.length; j++) {
        const id = (data[j] as any).id;
        insertedIds.push(id);
        if (table !== "company_pricing_rules") patchLive(table as any, { type: "insert", row: { ...chunk[j], id, created_at: new Date().toISOString() } });
      }
    }
    onProgress(Math.min(i + chunk.length, rows.length), rows.length);
    await new Promise((r) => setTimeout(r, 0));
  }
  return { insertedIds, failed };
}

export async function recordBatch(opts: {
  importType: string;
  targetTable: string;
  fileName: string;
  userEmail: string | null;
  insertedIds: string[];
}) {
  const { error } = await supabase.from("import_batches" as any).insert({
    import_type: opts.importType,
    target_table: opts.targetTable,
    file_name: opts.fileName,
    user_email: opts.userEmail,
    rows_inserted: opts.insertedIds.length,
    inserted_ids: opts.insertedIds,
  });
  if (opts.targetTable === "company_pricing_rules" && error) throw new Error(error.message);
}

export async function undoBatch(batchId: string, table: string, ids: string[]) {
  if (ids.length) {
    // Each imported financial operation is reversed by its existing mutation
    // RPC. Retrying the batch can safely revisit an already cancelled row.
    if (table === "executions") {
      for (const id of ids) {
        await deleteExecutionWithFinancials(id, undefined, { refresh: false });
        patchLive("executions", { type: "delete", row: { id } });
      }
    } else if (table === "transactions" || table === "company_transactions") {
      for (const id of ids) {
        await cancelFinancialTransaction({ table, id, reason: "التراجع عن استيراد البيانات" });
      }
    } else {
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200);
        if (table === "company_pricing_rules") {
          const { error } = await supabase.from("company_pricing_rules").delete().in("id", chunk);
          if (error) throw error;
          // RLS can silently delete zero rows. Do not mark the batch as undone
          // unless all its imported IDs are confirmed absent.
          const remaining = await supabase.from("company_pricing_rules").select("id").in("id", chunk);
          if (remaining.error || !Array.isArray(remaining.data) || remaining.data.length) {
            throw new Error(remaining.error?.message || "تعذر التحقق من حذف أسعار الدفعة.");
          }
        } else {
          await supabase.from(table as any).delete().in("id", chunk);
          for (const id of chunk) patchLive(table as any, { type: "delete", row: { id } });
        }
      }
    }
  }
  const { error } = await supabase.from("import_batches" as any)
    .update({ undone_at: new Date().toISOString() }).eq("id", batchId).select("id").single();
  if (error) throw error;
}
