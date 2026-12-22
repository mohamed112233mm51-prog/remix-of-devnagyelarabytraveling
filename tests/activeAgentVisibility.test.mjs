import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadFinancialSummary } from "./helpers/loadFinancialSummary.mjs";
import { loadTsModule } from "./helpers/loadTsModule.mjs";

const active = { id: "active", name: "وكيل نشط", status: "نشط", whatsapp: "123" };
const inactive = { id: "inactive", name: "وكيل سابق", status: "غير نشط", whatsapp: "456" };
const activity = loadTsModule("src/lib/activeFilter.ts");
const cairoToday = () => "2026-12-22";
const visit = (node) => Array.isArray(node) ? node.flatMap(visit)
  : node?.props ? [node, ...visit(node.props.children)] : [];

function ledgerHarness(initialRows, props = {}) {
  let agents = initialRows;
  let stateIndex = 0;
  let effectIndex = 0;
  let scheduled = [];
  let provider;
  const cells = [];
  const effects = [];
  const reads = [];
  const nav = [];
  const events = [];
  const react = {
    useState(initial) {
      const index = stateIndex++;
      if (!(index in cells)) cells[index] = typeof initial === "function" ? initial() : initial;
      return [cells[index], (value) => { cells[index] = value; }];
    },
    useMemo: (compute) => compute(),
    useEffect(effect, deps) {
      const idx = effectIndex++;
      if (effects[idx]?.deps.every((value, index) => Object.is(value, deps[index]))) return;
      scheduled.push(() => {
        effects[idx]?.cleanup?.();
        effects[idx] = { deps, cleanup: effect() };
      });
    },
  };
  const path = "src/components/AgentLedger.tsx";
  const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const imports = Object.fromEntries(
    Array.from(source.matchAll(/^import\s+[\s\S]*? from "([^"]+)";/gm), ([, name]) => [name, {}]),
  );
  const jsx = (type, props) => ({ type, props });
  const jsxRuntime = { jsx, jsxs: jsx, Fragment: "fragment" };
  const columnFilter = loadTsModule("src/components/ColumnFilter.tsx", {
    react: { Component: class {} }, "react/jsx-runtime": jsxRuntime, "react-dom": {}, "lucide-react": {},
  });
  const router = { navigate: (args) => nav.push(args) };
  const supabase = {
    from(table) {
      assert.equal(table, "transactions");
      const query = {
        select: () => query,
        eq(column, value) { assert.equal(column, "agent_id"); reads.push(value); return query; },
        order: () => query,
        range: async () => ({ data: [], error: null }),
      };
      return query;
    },
    channel() { return { on() { return this; }, subscribe() { return this; } }; },
    removeChannel() {},
  };
  const { AgentLedger } = loadTsModule(path, {
    ...imports, react, "react/jsx-runtime": jsxRuntime,
    "@tanstack/react-router": { useRouter: () => router, Link: "link" },
    "@/integrations/supabase/client": { supabase },
    sonner: { toast: { error() {} } },
    "@/lib/activeFilter": activity,
    "@/lib/db": {
      useLive: (table) => ({ rows: table === "agents" ? agents : [], loading: false }),
      badgeFor: () => "", fmtNum: String,
    },
    "@/components/ColumnFilter": columnFilter,
    "@/hooks/usePersistentColumnVisibility": { usePersistentColumnVisibility: () => [{}, () => {}] },
    "@/hooks/useCompleteAgentFinancialData": { useCompleteAgentFinancialData: () => ({ paymentSplits: [] }) },
    "@/hooks/useCompleteFinancialTables": { useCompleteFinancialTable: () => ({ rows: [] }) },
    "@/lib/absentApproval": { buildAbsentLookup: () => ({}) },
    "@/lib/approvalFines": { cairoToday },
    "@/lib/monthlyLedger": loadTsModule("src/lib/monthlyLedger.ts", { "@/lib/approvalFines": { cairoToday } }),
    "@/components/MonthPeriodPicker": { buildMonthOptions: () => [] },
    "@/lib/financialSummary": {
      resolveSplitCurrencyByRef: () => new Map(), buildAgentLedgerRows: () => [],
      attachLedgerRunningBalance: (rows) => rows, summarizeLedgerByCurrency: () => ({}),
    },
    "@/components/inputs/SearchableSelect": { SearchableSelect: "agent-select" },
    "@/lib/statementCapture": { useRegisterStatementCapture: (next) => { provider = next; } },
  }, { window: { dispatchEvent: (event) => events.push(event.detail) } });

  function render(rows = agents) {
    agents = rows;
    stateIndex = 0;
    effectIndex = 0;
    scheduled = [];
    const tree = visit(AgentLedger(props));
    scheduled.forEach((run) => run());
    return tree;
  }
  return { render, reads, nav, events, provider: () => provider };
}

