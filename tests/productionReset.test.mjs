import test, { before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import {
  RESET_OPERATIONAL_TABLES, RESET_CORE_TABLES, RESET_WIPE_TABLES,
  RESET_PRESERVED_TABLES, requireResetProof,
} from "../src/lib/production-reset-contract.ts";

const db = new PGlite(); // isolated disposable PostgreSQL, no cloud credentials
const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const migration = (p) => read("supabase/migrations/" + p + ".sql");
const resetSql = migration("20270101000500_production_reset_scope_atomic");
const id = (n) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const admin = id(1), regular = id(2), agent = id(10), company = id(11), merchant = id(12), supplier = id(13), investor = id(14), box = id(15);
const all = [...RESET_WIPE_TABLES, ...RESET_PRESERVED_TABLES];
const phrase = "تهيئة الإنتاج نهائياً";
const count = async (t) => (await db.query(`SELECT count(*)::integer AS n FROM public.${t}`)).rows[0].n;
const rows = async (t) => (await db.query(`SELECT to_jsonb(t) AS row FROM public.${t} t ORDER BY to_jsonb(t)::text`)).rows.map((r) => r.row);

before(async () => {
  // Reuse existing real ledger/execution schema fixture and extend it with
  // the current production reset tables, FK links and protected cash trigger.
  await db.exec(read("tests/fixtures/executionSaveDatabase.sql"));
  await db.exec(`
    CREATE TYPE public.app_role AS ENUM ('admin','user');
    CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE TABLE public.user_roles(user_id uuid REFERENCES auth.users(id),role public.app_role,PRIMARY KEY(user_id,role));
    CREATE FUNCTION public.has_role(uuid,public.app_role) RETURNS boolean LANGUAGE sql STABLE
      AS $$ SELECT EXISTS(SELECT 1 FROM public.user_roles WHERE user_id=$1 AND role=$2) $$;
    CREATE TABLE public.agents(id uuid PRIMARY KEY,name text,opening_debit numeric DEFAULT 0,opening_credit numeric DEFAULT 0,
      opening_date date,opening_note text,opening_currency text DEFAULT 'EGP',status text DEFAULT 'نشط');
    CREATE TABLE public.issuing_companies(LIKE public.agents INCLUDING ALL);
    CREATE TABLE public.merchants(LIKE public.agents INCLUDING ALL);
    CREATE TABLE public.currency_suppliers(LIKE public.agents INCLUDING ALL);
    CREATE TABLE public.investors(id uuid PRIMARY KEY,name text);
    CREATE TABLE public.profiles(id uuid PRIMARY KEY REFERENCES auth.users(id),agent_id uuid REFERENCES public.agents(id),is_super_admin boolean,is_active boolean DEFAULT true,invite_accepted boolean DEFAULT true);
    CREATE TABLE public.app_settings(key text PRIMARY KEY,value jsonb);
    CREATE TABLE public.system_dropdown_options(id uuid PRIMARY KEY,value text);
    CREATE TABLE public.backup_logs(id uuid PRIMARY KEY,file_path text);
    CREATE TABLE public.cash_boxes(id uuid PRIMARY KEY,name text,currency text,balance numeric DEFAULT 0,opening_balance numeric DEFAULT 0,
      opening_date date,opening_note text,updated_at timestamptz,is_active boolean DEFAULT true);
    CREATE TABLE public.company_pricing_rules(id uuid PRIMARY KEY,company_id uuid REFERENCES public.issuing_companies(id) ON DELETE CASCADE,price numeric);
    CREATE TABLE public.expenses(id uuid PRIMARY KEY,merchant_id uuid REFERENCES public.merchants(id),amount numeric);
    CREATE TABLE public.expense_deductions(id uuid PRIMARY KEY,expense_id uuid REFERENCES public.expenses(id),amount numeric);
    CREATE TABLE public.merchant_cash_collections(id uuid PRIMARY KEY,merchant_id uuid REFERENCES public.merchants(id),expense_id uuid REFERENCES public.expenses(id),amount numeric,source_service_type text);
    CREATE TABLE public.investor_transactions(id uuid PRIMARY KEY,investor_id uuid REFERENCES public.investors(id),amount numeric);
    CREATE TABLE public.currency_supplier_transactions(id uuid PRIMARY KEY,supplier_id uuid REFERENCES public.currency_suppliers(id),sold_amount numeric);
    CREATE TABLE public.usd_treasury_transactions(id uuid PRIMARY KEY, cash_box_id uuid REFERENCES public.cash_boxes(id), amount numeric);
    CREATE TABLE public.import_batches(id uuid PRIMARY KEY);
    CREATE TABLE public.activity_logs(id uuid PRIMARY KEY);
    ALTER TABLE public.transactions ADD FOREIGN KEY(agent_id) REFERENCES public.agents(id), ADD FOREIGN KEY(merchant_id) REFERENCES public.merchants(id);
    ALTER TABLE public.company_transactions ADD FOREIGN KEY(company_id) REFERENCES public.issuing_companies(id);
    ALTER TABLE public.submissions ADD FOREIGN KEY(agent_id) REFERENCES public.agents(id);
    ALTER TABLE public.executions ADD FOREIGN KEY(agent_id) REFERENCES public.agents(id), ADD FOREIGN KEY(submission_id) REFERENCES public.submissions(id);
    ALTER TABLE public.payment_splits ADD cash_box_id uuid REFERENCES public.cash_boxes(id), ADD direction text, ADD currency text,
      ADD cancelled_at timestamptz, ADD transaction_id uuid REFERENCES public.transactions(id);
    GRANT USAGE ON SCHEMA public,auth TO authenticated,service_role;
    GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO authenticated,service_role;
    CREATE POLICY payment_insert ON public.payment_splits FOR INSERT TO authenticated WITH CHECK(true);
    CREATE POLICY payment_select ON public.payment_splits FOR SELECT TO authenticated USING(true);
    CREATE FUNCTION public.reset_production_business_data(text,uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
    GRANT EXECUTE ON FUNCTION public.reset_production_business_data(text,uuid) TO authenticated;
  `);
  const edit = migration("20261017234044_financial_edit_consistency");
  await db.exec(edit.slice(edit.indexOf("CREATE OR REPLACE FUNCTION public.apply_payment_split_to_cash_box()"),edit.indexOf("-- Same financial edit RPC")));
  await db.exec("CREATE TRIGGER payment_splits_balance_sync AFTER INSERT OR UPDATE OR DELETE ON public.payment_splits FOR EACH ROW EXECUTE FUNCTION public.apply_payment_split_to_cash_box()");
  await db.exec(migration("20260704004009_00e2959b-35d5-48e0-a1de-d9ad12a2bd58"));
  await db.exec(migration("20260619151115_7b2aedf6-3586-46d8-9a2a-1138c4089258"));
  await db.exec("CREATE TRIGGER trg_prevent_issuing_company_delete BEFORE DELETE ON public.issuing_companies FOR EACH ROW EXECUTE FUNCTION public.prevent_issuing_company_delete_if_used()");
  // Actual atomic writer and its latest public validation wrapper.
  await db.exec(migration("20260830007200_financial_atomic_validation_hardening"));
  await db.exec("CREATE SCHEMA financial_internal; GRANT USAGE ON SCHEMA financial_internal TO authenticated,service_role; ALTER FUNCTION public.execute_financial_atomic(uuid,text,jsonb,jsonb) SET SCHEMA financial_internal");
  await db.exec(migration("20261115224918_reject_same_account_transfers"));
  await db.exec(resetSql);
  await db.exec(resetSql); // idempotent migration, no destructive RPC invocation
});
after(() => db.close());

async function insert(t, data) {
  const keys = Object.keys(data);
  await db.query(`INSERT INTO public.${t}(${keys.join(",")}) VALUES(${keys.map((_,i)=>"$"+(i+1)).join(",")})`,Object.values(data));
}
beforeEach(async () => {
  await db.exec("RESET ROLE; TRUNCATE " + all.map(t=>"public."+t).join(",") + ",auth.users CASCADE");
  for (const u of [admin,regular]) {
    await db.query("INSERT INTO auth.users VALUES ($1)",[u]);
    await insert("user_roles",{user_id:u,role:u===admin?"admin":"user"});
  }
  for (const [t,k] of [["agents",agent],["issuing_companies",company],["merchants",merchant],["currency_suppliers",supplier]]) {
    await insert(t,{id:k,name:t,opening_debit:50,opening_credit:25,opening_date:"2026-12-01",opening_note:"old",opening_currency:"USD"});
  }
  await insert("investors",{id:investor,name:"Investor"});
  await insert("profiles",{id:admin,agent_id:agent,is_super_admin:true});
  await insert("profiles",{id:regular,agent_id:agent,is_super_admin:false});
  await insert("app_settings",{key:"branding",value:JSON.stringify({name:"test"})});
  await insert("system_dropdown_options",{id:id(16),value:"test"});
  await insert("backup_logs",{id:id(17),file_path:"backup"});
  await insert("cash_boxes",{id:box,name:"box",currency:"EGP",balance:100,opening_balance:100,opening_date:"2026-12-01",opening_note:"old"});
  await insert("company_pricing_rules",{id:id(18),company_id:company,price:500});
  await insert("expenses",{id:id(19),merchant_id:merchant,amount:20});
  await insert("expense_deductions",{id:id(20),expense_id:id(19),amount:20});
  await insert("merchant_cash_collections",{id:id(21),merchant_id:merchant,expense_id:id(19),amount:20});
  await insert("investor_transactions",{id:id(22),investor_id:investor,amount:20});
  await insert("currency_supplier_transactions",{id:id(23),supplier_id:supplier,sold_amount:20});
  await insert("usd_treasury_transactions",{id:id(24),cash_box_id:box,amount:20});
  await insert("submissions",{id:id(25),agent_id:agent,passenger_name:"Passenger"});
  await insert("executions",{id:id(26),agent_id:agent,submission_id:id(25),passenger_name:"Passenger"});
  await insert("transactions",{id:id(27),agent_id:agent,price:100,source_service_type:"opening_debit"});
  await insert("company_transactions",{id:id(28),company_id:company,price:100,source_service_type:"opening_credit"});
  // Active incoming then an outgoing spend: per-split reversal could produce
  // a transient negative balance. Cancelled rows must also disappear.
  await insert("payment_splits",{id:id(29),transaction_id:id(27),cash_box_id:box,direction:"in",currency:"EGP",amount:100});
  await insert("payment_splits",{id:id(30),transaction_id:id(27),cash_box_id:box,direction:"out",currency:"EGP",amount:190});
  await insert("payment_splits",{id:id(31),cash_box_id:box,direction:"in",currency:"EGP",amount:50,cancelled_at:"2026-12-31"});
  await insert("financial_operation_requests",{operation_id:id(32),fingerprint:"old",result:JSON.stringify({ok:true}),created_by:admin});
  await insert("financial_audit_log",{id:id(33),table_name:"transactions",record_id:id(27),action:"edit"});
  await insert("import_batches",{id:id(34)});
  await insert("activity_logs",{id:id(35)});
  await db.exec("SELECT set_config('request.jwt.claim.sub','',false)");
});
async function asRole(role, action) {
  await db.exec("SET ROLE " + role);
  try { return await action(); } finally { await db.exec("RESET ROLE"); }
}
async function reset(scope, user=admin, confirmation=phrase, role="service_role") {
  return asRole(role, async () => (await db.query(
    "SELECT public.reset_production_business_data($1,$2,$3) AS result",[confirmation,user,scope])).rows[0].result);
}
async function snapshot() {
  return Object.fromEntries(await Promise.all(all.map(async t=>[t,await rows(t)])));
}
async function assertCashZero() {
  const [b] = await rows("cash_boxes");
  assert.equal(Number(b.balance),0);
  assert.equal(Number(b.opening_balance),0);
  assert.equal(b.opening_date,null);
  assert.equal(b.opening_note,null);
  assert.equal((await db.query("SELECT tgenabled FROM pg_trigger WHERE tgname='payment_splits_balance_sync'")).rows[0].tgenabled,"O");
}
async function assertNewOperation() {
  // Repeat the old operation_id only after the reset, using the current
  // atomic writer. It must post a real new row, not replay retired request data.
  await db.query("SELECT set_config('request.jwt.claim.sub',$1,false)",[admin]);
  const payload = [{table:"payment_splits",row:{id:id(50),cash_box_id:box,direction:"in",currency:"EGP",amount:75,source_table:"manual"}}];
  const save = () => asRole("authenticated",async () => (await db.query(
    "SELECT public.execute_financial_atomic($1,$2,$3,$4) AS result",
    [id(32),"new",JSON.stringify(payload),JSON.stringify({new:true})])).rows[0].result);
  assert.equal((await save()).reused,false);
  assert.equal((await save()).reused,true);
  assert.equal(await count("financial_operation_requests"),1);
  assert.equal(await count("payment_splits"),1);
  assert.equal(Number((await rows("cash_boxes"))[0].balance),75);
  const invalid = [{table:"payment_splits",row:{id:id(51),cash_box_id:box,direction:"out",currency:"EGP",amount:80,source_table:"manual"}}];
  await assert.rejects(asRole("authenticated",()=>db.query(
    "SELECT public.execute_financial_atomic($1,$2,$3,$4)",[id(51),"bad",JSON.stringify(invalid),"{}"])));
  assert.equal(await count("payment_splits"),1);
  assert.equal(Number((await rows("cash_boxes"))[0].balance),75);
}
test("partial scope wipes operations, preserves core records/pricing/user links, resets balances and permits new financial operations",async()=>{
  const before=await snapshot();
  const proof=await reset(false);
  const verified=requireResetProof(proof,false);
  assert.equal(verified.totalDeleted,17); // 15 tables, payment_splits has 3
  for (const t of RESET_OPERATIONAL_TABLES) assert.equal(await count(t),0,t);
  for (const t of RESET_CORE_TABLES) assert.equal(await count(t),1,t);
  assert.deepEqual(await rows("company_pricing_rules"),before.company_pricing_rules);
  assert.deepEqual(await rows("profiles"),before.profiles);
  for (const t of ["agents","issuing_companies","merchants","currency_suppliers"]) {
    const [r]=await rows(t); assert.equal(r.id,before[t][0].id); assert.equal(r.name,before[t][0].name);
    assert.equal(Number(r.opening_debit),0); assert.equal(Number(r.opening_credit),0);
    assert.equal(r.opening_date,null); assert.equal(r.opening_note,null);
    assert.equal(r.opening_currency,"USD");
  }
  for (const t of RESET_PRESERVED_TABLES.filter(t=>t!=="cash_boxes")) assert.deepEqual(await rows(t),before[t],t);
  await assertCashZero();
  await assertNewOperation();
});
test("full scope removes all core data and detaches links but preserves users/configuration and supports new operations",async()=>{
  const before=await snapshot();
  const proof=await reset(true);
  requireResetProof(proof,true);
  for (const t of RESET_WIPE_TABLES) assert.equal(await count(t),0,t);
  for (const t of RESET_PRESERVED_TABLES.filter(t=>!["profiles","cash_boxes"].includes(t))) assert.deepEqual(await rows(t),before[t],t);
  assert.deepEqual(await rows("profiles"),before.profiles.map(p=>({...p,agent_id:null})));
  assert.equal((await db.query("SELECT count(*)::integer AS n FROM auth.users")).rows[0].n,2);
  await assertCashZero();
  await assertNewOperation();
});
test("invalid scope or confirmation, non-admin, and direct frontend calls all fail closed",async()=>{
  const before=await snapshot();
  await assert.rejects(reset(null),/CONFIRM_MISMATCH/);
  await assert.rejects(reset(true,admin,"wrong"),/CONFIRM_MISMATCH/);
  await assert.rejects(reset(true,regular),/FORBIDDEN/);
  await db.query("UPDATE public.profiles SET is_active=false WHERE id=$1",[admin]);
  await assert.rejects(reset(true),/FORBIDDEN/);
  await db.query("UPDATE public.profiles SET is_active=true WHERE id=$1",[admin]);
  for(const role of ["anon","authenticated"]) await assert.rejects(reset(true,admin,phrase,role),/permission denied/);
  await assert.rejects(db.query("SELECT public.reset_production_business_data($1,$2)",[phrase,admin]),/does not exist/);
  assert.deepEqual(await snapshot(),before);
});
test("forced late failure rolls back every deletion and cash/trigger changes",async()=>{
  const before=await snapshot();
  await db.exec(`CREATE FUNCTION public.test_abort_reset() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced late reset failure'; END; $$;
    CREATE TRIGGER test_abort_reset BEFORE UPDATE ON public.cash_boxes FOR EACH ROW EXECUTE FUNCTION public.test_abort_reset()`);
  try { await assert.rejects(reset(true),/forced late reset failure/); }
  finally { await db.exec("DROP TRIGGER test_abort_reset ON public.cash_boxes; DROP FUNCTION public.test_abort_reset()"); }
  assert.deepEqual(await snapshot(),before);
  assert.equal((await db.query("SELECT tgenabled FROM pg_trigger WHERE tgname='payment_splits_balance_sync'")).rows[0].tgenabled,"O");
});
test("unknown schema or disabled payment trigger refuses reset before deleting anything",async()=>{
  const before=await snapshot();
  await db.exec("CREATE TABLE public.future_financial_table(id uuid)");
  try { await assert.rejects(reset(false),/RESET_UNCLASSIFIED_TABLES/); }
  finally { await db.exec("DROP TABLE public.future_financial_table"); }
  await db.exec("ALTER TABLE public.payment_splits DISABLE TRIGGER payment_splits_balance_sync");
  try { await assert.rejects(reset(true),/RESET_PAYMENT_TRIGGER_NOT_READY/); }
  finally { await db.exec("ALTER TABLE public.payment_splits ENABLE TRIGGER payment_splits_balance_sync"); }
  assert.deepEqual(await snapshot(),before);
});
test("reset proof rejects stale/missing/mismatched output and the three endpoints have one RPC",async()=>{
  const proof=await reset(false);
  assert.throws(()=>requireResetProof(proof,true));
  assert.throws(()=>requireResetProof({...proof,remaining:{...proof.remaining,financial_operation_requests:1}},false));
  assert.throws(()=>requireResetProof({...proof,preserved:{...proof.preserved,agents:0}},false));
  assert.throws(()=>requireResetProof(null,false));
  const server=read("src/lib/demo-data.functions.ts");
  assert.equal((server.match(/\.rpc\("reset_production_business_data"/g)||[]).length,1);
  assert.match(server,/runProductionReset\(sb, context\.userId, data\.wipeCoreEntities\)/);
  assert.match(server,/coreConfirmation\?\.trim\(\) !== "تأكيد"/);
  const backup=read("src/lib/backups.server.ts");
  assert.match(backup,/"financial_operation_requests",/);
  assert.match(backup,/"financial_audit_log",/);
  assert.match(backup,/if \(type === "emergency"\) throw e/);
});
