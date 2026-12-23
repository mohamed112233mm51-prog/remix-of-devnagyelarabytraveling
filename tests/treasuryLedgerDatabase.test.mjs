import test, { before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
const db = new PGlite();
const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12,"0");
const uid = id(999999);
let current, previous, next;
before(async () => {
  await db.exec(
    "CREATE ROLE anon; CREATE ROLE authenticated; CREATE SCHEMA auth;" +
    "CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('request.jwt.claim.sub',true),'')::uuid $$;" +
    "CREATE FUNCTION public.app_permission_allowed(text,text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT COALESCE(current_setting('test.report_access',true),'true')='true' $$;" +
    "CREATE TABLE cash_boxes(id uuid PRIMARY KEY,name text,currency text,balance numeric);" +
    "CREATE TABLE payment_splits(id uuid PRIMARY KEY,cash_box_id uuid,amount numeric,currency text,direction text,method text,source_table text,source_id uuid,created_at timestamptz,cancelled_at timestamptz);" +
    "CREATE TABLE agents(id uuid PRIMARY KEY,name text,status text NOT NULL DEFAULT 'نشط'); CREATE TABLE transactions(id uuid PRIMARY KEY,agent_id uuid);" +
    "CREATE TABLE issuing_companies(id uuid PRIMARY KEY,company_name text,status text NOT NULL DEFAULT 'نشط'); CREATE TABLE company_transactions(id uuid PRIMARY KEY,company_id uuid);" +
    "CREATE TABLE merchants(id uuid PRIMARY KEY,merchant_name text,status text NOT NULL DEFAULT 'نشط'); CREATE TABLE merchant_cash_collections(id uuid PRIMARY KEY,merchant_id uuid);" +
    "CREATE TABLE currency_suppliers(id uuid PRIMARY KEY,name text,status text NOT NULL DEFAULT 'نشط'); CREATE TABLE currency_supplier_transactions(id uuid PRIMARY KEY,supplier_id uuid);" +
    "CREATE TABLE investors(id uuid PRIMARY KEY,investor_name text); CREATE TABLE investor_transactions(id uuid PRIMARY KEY,investor_id uuid);" +
    "CREATE TABLE usd_treasury_transactions(id uuid PRIMARY KEY,company_id uuid,merchant_id uuid);" +
    "CREATE TABLE expenses(id uuid PRIMARY KEY,expense_name text); CREATE TABLE expense_deductions(id uuid PRIMARY KEY,expense_id uuid);" +
    "ALTER TABLE payment_splits ENABLE ROW LEVEL SECURITY; ALTER TABLE cash_boxes ENABLE ROW LEVEL SECURITY;" +
    "CREATE POLICY report_splits ON payment_splits FOR SELECT TO authenticated USING (cash_box_id::text<>COALESCE(NULLIF(current_setting('test.hidden_box',true),''),'hidden'));" +
    "CREATE POLICY report_boxes ON cash_boxes FOR SELECT TO authenticated USING (id::text<>COALESCE(NULLIF(current_setting('test.hidden_box',true),''),'hidden'));" +
    "GRANT USAGE ON SCHEMA public,auth TO authenticated; GRANT SELECT ON ALL TABLES IN SCHEMA public TO authenticated;"
  );
  const migration = file => readFileSync(new URL("../supabase/migrations/" + file, import.meta.url), "utf8");
  await db.exec(migration("20261104144431_treasury_ledger_page.sql"));
  const agentVisibility = migration("20261222090000_hide_inactive_agents_in_treasury_ledger_page.sql");
  await db.exec(agentVisibility);
  await db.exec(agentVisibility);
  const companyVisibility = migration("20261222173000_hide_inactive_companies_in_treasury_ledger_page.sql");
  await db.exec(companyVisibility);
  await db.exec(companyVisibility);
  const partyVisibility = migration("20261223082000_hide_inactive_merchants_and_suppliers_in_treasury_ledger_page.sql");
  await db.exec(partyVisibility);
  await db.exec(partyVisibility);
  const ranges = (await db.query("SELECT to_char(now() AT TIME ZONE 'Africa/Cairo','YYYY-MM') AS current,to_char((now() AT TIME ZONE 'Africa/Cairo')-interval '1 month','YYYY-MM') AS previous,to_char((now() AT TIME ZONE 'Africa/Cairo')+interval '1 month','YYYY-MM') AS next")).rows[0];
  ({current,previous,next}=ranges);
});
beforeEach(async () => {
  await db.exec("RESET ROLE; TRUNCATE payment_splits,cash_boxes,agents,transactions,issuing_companies,company_transactions,merchants,merchant_cash_collections,currency_suppliers,currency_supplier_transactions,investors,investor_transactions,usd_treasury_transactions,expenses,expense_deductions");
  await db.query("SELECT set_config('request.jwt.claim.sub',$1,false),set_config('test.report_access','true',false),set_config('test.hidden_box','',false)",[uid]);
});
after(async()=>db.close());
async function insert(table,row) {
  const keys=Object.keys(row);
  await db.query("INSERT INTO "+table+" ("+keys.join(",")+") VALUES ("+keys.map((_,i)=>"$"+(i+1)).join(",")+")",Object.values(row));
}
const box = (n,balance=0,currency="EGP")=>insert("cash_boxes",{id:id(n),name:n===1?"خزينة إنستا الشركة":"خزينة الدولار",currency,balance});
const split = (n,amount,direction,month,options={})=>insert("payment_splits",{
  id:id(n),cash_box_id:id(1),amount,direction,currency:"EGP",method:"إنستاباي",source_table:"transactions",source_id:id(n),
  created_at:month+"-02T12:00:00Z",...options,
});
async function page(args={}) {
  await db.exec("SET ROLE authenticated");
  try {
    return (await db.query("SELECT public.get_treasury_ledger_page($1::uuid[],$2,$3,$4,$5::uuid,$6,$7,$8,$9) AS result",[
      args.ids||[id(1)],args.scope||"current",args.month||null,args.page||0,args.box||null,
      args.direction||null,args.search||"",args.operations||false,args.kind||null,
    ])).rows[0].result;
  } finally {await db.exec("RESET ROLE");}
}
test("1205 movements stay reachable as 50-row server pages with stable balances",async()=>{
  await box(1,1205);
  await db.query("INSERT INTO payment_splits SELECT ('00000000-0000-4000-8000-'||lpad((n+100)::text,12,'0'))::uuid,$1,1,'EGP','in','إنستاباي','transactions',NULL,$2::timestamptz+(n||' seconds')::interval,NULL FROM generate_series(1,1205) n",[id(1),current+"-01T12:00:00Z"]);
  const first=await page();const second=await page({page:1});const last=await page({page:24});
  assert.equal(first.rows.length,50);assert.equal(second.rows.length,50);assert.equal(last.rows.length,5);
  assert.equal(first.total,1205);assert.equal(first.rows[0].balanceAfter,1205);assert.equal(second.rows[0].balanceAfter,1155);assert.equal(last.rows.at(-1).balanceAfter,1);
  assert.equal(new Set([...first.rows,...second.rows,...last.rows].map(r=>r.id)).size,105);
  assert.equal((await page({page:1000})).page,24);
});
test("archive, direction, future and currency filters never reset historical balances",async()=>{
  await box(1,87);await box(2,15,"USD");
  await split(10,100,"in",previous);
  await split(11,40,"out",current,{created_at:current+"-02T12:00:00Z"});
  await split(12,20,"in",current,{created_at:current+"-03T12:00:00Z"});
  await split(13,7,"in",next);
  await split(14,9,"out",current,{cancelled_at:current+"-03T12:00:00Z"});
  await split(15,15,"in",current,{cash_box_id:id(2),currency:"USD"});
  const all=await page({ids:[id(1),id(2)]});
  assert.equal(all.total,3);assert.equal(all.archivedCount,1);assert.equal(all.upcomingCount,1);
  assert.equal(all.rows.find(r=>r.id===id(12)).balanceAfter,80);
  assert.equal(all.rows.find(r=>r.id===id(15)).balanceAfter,15);
  assert.equal((await page({direction:"out"})).rows[0].balanceAfter,60);
  assert.equal((await page({scope:"archive",month:previous})).rows[0].balanceAfter,100);
  assert.equal((await page({scope:"upcoming"})).rows[0].balanceAfter,87);
});
test("party-name search happens across the selected period before page slicing",async()=>{
  await box(1,60);
  for(let n=1;n<=60;n++)await split(n+100,1,"in",current);
  await insert("agents",{id:id(900),name:"عميل بحث مميز"});
  await insert("transactions",{id:id(101),agent_id:id(900)});
  const result=await page({search:"عميل بحث مميز"});
  assert.equal(result.total,1);assert.equal(result.rows[0].id,id(101));assert.equal(result.rows[0].counterparty,"عميل بحث مميز");
  assert.equal((await page({search:"%_'; DROP TABLE payment_splits; --"})).total,0);
});
test("deactivation hides a treasury counterparty name and search hit while keeping the same cash movement and balance", async () => {
  const agentId = id(900);
  const name = "وكيل سابق مميز";
  await box(1, 100);
  await insert("agents", { id: agentId, name });
  await insert("transactions", { id: id(10), agent_id: agentId });
  await split(10, 100, "in", current);
  const before = await page({ search: name });
  assert.equal(before.rows[0].counterparty, name);

  await db.query("UPDATE agents SET status='غير نشط' WHERE id=$1", [agentId]);
  const hidden = await page();
  assert.equal(hidden.total, 1);
  assert.deepEqual(hidden.rows[0], { ...before.rows[0], counterparty: "حركة وكيل" });
  assert.equal((await page({ search: name })).total, 0);

  await db.query("UPDATE agents SET status='نشط' WHERE id=$1", [agentId]);
  assert.deepEqual(await page({ search: name }), before);
});
test("inactive issuing companies disappear from both treasury name sources while history and balances are retained", async () => {
  const companyId = id(902);
  const name = "شركة إصدار سابقة";
  const activeName = "شركة إصدار أخرى";
  await box(1, 100);
  await box(2, -40, "USD");
  await insert("issuing_companies", { id: companyId, company_name: name });
  await insert("issuing_companies", { id: id(903), company_name: activeName });
  await insert("company_transactions", { id: id(10), company_id: companyId });
  await insert("usd_treasury_transactions", { id: id(11), company_id: companyId });
  await insert("company_transactions", { id: id(12), company_id: id(903) });
  await split(10, 90, "in", current, { source_table: "company_transactions" });
  await split(11, 40, "out", current, { cash_box_id: id(2), currency: "USD", source_table: "usd_treasury_transactions" });
  await split(12, 10, "in", current, { source_table: "company_transactions" });
  const options = { ids: [id(1), id(2)] };
  const before = await page(options);
  assert.equal((await page({ ...options, search: name })).total, 2);
  assert.equal((await page({ ...options, search: activeName })).total, 1);

  await db.query("UPDATE issuing_companies SET status = 'غير نشط' WHERE id = $1", [companyId]);
  assert.equal((await page({ ...options, search: name })).total, 0);
  assert.equal((await page({ ...options, search: activeName })).total, 1);
  const hidden = await page(options);
  assert.equal(hidden.total, before.total);
  for (const [rowId, label] of [[id(10), "حركة شركة صادرة"], [id(11), "حركة خزينة دولارية"]]) {
    const original = before.rows.find(({ id }) => id === rowId);
    const currentRow = hidden.rows.find(({ id }) => id === rowId);
    assert.equal(original.counterparty, name);
    assert.deepEqual(currentRow, { ...original, counterparty: label });
  }
  await db.query("UPDATE issuing_companies SET status = 'نشط' WHERE id = $1", [companyId]);
  assert.equal((await page({ ...options, search: name })).total, 2);
});

