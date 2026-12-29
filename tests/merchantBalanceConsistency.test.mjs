import test, { before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import ts from "typescript";
import { loadTsModule } from "./helpers/loadTsModule.mjs";
import { loadFinancialSummary } from "./helpers/loadFinancialSummary.mjs";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const migration = read("supabase/migrations/20261124143144_merchant_balance_ledger_consistency.sql");
const previous = read("supabase/migrations/20260821085539_4d1c1d1f-668a-4b11-989b-a385c348af4c.sql");
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const mid = id(1), otherMid = id(2), cancelled = "2026-11-24T00:00:00Z";
const tables = ["transactions", "company_transactions", "merchant_cash_collections", "usd_treasury_transactions", "payment_splits"];
const pg = new PGlite();
const db = loadTsModule("src/lib/db.ts", {
  "@/integrations/supabase/client": {}, react: {}, sonner: {}, "@/hooks/useCompleteFinancialTables": {},
});
const summary = loadFinancialSummary(db);
const split = (amount, currency = "EGP") => ({
  uid: "payment", source: "merchant", merchant_id: mid, method: "merchant_wallet", currency, amount: String(amount),
});
const tx = (n, fields = {}) => ({ id: id(n), merchant_id: mid, ...fields });
const insta = (n, txn, amount, fields = {}) => ({
  id: id(n), source_table: "transactions", source_id: id(txn),
  method: "انستا", currency: "EGP", amount, net_amount: amount, gross_amount: amount, ...fields,
});

before(async () => {
  await pg.exec(read("tests/fixtures/merchantBalanceDatabase.sql"));
  const initial = read("supabase/migrations/20260821085437_76149267-4385-4064-bce1-087b7ec6a5af.sql");
  await pg.exec(initial.slice(0, initial.indexOf("CREATE OR REPLACE FUNCTION public.merchant_available_balance")));
  await pg.exec(previous);
  await pg.exec(migration);
  await pg.exec(migration); // Safe to reapply; the existing function/API is replaced.
});
beforeEach(async () => {
  await pg.exec("TRUNCATE merchants," + tables.join(","));
  await pg.exec("SELECT set_config('test.hide_transactions','false',false)");
  await pg.query("INSERT INTO merchants VALUES ($1,'تاجر'),($2,'تاجر آخر')", [mid, otherMid]);
});
after(() => pg.close());

async function seed(input) {
  for (const [table, rows] of Object.entries(input)) {
    for (const row of rows) {
      const columns = Object.keys(row);
      await pg.query(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map((_, i) => "$" + (i + 1)).join(",")})`, Object.values(row));
    }
  }
}
async function asUser(fn, role = "authenticated") {
  await pg.exec("SET ROLE " + role);
  try { return await fn(); } finally { await pg.exec("RESET ROLE"); }
}
async function liveData() {
  return asUser(async () => {
    const rows = await Promise.all(tables.map(async table =>
      (await pg.query(`SELECT to_jsonb(t) AS row FROM ${table} t`)).rows.map(x => x.row)));
    return { transactions: rows[0], companyTransactions: rows[1], collections: rows[2], conversions: rows[3], paymentSplits: rows[4] };
  });
}
function clientGuard(data) {
  return loadTsModule("src/lib/balanceGuard.ts", {
    react: { useMemo: fn => fn() }, "@/lib/db": { ...db, useLive: () => ({ rows: [], loading: false }) },
    "@/lib/financialSummary": summary,
    "@/hooks/useCompleteFinancialTables": { useCompleteFinancialTable: () => ({ rows: data.paymentSplits, loading: false }) },
    "@/hooks/useCompleteMerchantFinancialData": { useCompleteMerchantFinancialData: () => data },
  });
}
function rpcGuard() {
  return loadTsModule("src/lib/merchantBalanceGuard.ts", {
    "@/lib/db": db, "@/integrations/supabase/client": { supabase: { rpc: async (name, args) => {
      assert.equal(name, "assert_merchant_balance");
      try {
        const data = await asUser(async () => (await pg.query("SELECT assert_merchant_balance($1,$2,$3) AS result",
          [args.p_merchant_id, args.p_currency, args.p_amount])).rows[0].result);
        return { data, error: null };
      } catch (error) { return { data: null, error }; }
    } } },
  });
}
async function verify(expected, merchantId = mid) {
  const data = await liveData();
  const input = summary.buildMerchantMovementInputs(data.transactions, data.companyTransactions, data.collections, data.conversions, data.paymentSplits);
  const ledger = summary.buildMerchantMovements(merchantId, input);
  const totals = summary.computeMerchantAggregates({ txns: data.transactions, companyTxns: data.companyTransactions,
    collections: data.collections, usdRows: data.conversions, splits: data.paymentSplits });
  const guard = clientGuard(data), balances = guard.useSourceBalances();
  for (const currency of ["EGP", "USD", "LYD"]) {
    const want = expected[currency] || 0;
    const statement = ledger.filter(row => db.normalizeCurrency(row.currency).toUpperCase() === currency).reduce((sum, row) => sum + row.delta, 0);
    const kpi = totals.get(merchantId)?.balance.get(currency) || 0;
    const ui = balances.merchantBalance.get(`${merchantId}|${currency}`) || 0;
    const sql = await asUser(async () => Number((await pg.query("SELECT merchant_available_balance($1,$2) AS balance", [merchantId, currency])).rows[0].balance));
    for (const [label, actual] of Object.entries({ statement, kpi, ui, sql })) {
      assert.ok(Math.abs(actual - want) < 1e-9, `${label} ${currency}: ${actual} != ${want}`);
    }
    if (merchantId === mid && want > 0) {
      assert.equal(guard.validateSplitOutflows([split(want, currency)], balances, []), null);
      assert.equal(await rpcGuard().checkMerchantBalance(mid, currency, want), null);
      assert.match(guard.validateSplitOutflows([split(want + 0.01, currency)], balances, [], () => true), /غير كاف/);
      assert.match(await rpcGuard().checkMerchantBalance(mid, currency, want + 0.01), /غير كاف/);
    }
  }
  return { data, balances, ledger };
}

test("regression: counted InstaPay makes the 7,200 payment pass both guards", async () => {
  await seed({
    transactions: [tx(10, { merchant_cash_amount: 10000, merchant_cash_net_amount: 10000 })],
    company_transactions: [tx(20, { merchant_cash_amount: 61737, merchant_cash_net_amount: 61737 })],
    payment_splits: [insta(30, 10, 70000)],
  });
  await pg.exec(previous);
  const before = await asUser(async () => (await pg.query("SELECT assert_merchant_balance($1,'EGP',7200) AS result", [mid])).rows[0].result);
  assert.equal(before.available, -51737);
  assert.equal(before.ok, false);
  await pg.exec(migration);
  const { data, balances } = await verify({ EGP: 18263 });
  assert.equal(clientGuard(data).validateSplitOutflows([split(7200)], balances, []), null);
  assert.equal(await rpcGuard().assertMerchantOutflowsAllowed([split(7200)]), null);
});

const cases = [
  ["wallet commission fallback, stored net and physical cash", {
    transactions: [tx(10, { merchant_cash_amount: 10000, merchant_cash_physical_amount: 250.5 }), tx(11, { merchant_cash_amount: 1000, merchant_cash_net_amount: 1000 })],
  }, { EGP: 11150.5 }],
  ["InstaPay source_id, legacy transaction_id and normalized Arabic methods", {
    transactions: [tx(10), tx(11)],
    payment_splits: [insta(30, 10, 10000), insta(31, 11, 250, { source_id: null, transaction_id: id(11), method: " إ ن س ت ا " })],
  }, { EGP: 10250 }],
  ["company InstaPay, cash-box splits and other source tables never become merchant income", {
    transactions: [tx(10)], payment_splits: [insta(30, 10, 1000, { method: "إنستا الشركة" }),
      insta(31, 10, 1000, { cash_box_id: id(90) }), insta(32, 10, 1000, { source_table: "company_transactions" })],
  }, {}],
  ["legacy pure merchant InstaPay without splits", {
    transactions: [tx(10, { payment_method: "إنستا", instapay_amount: 15000 })],
  }, { EGP: 15000 }],
  ["split net overrides legacy total and zero net falls back to amount", {
    transactions: [tx(10, { payment_method: "انستا", instapay_amount: 9000 }), tx(11)],
    payment_splits: [insta(30, 10, 100, { net_amount: 90 }), insta(31, 11, 20, { net_amount: 0 })],
  }, { EGP: 110 }],
  ["mixed payments do not use the legacy pure-InstaPay fallback", {
    transactions: [tx(10, { payment_method: "انستا", instapay_amount: 9000, merchant_cash_amount: 1000, merchant_cash_net_amount: 1000 })],
  }, { EGP: 1000 }],
  ["cancelled incoming rows, splits, collections and conversions have no effect", {
    transactions: [tx(10, { merchant_cash_net_amount: 10000 }), tx(11, { merchant_cash_net_amount: 99999, cancelled_at: cancelled })],
    payment_splits: [insta(30, 10, 99999, { cancelled_at: cancelled }), insta(31, 11, 99999)],
    company_transactions: [tx(20, { merchant_cash_amount: 99999, cancelled_at: cancelled })],
    merchant_cash_collections: [tx(40, { amount: 99999, cancelled_at: cancelled })],
    usd_treasury_transactions: [tx(50, { type: "conversion", source_type: "merchant_wallet", egp_amount: 99999, cancelled_at: cancelled })],
  }, { EGP: 10000 }],
  ["company and agent mirrors count exactly once, never as incoming InstaPay", {
    transactions: [tx(10, { merchant_cash_net_amount: 10000 }),
      tx(11, { source_service_type: "merchant_cash_out_to_company", source_service_id: id(20), paid: -1200, payment_method: "انستا", instapay_amount: 1200 }),
      tx(12, { source_service_type: "merchant_cash_out_to_agent", paid: -300 })],
    company_transactions: [tx(20, { merchant_cash_net_amount: 1200 })],
    payment_splits: [insta(30, 11, 1200)],
  }, { EGP: 8500 }],
  ["cash paid to the merchant increases balance without adding its splits again", {
    transactions: [tx(10, { source_service_type: "merchant_cash_out", paid: 10000, payment_method: "انستا", instapay_amount: 10000 })],
    payment_splits: [insta(30, 10, 10000)],
  }, { EGP: 10000 }],
  ["legacy company rows without mirrors use full wallet and physical outflow", {
    transactions: [tx(10, { merchant_cash_net_amount: 10000 })],
    company_transactions: [tx(20, { merchant_cash_amount: 1000, merchant_cash_physical_amount: 100 }), tx(21, { merchant_cash_amount: 500, merchant_cash_net_amount: 450 })],
  }, { EGP: 8450 }],
  ["cancelled mirror keeps ownership of a linked company payment", {
    transactions: [tx(10, { merchant_cash_net_amount: 10000 }), tx(11, { source_service_type: "merchant_cash_out_to_company", source_service_id: id(20), paid: -1000, cancelled_at: cancelled })],
    company_transactions: [tx(20, { merchant_cash_net_amount: 1000 })],
  }, { EGP: 10000 }],
  ["multiple merchants sharing a company payment retain their own mirror amounts", {
    transactions: [tx(10, { merchant_cash_net_amount: 10000 }), tx(11, { source_service_type: "merchant_cash_out_to_company", source_service_id: id(20), paid: -300 }),
      tx(12, { merchant_id: otherMid, source_service_type: "merchant_cash_out_to_company", source_service_id: id(20), paid: -700 })],
    company_transactions: [tx(20, { merchant_cash_net_amount: 1000 })],
  }, { EGP: 9700 }],
  ["foreign collection follows its split instead of the EGP opening default", {
    transactions: [tx(10, { merchant_cash_net_amount: 10000 }), tx(11, { currency: "USD", merchant_cash_net_amount: 500 })],
    merchant_cash_collections: [tx(40, { amount: 200, opening_currency: "EGP" })],
    payment_splits: [{ id: id(30), source_table: "merchant_cash_collections", source_id: id(40), currency: "USD", amount: 200 }],
  }, { EGP: 10000, USD: 300 }],
  ["opening debit and credit use signed ledger amounts and opening currency", {
    merchant_cash_collections: [tx(40, { amount: -500, source_service_type: "opening_debit", opening_currency: "دولار" }), tx(41, { amount: 200, source_service_type: "opening_credit", opening_currency: "USD" })],
    payment_splits: [{ id: id(30), source_table: "merchant_cash_collections", source_id: id(40), currency: "EGP" }],
  }, { USD: 300 }],
  ["legacy collection without splits defaults to EGP, ignoring opening_currency", {
    transactions: [tx(10, { merchant_cash_net_amount: 1000 })],
    merchant_cash_collections: [tx(40, { amount: 100, opening_currency: "USD" })],
  }, { EGP: 900 }],
  ["ambiguous collection split currencies use the existing legacy fallback", {
    merchant_cash_collections: [tx(40, { amount: 100, currency: "LYD" })],
    payment_splits: [{ id: id(30), source_table: "merchant_cash_collections", source_id: id(40), currency: "USD" }, { id: id(31), source_table: "merchant_cash_collections", source_id: id(40), currency: "EGP" }],
  }, { LYD: -100 }],
  ["cancelled collection splits cannot override the active currency", {
    merchant_cash_collections: [tx(40, { amount: 100 })],
    payment_splits: [{ id: id(30), source_table: "merchant_cash_collections", source_id: id(40), currency: "USD" }, { id: id(31), source_table: "merchant_cash_collections", source_id: id(40), currency: "EGP", cancelled_at: cancelled }],
  }, { USD: -100 }],
  ["payment currency overrides transaction currency, including company outflow", {
    transactions: [tx(10, { currency: "USD", payment_currency: "EGP", merchant_cash_net_amount: 10000 })],
    company_transactions: [tx(20, { currency: "EGP", payment_currency: "LYD", merchant_cash_net_amount: 100 })],
  }, { EGP: 10000, LYD: -100 }],
  ["Arabic currency aliases and lowercase codes stay in separate currency ledgers", {
    transactions: [tx(10, { currency: "جنيه مصري", merchant_cash_net_amount: 1000 }), tx(11, { currency: "دولار أمريكي", merchant_cash_net_amount: 200 }), tx(12, { currency: "دينار", merchant_cash_net_amount: 300 }), tx(13, { currency: "usd", merchant_cash_net_amount: 50 })],
  }, { EGP: 1000, USD: 250, LYD: 300 }],
  ["wallet and physical USD conversions debit EGP only", {
    transactions: [tx(10, { merchant_cash_net_amount: 10000 }), tx(11, { currency: "USD", merchant_cash_net_amount: 100 })],
    usd_treasury_transactions: [tx(50, { type: "conversion", source_type: "merchant_wallet", egp_amount: 1000 }), tx(51, { type: "conversion", source_type: "merchant_physical", egp_amount: 500 }), tx(52, { type: "conversion", source_type: "cash_company", egp_amount: 9000 })],
  }, { EGP: 8500, USD: 100 }],
  ["fractional balance remains spendable without two-place truncation", {
    merchant_cash_collections: [tx(40, { amount: -0.1234, source_service_type: "opening_debit", opening_currency: "USD" })],
  }, { USD: 0.1234 }],
  ["negative aggregate balance and empty accounts stay unchanged", {
    merchant_cash_collections: [tx(40, { amount: 100 })],
  }, { EGP: -100 }],
];
for (const [name, input, expected] of cases) test(name, async () => {
  await seed(input);
  await verify(expected);
});

test("legacy funded-only guards aggregate repeated payment rows before allowing the outflow", async () => {
  await seed({ transactions: [tx(10, { merchant_cash_net_amount: 10000 })] });
  const { data, balances } = await verify({ EGP: 10000 });
  const requests = [split(6000), split(5000)];
  assert.match(clientGuard(data).validateSplitOutflows(requests, balances, [], () => true), /غير كاف/);
  assert.match(await rpcGuard().assertMerchantOutflowsAllowed(requests), /غير كاف/);
});
test("merchant isolation excludes other merchants' funds and splits", async () => {
  await seed({ transactions: [tx(10, { merchant_id: otherMid, merchant_cash_net_amount: 90000 })], payment_splits: [insta(30, 10, 10000)] });
  await verify({});
  await verify({ EGP: 100000 }, otherMid);
  assert.match(await rpcGuard().checkMerchantBalance(mid, "EGP", 1), /غير كاف/);
});
test("applying and reapplying the migration leaves all persisted financial rows unchanged", async () => {
  await seed({ transactions: [tx(10, { merchant_cash_net_amount: 10000 })],
    payment_splits: [insta(30, 10, 1000)], merchant_cash_collections: [tx(40, { amount: 500 })] });
  const before = await liveData();
  await pg.exec(migration);
  await pg.exec(migration);
  assert.deepEqual(await liveData(), before);
  await verify({ EGP: 10500 });
});
test("database function respects RLS and grants rather than bypassing them", async () => {
  await seed({ transactions: [tx(10, { merchant_cash_net_amount: 10000 })] });
  await pg.exec("SELECT set_config('test.hide_transactions','true',false)");
  await verify({});
  const metadata = (await pg.query("SELECT prosecdef FROM pg_proc WHERE oid='public.merchant_available_balance(uuid,text)'::regprocedure")).rows[0];
  assert.equal(metadata.prosecdef, false);
  await assert.rejects(asUser(() => pg.query("SELECT merchant_available_balance($1,'EGP')", [mid]), "anon"), /permission denied/);
});
test("migration also works on schemas without optional transaction/collection currency columns", async () => {
  await pg.exec("ALTER TABLE transactions DROP COLUMN payment_currency; ALTER TABLE merchant_cash_collections DROP COLUMN currency");
  try {
    await pg.exec(migration);
    await seed({ transactions: [tx(10, { merchant_cash_net_amount: 10000 })], merchant_cash_collections: [tx(40, { amount: 100 })] });
    await verify({ EGP: 9900 });
  } finally {
    await pg.exec("ALTER TABLE transactions ADD COLUMN payment_currency text; ALTER TABLE merchant_cash_collections ADD COLUMN currency text");
  }
});

function companyForm(data, companyStatus = "نشط", merchantStatus = "نشط") {
  const calls = [], messages = [], cells = [];
  let cursor = 0, done = 0, tree;
  const react = { useMemo: fn => fn(), useState: initial => {
    const index = cursor++;
    if (!(index in cells)) cells[index] = typeof initial === "function" ? initial() : initial;
    return [cells[index], value => { cells[index] = typeof value === "function" ? value(cells[index]) : value; }];
  } };
  const jsx = (type, props) => ({ type, props: props || {} });
  const idempotency = loadTsModule("src/lib/financialIdempotency.ts", { "@/integrations/supabase/client": {} });
  const atomic = loadTsModule("src/lib/financialAtomic.ts", {
    "@/integrations/supabase/client": {}, "@/lib/financialIdempotency": idempotency,
  });
  const engine = { postMovement: async args => { calls.push(args); return { ok: true }; } };
  const counterpart = loadTsModule("src/lib/merchantCounterparty.ts", {
    "@/lib/db": db, "@/lib/financialEngine": engine,
    "@/lib/financialIdempotency": idempotency, "@/lib/financialAtomic": atomic,
  });
  const widget = loadTsModule("src/components/PaymentSplits.tsx", {
    react, "react/jsx-runtime": { jsx, jsxs: jsx }, "@/lib/directTransferPaymentMethod": {},
    "@/lib/activeFilter": loadTsModule("src/lib/activeFilter.ts"),
  });
  const source = read("src/features/companies/LegacyCompaniesRoute.tsx");
  const ast = ts.createSourceFile("form.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const deps = Object.fromEntries(ast.statements.filter(ts.isImportDeclaration).map(n => [n.moduleSpecifier.text, {}]));
  Object.assign(deps, {
    react, "react/jsx-runtime": { jsx, jsxs: jsx },
    "@tanstack/react-router": { createFileRoute: () => options => ({ options }) },
    "@/lib/db": { ...db, useLive: () => ({ rows: [], loading: false }), useDropdownOptions: () => [] },
    "@/lib/balanceGuard": clientGuard(data), "@/lib/merchantBalanceGuard": {
      assertMerchantOutflowsAllowed: () => { throw Error("Company payout must not call the funded-only RPC"); },
    },
    "@/lib/financialEngine": engine, "@/lib/merchantCounterparty": counterpart,
    "@/components/PaymentSplits": widget,
    "@/lib/activeFilter": loadTsModule("src/lib/activeFilter.ts"),
    "@/lib/financialAudit": { logCreate: async () => {} },
    "@/lib/financialIdempotency": { ...idempotency, getOrCreateFinancialOperationId: () => id(99) },
    sonner: { toast: { loading() {}, error: message => messages.push(message), success: message => messages.push(message) } },
  });
  const code = ts.transpileModule(source + "\nexport { CompanyTxnForm };", {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const module = { exports: {} };
  new Function("require", "module", "exports", code)(name => deps[name], module, module.exports);
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node && typeof node === "object" ? [node, ...nodes(node.props?.children)] : [];
  const render = () => {
    cursor = 0;
    tree = module.exports.CompanyTxnForm({ companies: [{ id: id(90), company_name: "شركة", status: companyStatus }],
      merchants: [{ id: mid, merchant_name: "تاجر", status: merchantStatus, supports_cash_wallet: true }], agents: [], onDone: () => { done++; } });
  };
  render();
  return { calls, messages, get done() { return done; }, async save(amount, currency = "EGP") {
    cells[0] = { ...cells[0], company_id: id(90) };
    cells[1] = [split(amount, currency)];
    render();
    await nodes(tree).find(n => n.props["data-confirm-save"]).props.onClick();
  } };
}

test("a stale inactive company selection does not post a payment or a merchant mirror", async () => {
  const form = companyForm(await liveData(), "غير نشط");
  await form.save(7200);
  assert.deepEqual(form.calls, []);
  assert.deepEqual(form.messages, ["اختر شركة صادرة نشطة"]);
});

test("a stale inactive merchant funding selection cannot post a company payment", async () => {
  const form = companyForm(await liveData(), "نشط", "غير نشط");
  await form.save(7200);
  assert.deepEqual(form.calls, []);
  assert.deepEqual(form.messages, ["اختر تاجر كاش نشطًا"]);
});

test("actual company form passes corrected balance and sends parent plus merchant mirror through one existing engine call", async () => {
  await seed({ transactions: [tx(10)], payment_splits: [insta(30, 10, 10000)] });
  const form = companyForm(await liveData());
  await form.save(7200);
  assert.equal(form.calls.length, 1);
  assert.equal(form.done, 1);
  const call = form.calls[0];
  assert.equal(call.atomicParent.table, "company_transactions");
  assert.equal(call.atomicParent.payload.total_paid, 7200);
  const mirror = call.atomicExtraRows.find(row => row.table === "transactions").row;
  assert.equal(mirror.source_service_type, "merchant_cash_out_to_company");
  assert.equal(mirror.source_service_id, call.atomicParent.id);
  assert.equal(mirror.merchant_id, mid);
  assert.equal(mirror.paid, -7200);
  assert.equal(call.atomicExtraRows.filter(row => row.table === "payment_splits").length, 1);
});
for (const currency of ["EGP", "USD", "LYD"]) {
  test(`actual company form allows payment from zero merchant balance in ${currency}`, async () => {
    const form = companyForm(await liveData());
    await form.save(7200, currency);
    assert.equal(form.calls.length, 1);
    assert.equal(form.done, 1);
    const call = form.calls[0];
    assert.equal(call.atomicParent.payload.total_paid, 7200);
    assert.equal(call.atomicParent.payload.payment_currency, currency);
    const mirror = call.atomicExtraRows.find(row => row.table === "transactions").row;
    assert.equal(mirror.merchant_id, mid);
    assert.equal(mirror.currency, currency);
    assert.equal(mirror.source_service_id, call.atomicParent.id);
    assert.equal(mirror.paid, -7200);
    // The same existing canonical posting reduces the merchant ledger exactly
    // once, without a synthetic opening deposit or cross-currency offset.
    await seed({ transactions: [tx(11, { currency, paid: -7200,
      source_service_type: mirror.source_service_type, source_service_id: mirror.source_service_id })] });
    await verify({ [currency]: -7200 });
  });
}

test("actual company form allows a real shortfall and leaves the merchant in debt", async () => {
  await seed({ transactions: [tx(10)], payment_splits: [insta(30, 10, 1000)] });
  const form = companyForm(await liveData());
  await form.save(7200);
  assert.equal(form.calls.length, 1);
  assert.equal(form.done, 1);
  const mirror = form.calls[0].atomicExtraRows.find(row => row.table === "transactions").row;
  await seed({ transactions: [tx(11, { source_service_type: mirror.source_service_type, paid: mirror.paid })] });
  await verify({ EGP: -6200 });
});

test("actual company form accepts a merchant already in debt", async () => {
  await seed({ merchant_cash_collections: [tx(40, { amount: 9000 })] });
  const form = companyForm(await liveData());
  await form.save(7200);
  assert.equal(form.calls.length, 1);
  const mirror = form.calls[0].atomicExtraRows.find(row => row.table === "transactions").row;
  await seed({ transactions: [tx(11, { source_service_type: mirror.source_service_type, paid: mirror.paid })] });
  await verify({ EGP: -16200 });
});

test("shared preflight accepts any merchant balance but still blocks a short company box in mixed payment", async () => {
  const { data, balances } = await verify({});
  const guard = clientGuard(data);
  const cashSplit = { ...split(350), source: "company", merchant_id: "", method: "company_cash" };
  balances.companyBalanceByMethodCurrency.set("company_cash|EGP", {
    cashBoxId: id(71), cashBoxName: "نقدي الشركة", currency: "EGP", currencyName: "جنيه",
    balance: 300, calculatedBalance: 300,
  });
  assert.equal(guard.validateSplitOutflows([split(8400), split(200)], balances, []), null);
  assert.match(guard.validateSplitOutflows([split(8400), cashSplit], balances, []), /غير كاف/);
  assert.match(guard.validateSplitOutflows([split(8400, "USD")], balances, [], row => row.currency !== "EGP"), /غير كاف/);
  assert.equal(guard.validateSplitOutflows([split(8400), { ...cashSplit, amount: "300" }], balances, []), null);
});

function cashMovementForm(data, formName, fundingSplits, recipient = id(90)) {
  const calls = [], messages = [];
  const merchant = { id: mid, merchant_name: "تاجر", status: "نشط", supports_cash_wallet: true };
  const rows = {
    merchants: [merchant, { ...merchant, id: otherMid }],
    agents: [{ id: recipient, name: "وكيل", status: "نشط" }],
    issuing_companies: [{ id: recipient, company_name: "شركة", status: "نشط" }],
    cash_boxes: [],
  };
  const react = { useMemo: fn => fn(), useState: value => [value, () => {}] };
  const jsx = (type, props) => ({ type, props: props || {} });
  const activeFilter = loadTsModule("src/lib/activeFilter.ts");
  const idempotency = loadTsModule("src/lib/financialIdempotency.ts", { "@/integrations/supabase/client": {} });
  const atomic = loadTsModule("src/lib/financialAtomic.ts", {
    "@/integrations/supabase/client": {}, "@/lib/financialIdempotency": idempotency,
  });
  const engine = { postMovement: async args => { calls.push(args); return { ok: true }; } };
  const counterpart = loadTsModule("src/lib/merchantCounterparty.ts", {
    "@/lib/db": db, "@/lib/financialEngine": engine, "@/lib/financialIdempotency": idempotency, "@/lib/financialAtomic": atomic,
  });
  const widget = loadTsModule("src/components/PaymentSplits.tsx", {
    react, "react/jsx-runtime": { jsx, jsxs: jsx }, "@/lib/directTransferPaymentMethod": {}, "@/lib/activeFilter": activeFilter,
  });
  const forms = loadTsModule("src/components/CashMovementForms.tsx", {
    react, "react/jsx-runtime": { jsx, jsxs: jsx },
    sonner: { toast: { loading() {}, success() {}, error: value => messages.push(value) } },
    "@/lib/db": { ...db, useLive: table => ({ rows: rows[table] || [], loading: false }) },
    "@/components/inputs/SearchableSelect": {}, "@/components/inputs/DateInput": {},
    "@/hooks/usePersistentState": { usePersistentState: (key, initial) => [key.endsWith(":splits") ? fundingSplits : initial, () => {}, () => {}] },
    "@/lib/activeFilter": activeFilter, "@/lib/financialEngine": engine,
    "@/lib/financialIdempotency": { ...idempotency, getOrCreateFinancialOperationId: () => id(99) },
    "@/lib/merchantCounterparty": counterpart, "@/lib/balanceGuard": clientGuard(data),
    "@/lib/merchantBalanceGuard": rpcGuard(), "@/components/PaymentSplits": widget,
  });
  const tree = forms[formName]({ initialAgentId: recipient, initialCompanyId: recipient, initialMerchantId: recipient });
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node && typeof node === "object" ? [node, ...nodes(node.props?.children)] : [];
  return { calls, messages, save: () => nodes(tree).find(n => n.props["data-confirm-save"]).props.onClick() };
}

for (const [formName, mirrorType] of [
  ["AgentCashOutForm", "merchant_cash_out_to_agent"],
  ["CompanySupplyForm", "merchant_cash_out_to_company"],
]) {
  test(`${formName} posts a zero-balance merchant debit with its existing linked parent`, async () => {
    const form = cashMovementForm(await liveData(), formName, [split(1000)]);
    await form.save();
    assert.equal(form.calls.length, 1);
    assert.equal(form.messages.length, 0);
    const call = form.calls[0];
    const mirror = call.atomicExtraRows.find(row => row.table === "transactions").row;
    assert.equal(mirror.source_service_type, mirrorType);
    assert.equal(mirror.source_service_id, call.operationId);
    assert.equal(mirror.merchant_id, mid);
    assert.equal(mirror.paid, -1000);
    assert.equal(call.splits[0].cashBoxId, null);
  });
}
test("legacy merchant-to-merchant form retains funded-only and same-account restrictions", async () => {
  const other = cashMovementForm(await liveData(), "MerchantCashOutForm", [split(1000)], otherMid);
  await other.save();
  assert.equal(other.calls.length, 0);
  assert.match(other.messages.at(-1), /غير كاف/);
  const self = cashMovementForm(await liveData(), "MerchantCashOutForm", [split(1000)], mid);
  await self.save();
  assert.equal(self.calls.length, 0);
  assert.match(self.messages.at(-1), /نفس الحساب/);
});

function supplierForm(data, formName, kind, currency, amount) {
  const cells = [], calls = [], messages = [];
  let cursor = 0, tree, saved = 0;
  const react = {
    useEffect() {}, useMemo: fn => fn(), useState: initial => {
      const index = cursor++;
      if (!(index in cells)) cells[index] = typeof initial === "function" ? initial() : initial;
      return [cells[index], value => { cells[index] = typeof value === "function" ? value(cells[index]) : value; }];
    },
  };
  const jsx = (type, props) => ({ type, props: props || {} });
  const activeFilter = loadTsModule("src/lib/activeFilter.ts");
  const idempotency = loadTsModule("src/lib/financialIdempotency.ts", { "@/integrations/supabase/client": {} });
  const atomic = loadTsModule("src/lib/financialAtomic.ts", {
    "@/integrations/supabase/client": {}, "@/lib/financialIdempotency": idempotency,
  });
  const widget = loadTsModule("src/components/PaymentSplits.tsx", {
    react, "react/jsx-runtime": { jsx, jsxs: jsx }, "@/lib/directTransferPaymentMethod": {}, "@/lib/activeFilter": activeFilter,
  });
  const path = "src/features/currency-suppliers/LegacyCurrencySupplierStatementRoute.tsx";
  const source = read(path);
  const ast = ts.createSourceFile("supplier.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const deps = Object.fromEntries(ast.statements.filter(ts.isImportDeclaration).map(n => [n.moduleSpecifier.text, {}]));
  Object.assign(deps, {
    react, "react/jsx-runtime": { jsx, jsxs: jsx }, "react-dom": { createPortal: node => node },
    "@tanstack/react-router": { createFileRoute: () => options => ({ options }) },
    "@/lib/db": db, "@/lib/activeFilter": activeFilter, "@/lib/balanceGuard": clientGuard(data),
    "@/lib/merchantBalanceGuard": rpcGuard(), "@/components/PaymentSplits": widget,
    "@/lib/financialIdempotency": { ...idempotency, getOrCreateFinancialOperationId: () => id(99) },
    "@/lib/financialAtomic": { ...atomic, executeFinancialAtomic: async args => { calls.push(args); return { ok: true }; } },
    "@/lib/financialAudit": { logCreate: async () => {} },
    "@/lib/executionProfit": { lockPendingExecutionsForCurrency: async () => {}, lockPendingExpensesForCurrency: async () => {} },
    sonner: { toast: { loading() {}, success() {}, error: message => messages.push(message) } },
  });
  const code = ts.transpileModule(source + "\nexport { TxModal, CashMovementModal };", {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", "document", code)(name => deps[name], mod, mod.exports, { body: {} });
  const props = {
    supplierId: id(90), kind,
    boxes: [{ id: id(71), name: "خزينة دولار", currency: "USD", balance: 0, is_active: true, method_key: "company_usd" }],
    merchants: [{ id: mid, merchant_name: "تاجر", status: "نشط", supports_cash_wallet: true }],
    onClose() {}, onSaved() { saved++; },
  };
  const render = () => { cursor = 0; tree = mod.exports[formName](props); };
  render();
  if (formName === "TxModal") {
    // Buy 10 USD at 50 EGP, funded entirely by the merchant.
    cells[1] = "10"; cells[2] = "50"; cells[3] = String(amount);
    cells[9] = [split(amount, "EGP")];
  } else {
    cells[0] = currency; cells[1] = String(amount); cells[6] = [split(amount, currency)];
  }
  render();
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node && typeof node === "object" ? [node, ...nodes(node.props?.children)] : [];
  return { calls, messages, get saved() { return saved; }, save: () => nodes(tree).find(n => n.props["data-confirm-save"]).props.onClick() };
}

for (const [formName, kind] of [["TxModal", "شراء عملة"], ["CashMovementModal", "دفع نقدية"]]) {
  test(`${kind} paid by a cash merchant at zero creates its linked EGP debit in one atomic request`, async () => {
    const form = supplierForm(await liveData(), formName, kind, "EGP", 500);
    await form.save();
    assert.equal(form.calls.length, 1);
    assert.equal(form.saved, 1);
    assert.equal(form.messages.length, 0);
    const call = form.calls[0];
    const parent = call.rows.find(row => row.table === "currency_supplier_transactions").row;
    const merchant = call.rows.find(row => row.table === "merchant_cash_collections").row;
    assert.equal(merchant.source_service_id, parent.id);
    assert.equal(merchant.source_service_type, "currency_supplier");
    assert.equal(merchant.merchant_id, mid);
    assert.equal(merchant.opening_currency, "EGP");
    assert.equal(merchant.amount, 500);
    assert.equal(call.rows.filter(row => row.table === "payment_splits" && row.row.cash_box_id === null).length, 1);
  });
}

test("foreign currency supplier payout keeps its funded-only guard", async () => {
  const form = supplierForm(await liveData(), "CashMovementModal", "دفع نقدية", "USD", 100);
  await form.save();
  assert.equal(form.calls.length, 0);
  assert.match(form.messages.at(-1), /غير كاف/);
});
