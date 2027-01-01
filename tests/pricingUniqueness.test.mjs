import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { loadTsModule } from "./helpers/loadTsModule.mjs";
import { pricingRuleKey } from "../src/lib/pricingRuleKey.ts";

const A="10000000-0000-4000-8000-000000000001", B="10000000-0000-4000-8000-000000000002", C="10000000-0000-4000-8000-000000000003";
const migration=n=>readFileSync(new URL("../supabase/migrations/"+n,import.meta.url),"utf8");
const unique=migration("20270101034000_unique_company_pricing_factors.sql");
async function setup(apply=true){
 const db=new PGlite();
 await db.exec("CREATE ROLE authenticated; CREATE ROLE service_role; CREATE ROLE anon; CREATE SCHEMA auth; CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE SQL AS $$ SELECT '10000000-0000-4000-8000-000000000010'::uuid $$; CREATE TABLE issuing_companies(id uuid PRIMARY KEY,status text); CREATE FUNCTION public.app_permission_allowed(text,text) RETURNS boolean LANGUAGE SQL AS $$ SELECT current_setting('test.permission',true) IS DISTINCT FROM 'denied' AND ($2 <> 'delete' OR current_setting('test.permission',true) IS DISTINCT FROM 'no-delete') $$;");
 const initial=migration("20260626173246_f8cfc2ba-d9f3-4d80-99a8-645c6bf900c7.sql");
 await db.exec(initial.slice(initial.indexOf("CREATE TABLE IF NOT EXISTS public.company_pricing_rules"),initial.indexOf("-- 6) Drop old pricing table")));
 await db.exec(migration("20260704122926_c0892456-35b5-4b60-8a0d-94266ca19286.sql"));
 for(const id of [A,B,C]) await db.query("INSERT INTO issuing_companies VALUES ($1,'نشط')",[id]);
 await db.exec("GRANT SELECT ON issuing_companies TO authenticated; GRANT USAGE ON SCHEMA auth TO authenticated; GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated;");
 if(apply) await db.exec(unique);
 return db;
}
const base={company_id:A,service_type:"تذكرة",agent_tier:"A",company_price:100,commission_type:"fixed",commission_value:10,currency:"EGP"};
async function insert(db,patch={}){const r={...base,...patch},ks=Object.keys(r);return db.query("INSERT INTO company_pricing_rules("+ks.join(",")+") VALUES ("+ks.map((_,i)=>"$"+(i+1)).join(",")+") RETURNING *",Object.values(r));}
const count=async(db)=>Number((await db.query("SELECT count(*) n FROM company_pricing_rules")).rows[0].n);
test("database rejects identical factors on insert/update, even null versus empty or different currency/price",async()=>{
 const db=await setup();try{
  const first=(await insert(db)).rows[0];
  for(const patch of [{},{departure_from:"",destination:"",airline:"",status:"",passenger_type:""},{currency:"USD",company_price:999},{commission_type:"percentage",commission_value:30}])
   await assert.rejects(insert(db,patch),e=>e.code==="23505");
  const variants=[{company_id:B},{service_type:"موافقة"},{agent_tier:"B"},{departure_from:"القاهرة"},{destination:"بنغازي"},{airline:"برنيق"},{approval_company_id:B},{status:"سريع"},{passenger_type:"طفل"}];
  for(const patch of variants) {const r=(await insert(db,patch)).rows[0];assert.notEqual(pricingRuleKey(r),pricingRuleKey(first));}
  const other=(await db.query("SELECT id FROM company_pricing_rules WHERE company_id=$1 AND passenger_type='طفل'",[A])).rows[0].id;
  await assert.rejects(db.query("UPDATE company_pricing_rules SET passenger_type='' WHERE id=$1",[other]),e=>e.code==="23505");
  const updated=(await db.query("UPDATE company_pricing_rules SET company_price=200 WHERE id=$1 RETURNING agent_price",[first.id])).rows[0];
  assert.equal(Number(updated.agent_price),210); assert.equal(await count(db),10);
 }finally{await db.close()}
});
test("migration refuses legacy duplicates without deleting or choosing their prices",async()=>{
 const db=await setup(false);try{
  await insert(db);await insert(db,{departure_from:"",company_price:999});
  await assert.rejects(db.exec(unique),e=>e.code==="23505");
  await db.exec("ROLLBACK");
  assert.equal(await count(db),2);
  const prices=(await db.query("SELECT company_price FROM company_pricing_rules ORDER BY company_price")).rows.map(r=>Number(r.company_price));
  assert.deepEqual(prices,[100,999]);
 }finally{await db.close()}
});
test("company merge skips existing target prices; replace is confirmed server transaction, permission-checked, and rollback-safe",async()=>{
 const db=await setup();try{
  await insert(db);await insert(db,{agent_tier:"B",company_price:200});
  await insert(db,{company_id:B,company_price:999});
  await db.exec("SET ROLE authenticated");
  const copy=async(replace=false,service=null)=> (await db.query("SELECT public.copy_company_pricing_rules_atomic($1,$2,$3,$4) result",[A,B,service,replace])).rows[0].result;
  assert.deepEqual(await copy(),{inserted:1,skipped:1,deleted:0});
  assert.equal(Number((await db.query("SELECT company_price FROM company_pricing_rules WHERE company_id=$1 AND agent_tier='A'",[B])).rows[0].company_price),999);
  await db.exec("SET test.permission='denied'"); await assert.rejects(copy(),e=>e.code==="42501");
  await db.exec("SET test.permission='no-delete'"); await assert.rejects(copy(true),e=>e.code==="42501");
  await db.exec("RESET test.permission");
  await assert.rejects(copy(true,"missing"),/لا توجد أسعار/);assert.equal(await count(db),4);
  await db.exec("RESET ROLE");
  // Force a failure only during the target INSERT, after the replace DELETE.
  await db.exec("CREATE FUNCTION reject_target_price() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.company_id='"+B+"'::uuid THEN RAISE EXCEPTION 'test forced insert failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER reject_target_price BEFORE INSERT ON company_pricing_rules FOR EACH ROW EXECUTE FUNCTION reject_target_price(); SET ROLE authenticated;");
  await assert.rejects(copy(true),/test forced insert failure/);
  assert.equal(await count(db),4);
  assert.equal(Number((await db.query("SELECT company_price FROM company_pricing_rules WHERE company_id=$1 AND agent_tier='A'",[B])).rows[0].company_price),999);
  await db.exec("RESET ROLE; DROP TRIGGER reject_target_price ON company_pricing_rules; SET ROLE authenticated;");
  assert.deepEqual(await copy(true),{inserted:2,skipped:0,deleted:2});
  assert.equal(Number((await db.query("SELECT company_price FROM company_pricing_rules WHERE company_id=$1 AND agent_tier='A'",[B])).rows[0].company_price),100);
 }finally{await db.close()}
});
test("legacy identical pricing factors fail closed during explicit price lookup",async()=>{
 const rules=[{...base,agent_price:110},{...base,departure_from:"",company_price:200,agent_price:210}];
 const q={select(){return q},eq(){return q},then(resolve){return Promise.resolve({data:rules}).then(resolve)}};
 const {resolveAgentPrice}=loadTsModule("src/lib/pricingMatch.ts",{"./pricingRuleKey":loadTsModule("src/lib/pricingRuleKey.ts"),"@/integrations/supabase/client":{supabase:{from(){return q}}}});
 const result=await resolveAgentPrice(base); assert.equal(result.rule,null);assert.match(result.reason,/أكثر من سعر/);
});