test("account statements hide inactive agents and stop using the selected agent after deactivation", () => {
  const h = ledgerHarness([active, inactive], { initialAgentId: active.id });
  const select = h.render().find((node) => node.type === "agent-select");
  assert.deepEqual(select.props.options, [{ value: active.id, label: active.name }]);
  assert.deepEqual(h.reads, [active.id]);
  assert.equal(h.events.at(-1).id, active.id);
  assert.equal(typeof h.provider(), "function");

  const hidden = h.render([{ ...active, status: inactive.status }, inactive]);
  const hiddenSelect = hidden.find((node) => node.type === "agent-select");
  assert.equal(hiddenSelect.props.value, "");
  assert.deepEqual(hiddenSelect.props.options, []);
  assert.deepEqual(h.reads, [active.id]);
  assert.equal(h.events.at(-1), null);
  assert.equal(h.provider(), null);
});

test("a saved statement URL for an inactive agent returns to accounts without loading their statement", () => {
  const h = ledgerHarness([active, inactive], { lockedAgentId: inactive.id, showAgentProfile: true });
  const tree = h.render();
  assert.equal(tree.some((node) => node.type === "table"), false);
  assert.deepEqual(h.nav, [{ to: "/accounts", replace: true }]);
  assert.deepEqual(h.reads, []);
  assert.equal(h.provider(), null);
});

test("agent balances still include inactive accounts, while the dashboard count and ranking use active agents", () => {
  const summary = loadFinancialSummary({ merchantCashNet: () => 0 });
  const amount = (value) => {
    const map = new summary.CurrencyMap();
    map.add("EGP", value);
    return map;
  };
  const entries = new Map([
    [active.id, { totalDebit: amount(100), totalCredit: amount(5), balance: amount(95) }],
    [inactive.id, { totalDebit: amount(200), totalCredit: amount(80), balance: amount(120) }],
  ]);
  const agents = [active, inactive];
  const { useAgentAccountTotals } = loadTsModule("src/hooks/useAgentAccountTotals.ts", {
    react: { useMemo: (compute) => compute() },
    "@/lib/db": { useLive: () => ({ rows: agents }) },
    "@/lib/activeFilter": activity,
    "@/lib/financialSummary": summary,
    "@/hooks/useCompleteAgentsSummary": { useCompleteAgentsSummary: () => entries },
  });
  const totals = useAgentAccountTotals();
  assert.equal(totals.agentCount, 1);
  assert.equal(totals.services.entries()[0].amount, 300);
  assert.equal(totals.payments.entries()[0].amount, 85);
  assert.equal(totals.due.entries()[0].amount, 215);
  const txns = [{ agent_id: inactive.id, cash_amount: 80 }, { agent_id: active.id, cash_amount: 5 }];
  assert.deepEqual(summary.computeTopAgentsByCollected(txns, agents, 1), [
    { id: active.id, name: active.name, collected: 5, count: 1 },
  ]);
});
