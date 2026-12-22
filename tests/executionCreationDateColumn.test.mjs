import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as react from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { loadTsModule } from "./helpers/loadTsModule.mjs";

const routePath = "src/features/executions/LegacyExecutionsRoute.tsx";
const source = readFileSync(new URL(`../${routePath}`, import.meta.url), "utf8");
const unusedImports = Object.fromEntries(
  Array.from(source.matchAll(/^import\s+[\s\S]*? from "([^"]+)";/gm), ([, name]) => [name, {}]),
);
const reactDeps = { react, "react/jsx-runtime": jsxRuntime };
const columnVisibility = loadTsModule("src/components/ColumnVisibility.tsx", {
  ...reactDeps, "react-dom": {}, "lucide-react": { Columns3: () => null },
});
const columnFilter = loadTsModule("src/components/ColumnFilter.tsx", {
  ...reactDeps, "react-dom": {}, "lucide-react": {},
});

function renderList(preferences, agent, company) {
  const row = {
    id: "execution", passenger_name: "مسافر", services: [],
    created_at: "2026-12-03T13:27:49.401+00:00",
    updated_at: "2026-12-04T16:00:00+00:00",
    financial_posting_date: "2026-12-05",
    travel_date: "2026-12-10",
    status: "سريع", operation_status: "منفذ",
    agent_id: agent?.id || null,
    approval_company_id: company?.id || null,
  };
  const persistentVisibility = loadTsModule("src/hooks/usePersistentColumnVisibility.ts", {
    react,
    "@/components/ColumnVisibility": columnVisibility,
    "@/hooks/useAuth": { useAuth: () => ({ user: { id: "user" } }) },
  }, { window: { localStorage: { getItem: () => JSON.stringify(preferences) } } });
  let exportData;
  const { Route } = loadTsModule(routePath, {
    ...unusedImports, ...reactDeps,
    "@tanstack/react-router": { createFileRoute: () => (options) => ({ options }) },
    "@/hooks/usePerm": { usePerm: () => ({}) },
    "@/hooks/useCompleteFinancialTables": { useCompleteFinancialTable: () => ({ rows: [row] }) },
    "@/lib/db": {
      useLive: (table) => ({ rows: table === "agents" && agent ? [agent] : table === "issuing_companies" && company ? [company] : [] }),
      useDropdownOptions: () => [],
    },
    "@/hooks/usePagination": loadTsModule("src/hooks/usePagination.tsx", reactDeps),
    "@/components/AppErrorBoundary": { AppErrorBoundary: ({ children }) => children },
    "@/lib/dateFormat": loadTsModule("src/lib/dateFormat.ts"),
    "@/lib/activeFilter": loadTsModule("src/lib/activeFilter.ts"),
    "@/lib/absentApproval": loadTsModule("src/lib/absentApproval.ts"),
    "@/lib/approvalFines": { cairoToday: () => "2026-12-06" },
    "@/components/ColumnFilter": { ...columnFilter, ColumnFilter: () => null },
    "@/components/ColumnVisibility": columnVisibility,
    "@/hooks/usePersistentColumnVisibility": persistentVisibility,
    "@/components/ExportButton": { ExportButton: ({ getData }) => { exportData = getData(); return null; } },
  });
  const markup = renderToStaticMarkup(react.createElement(Route.options.component));
  const headers = [...markup.matchAll(/<th\b[^>]*>(.*?)<\/th>/g)].map(([, html]) => html.replace(/<[^>]*>/g, ""));
  const cells = [...markup.matchAll(/<td\b[^>]*>(.*?)<\/td>/g)].map(([, html]) => html.replace(/<[^>]*>/g, ""));
  return { headers, cells, exportData };
}

test("the saved creation date is shown after approval validity, including with older visibility preferences", () => {
  for (const preferences of [undefined, { passport: false, validity: true }]) {
    const { headers, cells, exportData } = renderList(preferences);
    assert.deepEqual(headers.slice(-3), ["صلاحية الموافقة", "تاريخ إنشاء التنفيذ", "إجراءات"]);
    assert.equal(cells[headers.indexOf("تاريخ إنشاء التنفيذ")], "03/12/2026");
    assert.equal(headers.includes("رقم الجواز"), preferences === undefined);
    assert.deepEqual(exportData.columns.slice(-2).map(({ key }) => key), ["validity", "created_at"]);
    assert.equal(exportData.rows[0].created_at, "03/12/2026");
  }
});

test("the creation date follows the existing column visibility in the table and its export", () => {
  const { headers, cells, exportData } = renderList({ created_at: false });
  assert.deepEqual(headers.slice(-2), ["صلاحية الموافقة", "إجراءات"]);
  assert.equal(cells.includes("03/12/2026"), false);
  assert.equal(exportData.columns.some(({ key }) => key === "created_at"), false);
});

test("execution history and exports keep the row and hide its inactive agent name", () => {
  const agent = { id: "agent", name: "وكيل معروف", status: "نشط" };
  const before = renderList(undefined, agent);
  assert.equal(before.cells[before.headers.indexOf("الوكيل")], agent.name);
  assert.equal(before.exportData.rows[0].agent, agent.name);

  const after = renderList(undefined, { ...agent, status: "غير نشط" });
  assert.equal(after.cells[after.headers.indexOf("الوكيل")], "—");
  assert.deepEqual(after.exportData.rows, [{ ...before.exportData.rows[0], agent: "—" }]);
});

test("execution history and exports keep the row and hide the inactive approval company name", () => {
  const company = { id: "company", company_name: "شركة إصدار معروفة", status: "نشط" };
  const before = renderList(undefined, undefined, company);
  assert.equal(before.cells[before.headers.indexOf("جهة الموافقة")], company.company_name);
  assert.equal(before.exportData.rows[0].company, company.company_name);

  const after = renderList(undefined, undefined, { ...company, status: "غير نشط" });
  assert.equal(after.cells[after.headers.indexOf("جهة الموافقة")], "—");
  assert.deepEqual(after.exportData.rows, [{ ...before.exportData.rows[0], company: "—" }]);
});
