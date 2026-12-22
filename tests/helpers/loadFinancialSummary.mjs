import { readFileSync } from "node:fs";
import ts from "typescript";
import { loadTsModule } from "./loadTsModule.mjs";

// Execute the production ledger calculations; stub only hooks not used by pure
// calculations. Shared by balance-guard and merchant SQL parity tests.
export function loadFinancialSummary(db) {
  const source = readFileSync(new URL("../../src/lib/financialSummary.ts", import.meta.url), "utf8");
  const ast = ts.createSourceFile("summary.ts", source, ts.ScriptTarget.Latest, true);
  const deps = Object.fromEntries(ast.statements.filter(ts.isImportDeclaration)
    .map(node => [node.moduleSpecifier.text, {}]));
  const collections = loadTsModule("src/lib/dashboardCollections.ts", {
    "@/lib/db": db, "@/lib/financialSummary": {}, "@/lib/executionProfit": {},
  });
  return loadTsModule("src/lib/financialSummary.ts", {
    ...deps, "@/lib/db": db, "./dashboardCollections": collections,
    "@/lib/activeFilter": loadTsModule("src/lib/activeFilter.ts"),
  });
}
