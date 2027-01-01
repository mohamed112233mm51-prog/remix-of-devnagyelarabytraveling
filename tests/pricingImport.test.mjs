import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as XLSX from "xlsx";
import { PGlite } from "@electric-sql/pglite";
import { getSpec, IMPORT_SPECS } from "../src/lib/dataImport/specs.ts";
import { pricingCompanyLookup, withPricingImportOptions } from "../src/lib/dataImport/pricingImportSpec.ts";
import { validateRows } from "../src/lib/dataImport/validate.ts";
import { suggestMapping } from "../src/lib/dataImport/mapper.ts";
import { buildPricingTemplate } from "../src/lib/dataImport/templates.ts";
import { parseFile } from "../src/lib/dataImport/parse.ts";
import { pricingRuleKey } from "../src/lib/pricingRuleKey.ts";
import { loadTsModule } from "./helpers/loadTsModule.mjs";

const companies = [
  {id:"10000000-0000-4000-8000-000000000001",company_name:"شركة أولى",status:"نشط"},
  {id:"10000000-0000-4000-8000-000000000002",company_name:"شركة ثانية",status:"نشط"},
  {id:"10000000-0000-4000-8000-000000000003",company_name:"شركة قديمة",status:"غير نشط"},
];
const options={service_type:["تذكرة طيران","موافقة أمنية"],agent_tier:["A","B"],departure_from:["برج العرب"],destination:["بنغازي"],airline:["البرنيق"],status:["سريع"],passenger_type:["طفل تحت 12","بالغ"]};
const base=getSpec("company_pricing_rules");
const spec=withPricingImportOptions(base,options);
const companyLookup=pricingCompanyLookup(companies);
const lookups={company:companyLookup,agent:new Map(),merchant:new Map(),investor:new Map()};
const context={companies,companyLookup,options,existingKeys:new Set()};
const headers=spec.fields.map(f=>f.label+(f.required?" *":""));
const mapping=suggestMapping(spec,headers);
const row=(patch={})=>({"اسم الشركة الصادرة *":"شركة أولى","نوع الخدمة *":"تذكرة طيران","شريحة الوكيل *":"A","جهة المغادرة":"برج العرب","الوجهة":"بنغازي","شركة الطيران":"البرنيق","جهة الموافقة":"شركة ثانية","حالة الموافقة":"سريع","نوع المسافر":"طفل تحت 12","سعر الشركة *":"١٬٢٠٠٫٥٠","نوع العمولة":"نسبة","قيمة العمولة":"10","العملة":"دولار",...patch});
const validate=(rows,keys=new Set(),m=mapping)=>validateRows(spec,rows,m,lookups,keys);