test("deactivation masks all three merchant and supplier treasury labels and keeps current and archived balances", async () => {
  const merchantId = id(904);
  const supplierId = id(905);
  const merchantName = "تاجر كاش تاريخي";
  const supplierName = "مورد صرف تاريخي";
  await box(1, 100);
  await insert("merchants", { id: merchantId, merchant_name: merchantName });
  await insert("currency_suppliers", { id: supplierId, name: supplierName });
  await insert("merchant_cash_collections", { id: id(10), merchant_id: merchantId });
  await insert("usd_treasury_transactions", { id: id(11), merchant_id: merchantId });
  await insert("currency_supplier_transactions", { id: id(12), supplier_id: supplierId });
  await split(10, 30, "in", current, { source_table: "merchant_cash_collections" });
  await split(11, 20, "out", current, { source_table: "usd_treasury_transactions" });
  await split(12, 90, "in", previous, { source_table: "currency_supplier_transactions" });
  const archive = { scope: "archive", month: previous };
  const currentBefore = await page();
  const archiveBefore = await page(archive);
  assert.equal((await page({ search: merchantName })).total, 2);
  assert.equal((await page({ ...archive, search: supplierName })).total, 1);

  await db.query("UPDATE merchants SET status = 'غير نشط' WHERE id = $1", [merchantId]);
  await db.query("UPDATE currency_suppliers SET status = 'غير نشط' WHERE id = $1", [supplierId]);
  const mask = {
    [id(10)]: "حركة تاجر كاش",
    [id(11)]: "حركة خزينة دولارية",
    [id(12)]: "حركة مورد عملة",
  };
  for (const [options, before] of [[{}, currentBefore], [archive, archiveBefore]]) {
    const after = await page(options);
    assert.deepEqual(after, { ...before, rows: before.rows.map((row) => ({ ...row, counterparty: mask[row.id] })) });
  }
  assert.equal((await page({ search: merchantName })).total, 0);
  assert.equal((await page({ ...archive, search: supplierName })).total, 0);

  await db.query("UPDATE merchants SET status = 'نشط' WHERE id = $1", [merchantId]);
  await db.query("UPDATE currency_suppliers SET status = 'نشط' WHERE id = $1", [supplierId]);
  assert.deepEqual(await page(), currentBefore);
  assert.deepEqual(await page(archive), archiveBefore);
});

