import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { loadFinancialSummary } from "./helpers/loadFinancialSummary.mjs";
import { flush, loadTsModule } from "./helpers/loadTsModule.mjs";

const activity = loadTsModule("src/lib/activeFilter.ts");
const db = loadTsModule("src/lib/db.ts", {
  "@/integrations/supabase/client": {}, "@/hooks/useCompleteFinancialTables": {}, react: {}, sonner: {},
});
const finance = loadFinancialSummary(db);
const cairoToday = () => "2026-12-23";
const activeMerchant = { id: "merchant-active", merchant_name: "تاجر نشط", status: "نشط" };
const inactiveMerchant = { id: "merchant-inactive", merchant_name: "تاجر سابق", status: "غير نشط" };
const activeSupplier = { id: "supplier-active", name: "مورد نشط", status: "نشط" };
const inactiveSupplier = { id: "supplier-inactive", name: "مورد سابق", status: "غير نشط" };
const jsx = (type, props, key) => ({ type, props, key });
const jsxRuntime = { jsx, jsxs: jsx, Fragment: "fragment" };
const visit = (node) => Array.isArray(node) ? node.flatMap(visit)
  : node?.props ? [node, ...visit(node.props.children)] : [];
const emptyRows = { rows: [], loading: false };
const channel = { on() { return this; }, subscribe() { return this; } };