test("pricing is registered in the existing import module and maps all exact template headers",()=>{
 assert.equal(IMPORT_SPECS.filter(s=>s.id==="company_pricing_rules").length,1);
 assert.equal(spec.table,"company_pricing_rules");
 assert.equal(spec.createMissingLookups,false);
 assert.deepEqual(Object.values(mapping),headers);
 assert.equal(suggestMapping(spec,["اسم الشركة الصادرة *","نوع الخدمة *","سعر الوكيل"]).company_price,null);
 assert.equal(suggestMapping(spec,["اسم الشركة الصادرة *"]).approval_company,null);
});
test("template has a clean data sheet and actual active lookup values, roundtrips a real XLSX",async()=>{
 const wb=buildPricingTemplate(spec,context);
 assert.equal(wb.SheetNames[0],"تسعير الخدمات");
 assert.equal(XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]).length,0);
 const allowed=JSON.stringify(XLSX.utils.sheet_to_json(wb.Sheets["القوائم"],{header:1}));
 assert.ok(allowed.includes("شركة أولى") && !allowed.includes("شركة قديمة"));
 XLSX.utils.sheet_add_aoa(wb.Sheets[wb.SheetNames[0]],[headers.map(h=>row()[h]??"")],{origin:"A2"});
 const buf=XLSX.write(wb,{type:"buffer",bookType:"xlsx"});
 const parsed=await parseFile(new File([buf],"pricing.xlsx"));
 const output=validateRows(spec,parsed.rows,suggestMapping(spec,parsed.headers),lookups,new Set());
 assert.equal(output.validRows.length,1);
 assert.equal(output.validRows[0].company_price,1200.5);
 assert.equal(output.validRows[0].currency,"USD");
 assert.equal(output.validRows[0].approval_company_id,companies[1].id);
 assert.equal("agent_price" in output.validRows[0],false);
});
test("required fields, active companies, optional unknown factors and strict numbers fail closed",()=>{
 for(const patch of [
   {"اسم الشركة الصادرة *":"شركة قديمة"},{"اسم الشركة الصادرة *":"لا توجد"},{"جهة الموافقة":"غير موجودة"},{"جهة الموافقة":"شركة أولى"},{"نوع الخدمة *":"خطأ"},{"نوع المسافر":"غير موجود"},{"شريحة الوكيل *":"Z"},{"الوجهة":"خطأ"},{"حالة الموافقة":"منفذ"},{"سعر الشركة *":""},{"سعر الشركة *":"abc"},{"سعر الشركة *":"-50"},{"سعر الشركة *":"12,3"},{"سعر الشركة *":"100 USD"},{"قيمة العمولة":"10%"},{"نوع العمولة":"خطأ"},{"العملة":"EUR"},
 ]) {const v=validate([row(patch)]);assert.equal(v.validRows.length,0,JSON.stringify(patch));assert.equal(v.errors.length,1);}
});
test("optional blanks remain unrestricted and default zero commission/currency; no price field is synthesized",()=>{
 const r=validate([row({"جهة المغادرة":"","الوجهة":"","شركة الطيران":"","جهة الموافقة":"","حالة الموافقة":"","نوع المسافر":"","سعر الشركة *":"0","نوع العمولة":"","قيمة العمولة":"","العملة":""})]).validRows[0];
 assert.equal(r.company_price,0);assert.equal(r.commission_type,"percentage");assert.equal(r.commission_value,0);assert.equal(r.currency,"EGP");assert.equal(r.passenger_type,undefined);assert.equal(r.agent_price,undefined);
});
test("duplicates are determined only by the existing pricing factors, not currency or amount",()=>{
 const first=validate([row()]).validRows[0];
 const v=validate([row({"سعر الشركة *":"1500","العملة":"EGP"}),row({"شريحة الوكيل *":"B"}),row({"شريحة الوكيل *":"B","سعر الشركة *":"500"})],new Set([pricingRuleKey(first)]));
 assert.equal(v.duplicates,3);assert.equal(v.validRows.length,0);assert.deepEqual(v.duplicateDetails.map(d=>d.kind),["existing","conflict","conflict"]);
 assert.equal(pricingRuleKey({...first,airline:null}),pricingRuleKey({...first,airline:""}));
});
test("identical repeated rows import once; divergent prices are all held, regardless of order",()=>{
 const a=row(), b=row({"سعر الشركة *":"500"}), third=row({"شريحة الوكيل *":"B"});
 const exact=validate([a,a]); assert.equal(exact.validRows.length,1); assert.equal(exact.duplicates,1);
 assert.equal(exact.duplicateDetails[0].kind,"same");
 for(const rows of [[a,b,third],[b,a,third]]){
   const result=validate(rows);assert.equal(result.validRows.length,1);assert.equal(result.validRows[0].agent_tier,"B");
   assert.equal(result.duplicates,2);assert.deepEqual(result.duplicateDetails.map(d=>d.kind),["conflict","conflict"]);
 }
});
test("ambiguous company names and duplicated manual mappings are rejected",()=>{
 const map=pricingCompanyLookup([...companies,{id:"other",company_name:"شركة أولى",status:"نشط"}]);
 assert.equal(map.has("شركه اولي"),false);
 assert.equal(validateRows(spec,[row()],mapping,{...lookups,company:map},new Set()).validRows.length,0);
 assert.equal(validate([row()],new Set(),{...mapping,approval_company:mapping.company}).validRows.length,0);
});
test("pricing import refuses to auto-create reference entities",async()=>{
 const mod=loadTsModule("src/lib/dataImport/autoCreate.ts",{"@/integrations/supabase/client":{supabase:{from(){throw Error("must not write");}}},"@/lib/db":{patchLive(){throw Error("must not patch");}}});
 const result=await mod.autoCreateMissingLookups(spec,[row({"اسم الشركة الصادرة *":"مجهولة"})],mapping,lookups);
 assert.deepEqual(result.created,{});assert.equal(result.lookups,lookups);
});
test("new prices are calculated by the actual existing database trigger for both commission types",async()=>{
 const db=new PGlite();
 try{
  await db.exec("CREATE TABLE public.issuing_companies(id uuid PRIMARY KEY); CREATE ROLE authenticated; CREATE ROLE service_role;");
  const migration=readFileSync(new URL("../supabase/migrations/20260626173246_f8cfc2ba-d9f3-4d80-99a8-645c6bf900c7.sql",import.meta.url),"utf8");
  await db.exec(migration.slice(migration.indexOf("CREATE TABLE IF NOT EXISTS public.company_pricing_rules"),migration.indexOf("-- 6) Drop old pricing table")));
  await db.exec(readFileSync(new URL("../supabase/migrations/20260704122926_c0892456-35b5-4b60-8a0d-94266ca19286.sql",import.meta.url),"utf8"));
  for(const c of companies)await db.query("INSERT INTO issuing_companies VALUES ($1)",[c.id]);
  const rows=validate([row(),row({"شريحة الوكيل *":"B","نوع العمولة":"مبلغ ثابت","قيمة العمولة":"25","العملة":"EGP"})]).validRows;
  for(const r of rows){const keys=Object.keys(r);await db.query(`INSERT INTO company_pricing_rules(${keys.join(",")}) VALUES (${keys.map((_,i)=>"$"+(i+1)).join(",")})`,Object.values(r));}
  const result=await db.query("SELECT agent_tier,agent_price::text AS amount FROM company_pricing_rules ORDER BY agent_tier");
  assert.deepEqual(result.rows.map(r=>({...r,amount:Number(r.amount)})),[{agent_tier:"A",amount:1320.55},{agent_tier:"B",amount:1225.5}]);
 }finally{await db.close()}
});
test("import records exact IDs and undo checks deletion before marking the batch undone",async()=>{
 let rows=[], history=[], failDelete=false, failRecord=false, seq=0;
 const supabase={from(table){
  let method="select",payload,ids;
  const q={insert(v){method="insert";payload=v;return q},select(){return q},delete(){method="delete";return q},in(_k,v){ids=v;return q},update(v){method="update";payload=v;return q},eq(){return q},single(){return q},async then(resolve){
    if(table==="company_pricing_rules"){
      if(method==="insert"){const result=(Array.isArray(payload)?payload:[payload]).map(p=>({...p,id:String(++seq)}));rows.push(...result);return resolve({data:result.map(r=>({id:r.id})),error:null})}
      if(method==="delete"){if(!failDelete) rows=rows.filter(r=>!ids.includes(r.id));return resolve({error:null})}
      return resolve({data:rows.filter(r=>ids.includes(r.id)),error:null});
    }
    if(method==="insert"){if(failRecord)return resolve({error:{message:"denied"}});history.push(payload);return resolve({error:null})}
    if(method==="update"){history[0].undone_at=payload.undone_at;return resolve({data:{id:"batch"},error:null})}
  }};return q}};
 const mod=loadTsModule("src/lib/dataImport/insert.ts",{"@/integrations/supabase/client":{supabase},"@/lib/db":{patchLive(){throw Error("no financial cache")}},"@/lib/financialEngine.cancel":{},"@/lib/executionPosting":{},"./specialImport":{},"./executionImport":{}});
 const inserted=await mod.batchInsert("company_pricing_rules",validate([row()]).validRows,()=>{});
 assert.equal(inserted.insertedIds.length,1);
 const batch={importType:spec.id,targetTable:spec.table,fileName:"pricing.xlsx",userEmail:"admin@example.test",insertedIds:inserted.insertedIds};
 await mod.recordBatch(batch);assert.deepEqual(history[0].inserted_ids,inserted.insertedIds);
 failRecord=true;await assert.rejects(mod.recordBatch(batch),/denied/);
 failDelete=true;await assert.rejects(mod.undoBatch("batch",spec.table,inserted.insertedIds),/تعذر التحقق/);assert.equal(history[0].undone_at,undefined);
 failDelete=false;await mod.undoBatch("batch",spec.table,inserted.insertedIds);assert.equal(rows.length,0);assert.ok(history[0].undone_at);
});
test("pricing context reads all pages, exact active dropdowns, and fails closed on data errors",async()=>{
 const rules=Array.from({length:1001},(_,i)=>({id:String(i),company_id:companies[0].id,service_type:"تذكرة طيران",agent_tier:"A",destination:String(i)}));
 const dropdowns=Object.entries(options).flatMap(([field,values])=>values.map(value=>({category:field==="status"?"submission_status":field,value,is_active:true})));
 dropdowns.push({category:"service_type",value:"خدمة ملغاة",is_active:false});
 let fail=false;const reads=[];
 const mod=loadTsModule("src/lib/dataImport/pricingImportContext.ts",{
  "@/integrations/supabase/client":{supabase:{from(table){let cols;const q={select(s){cols=s;return q},order(){return q},range(from,to){reads.push([table,from,to,cols]);if(fail&&table==="company_pricing_rules")return Promise.resolve({error:{message:"network"}});const data=table==="company_pricing_rules"?rules:table==="issuing_companies"?companies:dropdowns;return Promise.resolve({data:data.slice(from,to+1),error:null})}};return q}}},
  "@/lib/db":{sanitizeDropdownOptions:(rows,category)=>rows.filter(r=>r.category===category&&r.is_active).map(r=>r.value)},
  "../pricingRuleKey":loadTsModule("src/lib/pricingRuleKey.ts"),
  "./pricingImportSpec":{PRICING_OPTION_CATEGORIES:{service_type:"service_type",agent_tier:"agent_tier",departure_from:"departure_from",destination:"destination",airline:"airline",status:"submission_status",passenger_type:"passenger_type"},pricingCompanyLookup},
 });
 const ctx=await mod.loadPricingImportContext();
 assert.equal(ctx.existingKeys.size,1001);
 assert.equal(reads.filter(r=>r[0]==="company_pricing_rules").length,3);
 assert.deepEqual(ctx.options.status,["سريع"]);assert.equal(ctx.companies.length,2);
 assert.ok(!ctx.options.service_type.includes("خدمة ملغاة"));
 fail=true;await assert.rejects(mod.loadPricingImportContext(),/network/);
});