test("transfers are two ledger legs but one operation, including destination filter",async()=>{
  await box(1,0);await box(2,10);
  await split(20,10,"out",current,{source_table:"cash_box_transfer",source_id:id(500)});
  await split(21,10,"in",current,{cash_box_id:id(2),source_table:"cash_box_transfer",source_id:id(500)});
  assert.equal((await page({ids:[id(1),id(2)]})).total,2);
  const result=await page({ids:[id(1),id(2)],operations:true,box:id(2)});
  assert.equal(result.total,1);assert.equal(result.rows[0].from,"خزينة إنستا الشركة");assert.equal(result.rows[0].to,"خزينة الدولار");
});
test("Cairo month boundary uses the local date even when UTC is previous month",async()=>{
  await box(1,1);
  await db.query("INSERT INTO payment_splits(id,cash_box_id,amount,currency,direction,created_at) VALUES($1,$2,1,'EGP','in',(($3||'-01 00:15:00')::timestamp AT TIME ZONE 'Africa/Cairo'))",[id(10),id(1),current]);
  assert.equal((await page()).total,1);assert.equal((await page({scope:"archive"})).total,0);
});
test("RPC requires report permission and authentication, and retains table RLS",async()=>{
  await box(1,1);await box(2,2);
  await split(10,1,"in",current);await split(11,2,"in",current,{cash_box_id:id(2)});
  await db.query("SELECT set_config('test.hidden_box',$1,false)",[id(2)]);
  assert.equal((await page({ids:[id(1),id(2)]})).total,1);
  await db.exec("SELECT set_config('test.report_access','false',false)");
  await assert.rejects(page(),/صلاحية/);
  await db.exec("SELECT set_config('test.report_access','true',false),set_config('request.jwt.claim.sub','',false)");
  await assert.rejects(page(),/صلاحية/);
});
test("read-only transactions succeed and never alter cash boxes or splits",async()=>{
  await box(1,10);await split(10,10,"in",current);
  await db.exec("BEGIN READ ONLY");
  await page();await db.exec("ROLLBACK");
  assert.equal((await db.query("SELECT balance::text AS value FROM cash_boxes")).rows[0].value,"10");
  assert.equal(Number((await db.query("SELECT count(*) AS value FROM payment_splits")).rows[0].value),1);
});