function mount(path, name, overrides) {
  const states = [];
  const effects = [];
  let pending = [];
  let stateIndex = 0;
  let effectIndex = 0;
  const react = {
    useMemo: (compute) => compute(),
    useState(initial) {
      const index = stateIndex++;
      if (!(index in states)) states[index] = typeof initial === "function" ? initial() : initial;
      return [states[index], (value) => { states[index] = typeof value === "function" ? value(states[index]) : value; }];
    },
    useEffect(run, deps) {
      const index = effectIndex++;
      if (effects[index]?.deps.every((value, i) => Object.is(value, deps[i]))) return;
      pending.push(() => {
        effects[index]?.cleanup?.();
        effects[index] = { deps, cleanup: run() };
      });
    },
  };
  const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const imports = Object.fromEntries(ast.statements.filter(ts.isImportDeclaration)
    .map(({ moduleSpecifier }) => [moduleSpecifier.text, {}]));
  Object.assign(imports, {
    react, "react/jsx-runtime": jsxRuntime,
    "@tanstack/react-router": { createFileRoute: () => (options) => options, useNavigate: () => () => {} },
    "@/lib/activeFilter": activity,
    "@/lib/db": { ...db, useLive: () => emptyRows },
    "@/lib/financialSummary": finance,
    "@/hooks/usePerm": { usePerm: () => ({ view: true, edit: true }) },
    "@/hooks/useDebouncedValue": { useDebouncedValue: (value) => value },
    "@/lib/approvalFines": { cairoToday },
    "@/lib/monthlyLedger": loadTsModule("src/lib/monthlyLedger.ts", { "@/lib/approvalFines": { cairoToday } }),
    "@/components/MonthPeriodPicker": { buildMonthOptions: () => [], monthLabel: String },
    "@/hooks/usePersistentColumnVisibility": { usePersistentColumnVisibility: () => [{}, () => {}] },
  }, overrides);
  const code = ts.transpileModule(source + `\nexport { ${name} };`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const module = { exports: {} };
  new Function("require", "module", "exports", code)((key) => imports[key], module, module.exports);
  return (props = {}) => {
    stateIndex = 0;
    effectIndex = 0;
    pending = [];
    const nodes = visit(module.exports[name](props));
    pending.forEach((run) => run());
    return nodes;
  };
}

const merchantRoute = "src/features/merchants/LegacyMerchantsRoute.tsx";
const supplierRoute = "src/routes/currency-suppliers.tsx";
const reportRoute = "src/routes/reports.tsx";
const tableRows = (nodes) => nodes.filter((node) => node.type === "tr" && node.key);

test("the merchant directory shows active merchants by default and explicit search opens the inactive merchant for editing", () => {
  const current = [inactiveMerchant, activeMerchant];
  const render = mount(merchantRoute, "MerchantsPage", {
    "@/lib/db": { ...db, useLive: (table) => table === "merchants" ? { rows: current } : emptyRows },
    "@/hooks/useCompleteMerchantFinancialData": {
      useCompleteMerchantFinancialData: () => ({ transactions: [], companyTransactions: [], collections: [], conversions: [], paymentSplits: [] }),
    },
    "@/lib/financialSummary": {
      ...finance,
      useMerchantAggregates: () => new Map(),
      useMerchantTotals: () => Object.fromEntries(
        ["incoming", "outgoing", "collected", "paidOut", "converted", "balance"].map((key) => [key, new finance.CurrencyMap()]),
      ),
    },
  });
  render().find((node) => node.props.className?.startsWith("tool-tab")
    && visit(node).some((child) => child.type === "span" && child.props.children === "قائمة التجار")).props.onClick();
  assert.deepEqual(tableRows(render()).map(({ key }) => key), [activeMerchant.id]);
  render().find((node) => node.props["aria-label"] === "بحث باسم التاجر").props.onChange({ target: { value: "  سابق  " } });
  const inactiveRow = tableRows(render())[0];
  assert.equal(inactiveRow.key, inactiveMerchant.id);
  visit(inactiveRow).find((node) => node.type === "button").props.onClick();
  assert.equal(render().find((node) => node.type?.name === "EditMerchantModal").props.merchant, inactiveMerchant);
});

test("supplier search permits reactivation edits and keeps inactive suppliers out of statements", async () => {
  const current = [activeSupplier, inactiveSupplier];
  const render = mount(supplierRoute, "CurrencySuppliersPage", {
    "@/integrations/supabase/client": {
      supabase: {
        from: () => ({ select: () => ({ order: async () => ({ data: current }) }) }),
        channel: () => channel, removeChannel() {},
      },
    },
  });
  render();
  await flush();
  assert.deepEqual(tableRows(render()).map(({ key }) => key), [activeSupplier.id]);
  render().find((node) => node.type === "input").props.onChange({ target: { value: " سابق " } });
  const row = tableRows(render())[0];
  assert.equal(row.key, inactiveSupplier.id);
  assert.equal(visit(row).some((node) => node.props["aria-label"] === "كشف حساب"), false);
  visit(row).find((node) => node.props["aria-label"] === "تعديل المورد").props.onClick();
  assert.equal(render().find((node) => node.type?.name === "SupplierModal").props.supplier, inactiveSupplier);
});

test("opening an inactive supplier statement directly does not request its transactions", async () => {
  const filters = [];
  const reads = [];
  const render = mount("src/features/currency-suppliers/LegacyCurrencySupplierStatementRoute.tsx", "CurrencySupplierStatementPage", {
    "@tanstack/react-router": { createFileRoute: () => (options) => ({ ...options, useParams: () => ({ supplierId: inactiveSupplier.id }) }) },
    "@/integrations/supabase/client": {
      supabase: {
        from(table) {
          assert.equal(table, "currency_suppliers");
          const query = {
            select: () => query,
            eq(column, value) { filters.push([column, value]); return query; },
            maybeSingle: async () => ({ data: null }),
          };
          return query;
        },
        channel: () => channel, removeChannel() {},
      },
    },
    "@/lib/currencySupplierData": { fetchAllCurrencySupplierTransactions: async (id) => { reads.push(id); return []; } },
  });
  render();
  await flush();
  assert.deepEqual(filters, [["id", inactiveSupplier.id], ["status", "نشط"]]);
  assert.deepEqual(reads, []);
  assert.equal(render().some((node) => node.props.className === "empty"), true);
});

test("deactivating the selected cash merchant hides the statement and disables its export", () => {
  const render = mount(merchantRoute, "MerchantStatementTab", {
    "@/components/ExportButton": { ExportButton: "export" },
    "@/components/inputs/SearchableSelect": { SearchableSelect: "select" },
    "@/hooks/usePagination": { usePagination: (rows) => ({ pageRows: rows, page: 0, pageSize: 50, Controls: "pager" }) },
  });
  const props = {
    merchants: [inactiveMerchant, activeMerchant],
    incomingTxns: [], outgoingTxns: [], cashMoveTxns: [], conversions: [], splits: [],
    collections: [{ id: "collection", merchant_id: activeMerchant.id, date: cairoToday(), amount: 200 }],
  };
  const before = render(props);
  assert.deepEqual(before.find((node) => node.type === "select").props.options, [
    { value: activeMerchant.id, label: activeMerchant.merchant_name },
  ]);
  assert.equal(before.find((node) => node.type === "export").props.disabled, false);
  const after = render({ ...props, merchants: [inactiveMerchant, { ...activeMerchant, status: "غير نشط" }] });
  assert.equal(after.find((node) => node.type === "export").props.disabled, true);
  assert.equal(after.find((node) => node.type === "select").props.value, "");
});

test("merchant reports and exports display active rows while keeping inactive movements in the totals", () => {
  const render = mount(reportRoute, "MerchantsReport", {
    "@/components/CurrencyLines": { CurrencyLines: "currency-lines" },
    recharts: { BarChart: "bar-chart" },
  });
  const transactions = [activeMerchant, inactiveMerchant].map((merchant, i) => ({
    id: merchant.id, merchant_id: merchant.id, agent_id: "agent", date: cairoToday(),
    currency: i === 0 ? "EGP" : "USD", merchant_cash_amount: 100, merchant_cash_net_amount: 99,
  }));
  const data = {
    merchants: [activeMerchant, inactiveMerchant], transactions, companyTransactions: [],
    merchantCollections: [], usdTreasury: [], paymentSplits: [],
  };
  const nodes = render({ inRange: () => true, data });
  const rows = nodes.find((node) => node.type?.name === "ExportBar").props.getData().rows;
  assert.deepEqual(rows.map(({ name }) => name), [activeMerchant.merchant_name]);
  const flow = nodes.find((node) => node.type === "bar-chart").props.data;
  assert.deepEqual(flow.map(({ name }) => name), [activeMerchant.merchant_name]);
  const kpis = nodes.find((node) => node.type?.name === "KpiRow").props.items;
  assert.deepEqual(kpis.find(({ label }) => label === "إجمالي الوارد").value.props.map.entries(), [
    { currency: "EGP", amount: 99 }, { currency: "USD", amount: 99 },
  ]);
});

const supplierTrade = (supplier, cost) => ({
  id: supplier.id, supplier_id: supplier.id, tx_date: cairoToday(), tx_type: "شراء عملة",
  bought_currency: "USD", bought_amount: 10, sold_currency: "EGP", sold_amount: cost,
  payment_splits: [{ currency: "EGP", amount: 50 }],
});

test("supplier reports hide inactive names while preserving both trades and the dashboard balance", () => {
  const render = mount(reportRoute, "CurrencySuppliersReport", {});
  let suppliers = [activeSupplier, inactiveSupplier];
  const trades = [supplierTrade(activeSupplier, 500), supplierTrade(inactiveSupplier, 600)];
  const nodes = render({ inRange: () => true, data: { currencySuppliers: suppliers, supplierTransactions: trades } });
  const rows = nodes.find((node) => node.type?.name === "ExportBar").props.getData().rows;
  assert.deepEqual(rows.map(({ supplier, sold_amount__excel }) => [supplier, sold_amount__excel]), [[activeSupplier.name, 500], ["—", 600]]);

  const collections = loadTsModule("src/lib/dashboardCollections.ts", {
    "@/lib/db": db, "@/lib/financialSummary": finance, "@/lib/executionProfit": {},
  });
  const { useCurrencySuppliersPeriodTotals } = loadTsModule("src/hooks/useCurrencySuppliersPeriodTotals.ts", {
    react: { useMemo: (compute) => compute() },
    "@/lib/db": { useLive: () => ({ rows: suppliers }) },
    "@/hooks/useCompleteFinancialTables": { useCompleteFinancialTable: () => ({ rows: trades }) },
    "@/lib/approvalFines": { cairoToday }, "@/lib/dashboardCollections": collections, "@/lib/activeFilter": activity,
    "@/lib/summaryPeriod": loadTsModule("src/lib/summaryPeriod.ts"),
  });
  const inactiveTotals = useCurrencySuppliersPeriodTotals("month");
  assert.equal(inactiveTotals.count, 1);
  assert.equal(inactiveTotals.purchases.get("EGP"), 1100);
  assert.equal(inactiveTotals.payments.get("EGP"), 100);
  assert.equal(inactiveTotals.due.get("EGP"), -1000);
  suppliers = [activeSupplier, { ...inactiveSupplier, status: "نشط" }];
  const activeTotals = useCurrencySuppliersPeriodTotals("month");
  assert.equal(activeTotals.count, 2);
  assert.equal(activeTotals.due.get("EGP"), inactiveTotals.due.get("EGP"));
});
