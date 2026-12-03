import { useEffect, useId } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { usePerm } from "@/hooks/usePerm";
import {
  EXECUTION_LIST_QUERY_KEY, readExecutionArchive, readExecutionFacet, readExecutionPage, readExecutionSummary,
  type ExecutionListFacet, type ExecutionListScope,
} from "@/lib/executionList";
import { summaryPeriodStart, summaryPeriodEndExclusive, type SummaryPeriod } from "@/lib/summaryPeriod";

function useExecutionReadAccess() {
  const { user, profileLoaded } = useAuth();
  const { view } = usePerm("executions");
  return { userId: user?.id, enabled: Boolean(user?.id) && profileLoaded && view };
}

/** One listener for both list and KPI read models; no complete-table cache. */
export function useExecutionReadInvalidation() {
  const { userId, enabled } = useExecutionReadAccess();
  const queryClient = useQueryClient();
  const id = useId();
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void queryClient.invalidateQueries({ queryKey: [...EXECUTION_LIST_QUERY_KEY, userId] });
      }, 250);
    };
    const channel = supabase.channel("execution-list:" + id);
    for (const table of ["executions", "agents", "issuing_companies"]) {
      channel.on("postgres_changes", { event: "*", schema: "public", table }, refresh);
    }
    channel.subscribe((status) => { if (status === "SUBSCRIBED") refresh(); });
    return () => {
      if (timer) clearTimeout(timer);
      void supabase.removeChannel(channel);
    };
  }, [id, queryClient, userId, enabled]);
}

export function useExecutionListData(scope: ExecutionListScope, page: number, size: number, visible: boolean, settlingFilters: boolean) {
  const { userId, enabled } = useExecutionReadAccess();
  const key = [...EXECUTION_LIST_QUERY_KEY, userId];
  const meta = useQuery({
    queryKey: [...key, "archive", scope.today],
    queryFn: ({ signal }) => readExecutionArchive(supabase, scope.today, signal),
    enabled: enabled && visible,
    staleTime: 10_000, gcTime: 60_000,
  });
  const result = useQuery({
    queryKey: [...key, "page", scope, page, size],
    queryFn: ({ signal }) => readExecutionPage(supabase, scope, page, size, signal),
    enabled: enabled && visible && !settlingFilters,
    staleTime: 5_000, gcTime: 30_000,
  });
  return { meta, result };
}

/** Mounted only inside an open dynamic column filter. Closing it releases the query observer. */
export function useExecutionFacet(today: string, facet: ExecutionListFacet) {
  const { userId, enabled } = useExecutionReadAccess();
  return useQuery({
    queryKey: [...EXECUTION_LIST_QUERY_KEY, userId, "facet", today, facet],
    queryFn: ({ signal }) => readExecutionFacet(supabase, today, facet, signal),
    enabled,
    staleTime: 30_000, gcTime: 5 * 60_000,
  });
}

export function useExecutionSummary(today: string, period: SummaryPeriod) {
  const { userId, enabled } = useExecutionReadAccess();
  return useQuery({
    queryKey: [...EXECUTION_LIST_QUERY_KEY, userId, "summary", today, period],
    queryFn: ({ signal }) => readExecutionSummary(supabase, today, summaryPeriodStart(period, today), summaryPeriodEndExclusive(period, today), signal),
    enabled,
    staleTime: 5_000, gcTime: 30_000,
  });
}
