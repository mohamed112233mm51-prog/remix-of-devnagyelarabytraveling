import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { loadFinancialSummary } from "./helpers/loadFinancialSummary.mjs";
import { loadTsModule } from "./helpers/loadTsModule.mjs";

const active = { id: "active", company_name: "شركة نشطة", status: "نشط" };
const inactive = { id: "inactive", company_name: "شركة إصدار سابقة", status: "غير نشط" };
const activeFilter = loadTsModule("src/lib/activeFilter.ts");
const finance = loadFinancialSummary({});
const cairoToday = () => "2026-12-22";
const transaction = (company, value, currency = "EGP") => ({
  id: company.id, company_id: company.id, date: cairoToday(), trip_value: value, currency,
});
const visit = (node) => Array.isArray(node) ? node.flatMap(visit)
  : node?.props ? [node, ...visit(node.props.children)] : [];
const jsx = (type, props, key) => ({ type, props, key });
const jsxRuntime = { jsx, jsxs: jsx, Fragment: "fragment" };

function componentHarness(path, component, deps) {
  const cells = [];
  let cursor = 0;
  const react = {
    useMemo: (compute) => compute(),
    useEffect() {},
    useState(initial) {
      const index = cursor++;
      if (!(index in cells)) cells[index] = typeof initial === "function" ? initial() : initial;
      return [cells[index], (value) => { cells[index] = typeof value === "function" ? value(cells[index]) : value; }];
    },
  };
  const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const imports = Object.fromEntries(ast.statements.filter(ts.isImportDeclaration)
    .map(({ moduleSpecifier }) => [moduleSpecifier.text, {}]));
  Object.assign(imports, {
    react, "react/jsx-runtime": jsxRuntime,
    "@tanstack/react-router": { createFileRoute: () => (options) => options },
    "@/lib/activeFilter": activeFilter,
    "@/lib/financialSummary": finance,
  }, deps(react));
  const code = ts.transpileModule(source + `\nexport { ${component} };`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const module = { exports: {} };
  new Function("require", "module", "exports", code)((name) => imports[name], module, module.exports);
  return (props = {}) => {
    cursor = 0;
    return visit(module.exports[component](props));
  };
}

const companiesRoute = "src/features/companies/LegacyCompaniesRoute.tsx";

test("company directory filters before pagination and explicit name search can open the inactive profile", () => {
  const activeRows = [active, ...Array.from({ length: 50 }, (_, index) => ({ ...active, id: `active-${index}` }))];
  let companies = [inactive, ...activeRows];
  const render = componentHarness(companiesRoute, "CompaniesPage", (react) => ({
    "@/lib/db": { useLive: () => ({ rows: companies }), badgeFor: (status) => status },
    "@/lib/financialSummary": {
      ...finance,
      useCompaniesSummary: () => new Map([[inactive.id, finance.summarizeCompany([transaction(inactive, 250)])]]),
    },
    "@/hooks/useCompleteFinancialTables": { useCompleteFinancialTable: () => ({ rows: [] }) },
    "@/hooks/usePerm": { usePerm: () => ({ edit: true }) },
    "@/hooks/useDebouncedValue": { useDebouncedValue: (value) => value },
    "@/hooks/usePagination": loadTsModule("src/hooks/usePagination.tsx", { react, "react/jsx-runtime": jsxRuntime }),
    "@/components/EntityProfileModal": { EntityProfileModal: "profile" },
  }));
  const rows = () => render().filter((node) => node.type === "tr" && node.key);
  const search = (value) => render().find((node) => node.type === "input").props.onChange({ target: { value } });
  assert.equal(rows().length, 50);
  assert.equal(rows()[0].key, active.id);
  search("   ");
  assert.equal(rows()[0].key, active.id);
  search("إصدار سابقة");
  assert.deepEqual(rows().map(({ key }) => key), [inactive.id]);
  rows()[0].props.onClick();
  const profile = render().find((node) => node.type === "profile");
  assert.equal(profile.props.name, inactive.company_name);
  assert.equal(profile.props.status.label, inactive.status);
  assert.equal(profile.props.kpis[0].value.props.map.entries()[0].amount, 250);
  assert.equal(profile.props.canEdit, true);
  search("");
  assert.equal(render().some((node) => node.type === "profile"), false);
  rows()[0].props.onClick();
  companies = [{ ...active, status: "غير نشط" }, inactive];
  assert.deepEqual(rows(), []);
  assert.equal(render().some((node) => node.type === "profile"), false);
  companies = [active, { ...inactive, status: "نشط" }];
  assert.deepEqual(rows().map(({ key }) => key), [active.id, inactive.id]);
});

test("deactivation closes a company statement and disables its export", () => {
  let capture;
  const render = componentHarness(companiesRoute, "CompanyStatementTab", (react) => ({
    "@/lib/db": { useLive: () => ({ rows: [] }), fmtCurrency: String, fmtNum: String },
    "@/lib/approvalFines": { cairoToday },
    "@/lib/monthlyLedger": loadTsModule("src/lib/monthlyLedger.ts", { "@/lib/approvalFines": { cairoToday } }),
    "@/components/MonthPeriodPicker": { buildMonthOptions: () => [], monthLabel: String },
    "@/hooks/useCompleteFinancialTables": { useCompleteFinancialTable: () => ({ rows: [] }) },
    "@/lib/absentApproval": loadTsModule("src/lib/absentApproval.ts"),
    "@/lib/exportStatement": { buildArabicFileName: String },
    "@/lib/statementCapture": { useRegisterStatementCapture: (fn) => { capture = fn; } },
    "@/components/ExportButton": { ExportButton: "export" },
    "@/components/inputs/SearchableSelect": { SearchableSelect: "company-select" },
    "@/components/ColumnFilter": loadTsModule("src/components/ColumnFilter.tsx", {
      react: { ...react, Component: class {} }, "react/jsx-runtime": jsxRuntime, "react-dom": {}, "lucide-react": {},
    }),
    "@/hooks/usePersistentColumnVisibility": { usePersistentColumnVisibility: () => [{}, () => {}] },
  }));
  const props = {
    companies: [active, inactive], initialCompanyId: active.id, canExport: true,
    txns: [transaction(active, 100), transaction(inactive, 250)],
  };
  const before = render(props);
  assert.deepEqual(before.find((node) => node.type === "company-select").props.options, [
    { value: active.id, label: active.company_name },
  ]);
  assert.equal(before.find((node) => node.type === "export").props.disabled, false);
  assert.equal(capture().contextId, active.id);
  const after = render({ ...props, companies: [{ ...active, status: inactive.status }, inactive] });
  assert.equal(after.find((node) => node.type === "export").props.disabled, true);
  assert.equal(capture, null);
});

test("company report rows, charts and exports hide inactive companies while totals include their original currency", () => {
  const compute = loadTsModule("src/lib/sectionAccounting/companiesReport.ts", { "@/lib/financialSummary": finance });
  const exported = [];
  const render = componentHarness("src/routes/reports.tsx", "CompaniesReport", () => ({
    "@/lib/db": { fmtNum: String, txnCollectedAmount: (txn) => Number(txn.total_paid || 0) },
    "@/lib/serviceDistribution": loadTsModule("src/lib/serviceDistribution.ts"),
    "@/lib/sectionAccounting/companiesReport": compute,
    "@/components/CurrencyLines": { CurrencyLines: "currency-lines" },
    "@/lib/exportStatement": {
      exportStatementToExcel: (data) => exported.push(data.rows),
      exportStatementToPDF: (data) => exported.push(data.rows),
    },
    recharts: { BarChart: "bar-chart" },
  }));
  const data = {
    companies: [active, inactive], companyTransactions: [transaction(active, 100), transaction(inactive, 250, "USD")],
    paymentSplits: [], approvals: [], executions: [],
  };
  const nodes = render({ inRange: () => true, data });
  assert.deepEqual(nodes.filter((node) => node.props["data-label"] === "الشركة").map((node) => node.props.children), [active.company_name]);
  const ranking = nodes.find((node) => node.type === "bar-chart" && node.props.layout === "vertical");
  assert.deepEqual(ranking.props.data.map(({ name }) => name), [active.company_name]);
  const exporter = nodes.find((node) => node.type?.name === "ExportBar");
  exporter.props.onExcel();
  exporter.props.onPdf();
  assert.deepEqual(exported.map((rows) => rows.map(({ name }) => name)), [[active.company_name], [active.company_name]]);
  const kpis = nodes.find((node) => node.type?.name === "KpiRow").props.items;
  assert.deepEqual(kpis.find(({ label }) => label === "إجمالي قيمة الخدمات").value.props.map.entries(), [
    { currency: "EGP", amount: 100 }, { currency: "USD", amount: 250 },
  ]);
  assert.equal(kpis.find(({ label }) => label === "عدد الشركات").value, "1");
});
