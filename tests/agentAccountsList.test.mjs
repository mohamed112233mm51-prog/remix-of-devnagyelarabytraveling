import assert from "node:assert/strict";
import test from "node:test";
import { loadTsModule } from "./helpers/loadTsModule.mjs";

const active = { id: "active", name: "شركة النيل", status: "نشط" };
const inactive = { id: "inactive", name: "Nile Travel", status: "غير نشط" };

function findNodes(node, predicate) {
  if (Array.isArray(node)) return node.flatMap((child) => findNodes(child, predicate));
  if (!node?.props) return [];
  const descendants = findNodes(node.props.children, predicate);
  return predicate(node) ? [node, ...descendants] : descendants;
}

function setup(initialAgents) {
  let agents = initialAgents;
  let cursor = 0;
  let pendingSearch = "";
  let settledSearch = "";
  const state = [];
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], (value) => { state[index] = value; }];
    },
    useMemo: (compute) => compute(),
    useEffect: (effect) => effect(),
  };
  const jsx = (type, props, key) =>
    typeof type === "function" ? type(props) : { type, props, key };
  const jsxRuntime = { jsx, jsxs: jsx, Fragment: "fragment" };
  const pagination = loadTsModule("src/hooks/usePagination.tsx", {
    react,
    "react/jsx-runtime": jsxRuntime,
  });
  const inactiveBalance = { entries: () => [{ amount: 175 }] };
  const totals = { services: {}, payments: {}, due: { amount: 450 } };
  const { Route } = loadTsModule("src/features/accounts/LegacyAccountsRoute.tsx", {
    react,
    "react-dom": {},
    "react/jsx-runtime": jsxRuntime,
    "@tanstack/react-router": { createFileRoute: () => (options) => options },
    "@/integrations/supabase/client": {},
    "@/lib/db": { useLive: (table) => ({ rows: table === "agents" ? agents : [] }), badgeFor: () => "" },
    "@/lib/activeFilter": loadTsModule("src/lib/activeFilter.ts"),
    "@/lib/financialSummary": { CurrencyMap: class { entries() { return []; } } },
    "@/lib/openingBalance": {},
    "@/components/OpeningEntriesEditor": {},
    "@/components/CurrencyLines": { CurrencyLines: "currency-lines" },
    "@/hooks/useCompleteFinancialTables": { useCompleteFinancialTable: () => ({ rows: [] }) },
    "@/hooks/useCompleteAgentsSummary": {
      useCompleteAgentsSummary: () => new Map([[inactive.id, { balance: inactiveBalance }]]),
    },
    "@/hooks/useAgentAccountTotals": { useAgentAccountTotals: () => totals },
    "@/hooks/usePerm": { usePerm: () => ({}), checkPerm: () => false },
    "@/hooks/useAuth": { useAuth: () => ({}) },
    "@/hooks/usePersistentState": {},
    "@/hooks/useDebouncedValue": {
      useDebouncedValue(value) { pendingSearch = value; return settledSearch; },
    },
    "@/hooks/usePagination": pagination,
    "@/components/AppErrorBoundary": { AppErrorBoundary: "boundary" },
    "@/components/AgentLedger": {},
    "@/components/AgentPaymentForm": {},
    "@/components/inputs/SearchableSelect": {},
    "@/components/inputs/NumberInput": {},
    "@/components/inputs/DateInput": {},
    "@/components/CashMovementForms": {},
    "@/components/EntityProfileModal": { EntityProfileModal: "profile" },
    "@/components/PriceLookup": {},
    "lucide-react": {},
    sonner: {},
  });

  function nodes(predicate) {
    cursor = 0;
    return findNodes(Route.component(), predicate);
  }
  return {
    rows: () => nodes((node) => node.type === "tr" && node.key),
    count: () => nodes((node) => node.props.className === "muted-count")[0].props.children[1],
    emptyText: () => nodes((node) => node.props.className === "empty-text")[0]?.props.children,
    profile: () => nodes((node) => node.type === "profile")[0]?.props,
    nextPage: () => nodes((node) => node.props["aria-label"] === "التالي")[0].props.onClick(),
    enterSearch(value) {
      nodes((node) => node.type === "input")[0].props.onChange({ target: { value } });
      nodes(() => false);
    },
    settleSearch() { settledSearch = pendingSearch; },
    replaceAgents(rows) { agents = rows; },
    summaryDue: () => nodes((node) => node.type === "tfoot")[0].props.children.props.children[3].props.children.props.map,
    inactiveBalance,
    totals,
  };
}

test("the default list and count include active agents before pagination", () => {
  const otherActive = Array.from({ length: 50 }, (_, i) => ({ ...active, id: `active-${i}` }));
  const page = setup([inactive, active, ...otherActive]);
  assert.equal(page.count(), 51);
  assert.deepEqual(page.rows().map((row) => row.key), [active, ...otherActive.slice(0, 49)].map(({ id }) => id));
  page.nextPage();
  assert.deepEqual(page.rows().map((row) => row.key), ["active-49"]);
});

test("name search finds both statuses and opens the inactive agent's original profile and balance", () => {
  const page = setup([active, inactive, { ...active, id: "both", name: "Nile Tours" }]);
  page.enterSearch("  NiLe  ");
  page.settleSearch();
  assert.deepEqual(page.rows().map((row) => row.key), [inactive.id, "both"]);
  assert.equal(page.count(), 2);
  page.rows()[0].props.onClick();
  const profile = page.profile();
  assert.equal(profile.name, inactive.name);
  assert.equal(profile.status.label, inactive.status);
  assert.equal(profile.kpis[2].value.props.map, page.inactiveBalance);
  assert.equal(page.summaryDue(), page.totals.due);
  profile.onClose();

  page.enterSearch("   ");
  assert.deepEqual(page.rows().map((row) => row.key), [active.id, "both"]);
});

test("the list follows status updates and shows the appropriate empty state", () => {
  const page = setup([active]);
  page.replaceAgents([{ ...active, status: "غير نشط" }]);
  assert.equal(page.count(), 0);
  assert.equal(page.emptyText(), "لا يوجد وكلاء نشطون");

  page.enterSearch("غير موجود");
  page.settleSearch();
  assert.equal(page.emptyText(), "لا يوجد وكلاء مطابقون للبحث");

  page.enterSearch("النيل");
  page.settleSearch();
  assert.deepEqual(page.rows().map((row) => row.key), [active.id]);
});

test("a profile opened from the default list disappears when its agent becomes inactive", () => {
  const page = setup([active]);
  page.rows()[0].props.onClick();
  assert.equal(page.profile().name, active.name);

  page.replaceAgents([{ ...active, status: "غير نشط" }]);
  assert.equal(page.profile(), undefined);
  assert.equal(page.rows().length, 0);
});
