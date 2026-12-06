import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { loadTsModule } from "./helpers/loadTsModule.mjs";
import { isDateInSummaryPeriod, summaryPeriodStart, summaryPeriodEndExclusive } from "../src/lib/summaryPeriod.ts";

const api = loadTsModule("src/lib/executionList.ts");
const db = new PGlite();
const day = "2026-11-15";
const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12,"0");
const migration = readFileSync(new URL("../supabase/migrations/20261202225422_execution_list_read_model.sql", import.meta.url), "utf8");
const lazyOptionsMigration = readFileSync(new URL("../supabase/migrations/20261203231012_execution_list_lazy_options.sql", import.meta.url), "utf8");
const normalize = value => String(value ?? "").trim().replace(/\s+/g," ");
function label(e, kind) {
  return (Array.isArray(e.services) ? e.services : []).filter(s => s?.kind === kind || (!s?.kind && Number(s?.[kind+"_price"] || 0) > 0)).map(s => s?.service_type).filter(Boolean).join(" + ");
}
let rows;
before(async () => {
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE SCHEMA auth;
    GRANT USAGE ON SCHEMA auth TO authenticated;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULLIF(current_setting('fixture.uid', true),'')::uuid $$;
    CREATE FUNCTION public.app_permission_allowed(text,text) RETURNS boolean LANGUAGE sql AS $$ SELECT current_setting('fixture.allowed', true) IS DISTINCT FROM 'no' $$;
    CREATE TABLE agents (id uuid PRIMARY KEY, name text);
    CREATE TABLE issuing_companies (id uuid PRIMARY KEY, company_name text);
    CREATE TABLE executions (id uuid PRIMARY KEY, created_at timestamptz NOT NULL, financial_posting_date date,
       operation_status text, status text, travel_date date, passenger_name text, national_id text, dob date, passport text,
       birth_place text, notes text, agent_id uuid, approval_company_id uuid, departure_from text, destination text, airline text,
       passenger_type text, services jsonb, issue_date date, approval_validity_enabled boolean);
    ALTER TABLE executions ENABLE ROW LEVEL SECURITY;
    CREATE POLICY fixture_scope ON executions FOR SELECT TO authenticated USING (passenger_name <> 'hidden');
    GRANT SELECT ON executions,agents,issuing_companies TO authenticated;
  `);
  await db.exec(migration);
  await db.exec(lazyOptionsMigration);
  await db.query("INSERT INTO agents VALUES($1,'وكيل   أ');", [id(10001)]);
  await db.query("INSERT INTO issuing_companies VALUES($1,'شركة ب');", [id(10002)]);
  await db.query(`
    INSERT INTO executions
    SELECT ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,
      '2026-11-01T00:00:00Z'::timestamptz-(floor(n/2)||' minutes')::interval,
      CASE WHEN n % 5=0 THEN DATE '2026-11-05' END,
      (ARRAY['منفذ','قيد التنفيذ',' ملغي ',' منفذ '])[n%4 + 1], 'سريع',
      (ARRAY[DATE '2026-11-15',DATE '2026-10-02',NULL,DATE '2026-12-01'])[n%4 + 1],
      CASE WHEN n=1501 THEN 'hidden' WHEN n%17=0 THEN 'مسافر %_ AbC' ELSE 'مسافر عادي' END,
      'ID'||n, CASE WHEN n%2=0 THEN DATE '1990-01-01' END, 'P'||n,'القاهرة','ملاحظة',
      CASE WHEN n%2=0 THEN $1::uuid END, CASE WHEN n%3=0 THEN $2::uuid END,'القاهرة',CASE WHEN n=1501 THEN 'hidden-destination' ELSE 'بنغازي' END,'طيران','بالغ',
      CASE n%3 WHEN 0 THEN '[{"service_type":"تذكرة","company_price":"1e2"},{"kind":"company","service_type":"موافقة"}]'::jsonb
        WHEN 1 THEN '[{"kind":"agent","service_type":"خدمة"},{"kind":"0","service_type":"ignored","agent_price":5}]'::jsonb ELSE '[]'::jsonb END,
      CASE WHEN n%2=0 THEN DATE '2026-10-16' ELSE DATE '2026-10-15' END, n%7<>0
    FROM generate_series(1,1501) n`,[id(10001),id(10002)]);
  await db.exec("SET ROLE authenticated");
  await db.query("SELECT set_config('fixture.uid',$1,false)",[id(10000)]);
  rows = (await db.query("SELECT to_jsonb(e) AS x FROM executions e ORDER BY created_at DESC,id DESC")).rows.map(x=>x.x);
});
after(async()=>db.close());

async function rpc(mode, {archive=false, month=null, filters={}, page=0, size=50, start=null, end=null, after=null}={}) {
  return (await db.query("SELECT public.read_execution_list($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) AS x",
    [mode,day,archive,month,filters,30,page,size,start,end,after?.created_at??null,after?.id??null])).rows[0].x;
}
async function featureOptions(facet = null) {
  return (await db.query("SELECT public.read_execution_list_filters($1,$2) AS x", [day,facet])).rows[0].x;
}
const scope = {today:day,archive:false,month:"",filters:{},validityDays:30};

test("server page is bounded, preserves order ties, archive scope and out-of-range clamp", async () => {
  const current = rows.filter(e=>!e.travel_date||e.travel_date>="2026-11-01");
  const archive = rows.filter(e=>e.travel_date&&e.travel_date<"2026-11-01");
  for (const [opts,expected] of [[{},current],[{archive:true,month:"2026-10-01"},archive],[{archive:true,month:"2026-09-01"},[]]]) {
    const out = await rpc("page",opts);
    assert.equal(out.total,expected.length);
    assert.deepEqual(out.rows,expected.slice(0,50));
    const last = await rpc("page",{...opts,page:999999999});
    const lastIndex = Math.max(0,Math.ceil(expected.length/50)-1);
    assert.equal(last.page,lastIndex);
    assert.deepEqual(last.rows,expected.slice(lastIndex*50));
  }
});

test("historic facets, literal search, whitespace, missing names, dates, service JSON and validity match legacy", async()=>{
  const metadata=await rpc("meta");
  assert.deepEqual(metadata.months,["2026-10"]);
  assert.equal(metadata.archived, rows.filter(e=> e.travel_date&&e.travel_date<"2026-11-01").length);
  assert.ok(metadata.options.company_services.includes("تذكرة + موافقة"));
  assert.ok(metadata.options.agent_services.includes("خدمة"));
  assert.ok(!metadata.options.agent_services.includes("خدمة + ignored"));
  const current=rows.filter(e=>!e.travel_date||e.travel_date>="2026-11-01");
  const cases=[
    [{name:"%_ abc"},e=>e.passenger_name.toLowerCase().includes("%_ abc")],
    [{agent:["وكيل أ"],company:["شركة ب"],company_services:["تذكرة + موافقة"]},e=>Boolean(e.agent_id&&e.approval_company_id)&&normalize(label(e,"company"))==="تذكرة + موافقة"],
    [{agent:["—"],agent_services:["خدمة"]},e=>!e.agent_id&&label(e,"agent")==="خدمة"],
    [{validity:["جارية"]},e=>e.approval_validity_enabled&&e.issue_date==="2026-10-16"],
    [{validity:["منتهية"]},e=>e.approval_validity_enabled&&e.issue_date==="2026-10-15"],
    [{dob:{to:"1990-01-01"}, travel_date:{to:day}},e=>(e.dob??"")<="1990-01-01"&&(e.travel_date??"")<=day],
    [{dob:{from:"1990-01-01"}},e=>Boolean(e.dob)],
    [{op_status:["منفذ"],status:["سريع"]},e=>normalize(e.operation_status)==="منفذ"],
  ];
  for (const [filters,predicate] of cases) {
    const expected=current.filter(predicate);
    const found=await rpc("page",{filters});
    assert.equal(found.total,expected.length,JSON.stringify(filters));
    assert.deepEqual(found.rows,expected.slice(0,50),JSON.stringify(filters));
  }
});

test("eager archive metadata still matches, and all ten lazy facets preserve the old full-history values", async () => {
  const { options, ...archive } = await rpc("meta");
  await db.exec("BEGIN READ ONLY");
  try {
    assert.deepEqual(await featureOptions(), archive);
    for (const [facet, values] of Object.entries(options)) {
      assert.deepEqual((await featureOptions(facet)).options, values ?? [], facet);
    }
    assert.deepEqual((await featureOptions("destination")).options, ["بنغازي"]);
    await assert.rejects(featureOptions("passport"), /غير صالح/);
  } finally { await db.exec("ROLLBACK"); }
});

test("frontend reads archive without a facet and requests just the column that was opened", async () => {
  const calls = [];
  const client = { rpc(name, args) {
    assert.equal(name, "read_execution_list_filters");
    calls.push(args);
    return featureOptions(args.p_facet).then(data => ({data, error:null}));
  }};
  const archive = await api.readExecutionArchive(client, day);
  assert.equal(archive.archived, rows.filter(e => e.travel_date && e.travel_date < "2026-11-01").length);
  assert.deepEqual(calls, [{p_today:day}]);
  assert.deepEqual(await api.readExecutionFacet(client, day, "destination"), ["بنغازي"]);
  assert.deepEqual(calls[1], {p_today:day,p_facet:"destination"});
  assert.equal(calls.length, 2);
});

test("the dynamic option reader is mounted only inside an open popover", () => {
  const col=readFileSync(new URL("../src/components/ColumnFilter.tsx", import.meta.url), "utf8");
  const hook=readFileSync(new URL("../src/hooks/useExecutionListData.ts", import.meta.url), "utf8");
  const route=readFileSync(new URL("../src/features/executions/LegacyExecutionsRoute.tsx", import.meta.url), "utf8");
  assert.match(col, /open && pos[\s\S]+createPortal[\s\S]+renderBody\(safeState, onChange\)/);
  assert.match(route, /const facet = c.filter === "multi" && c.key !== "validity"/);
  assert.match(route, /function ExecutionFacetBody[\s\S]+useExecutionFacet\(today, facet\)/);
  assert.doesNotMatch(hook.split("export function useExecutionFacet")[0], /"facet", today|readExecutionMeta\(/);
});

test("new KPI RPC exactly preserves every old date scope and today cancellation exclusion",async()=>{
  for (const period of ["today","week","month","year","all"]) {
    const found = await rpc("summary",{ start:summaryPeriodStart(period,day),end:summaryPeriodEndExclusive(period,day) });
    const scoped=rows.filter(e=>isDateInSummaryPeriod((e.operation_status?.trim()==="منفذ"&&e.financial_posting_date)||e.created_at,period,day));
    const today=rows.filter(e=>e.travel_date===day&&!["ملغي","ملغية","ملغى","محذوف"].includes(e.operation_status?.trim())).length;
    assert.deepEqual(found,{total:scoped.length,done:scoped.filter(e=>e.operation_status==="منفذ").length,pending:scoped.filter(e=>e.operation_status==="قيد التنفيذ").length,today});
  }
});

test("export uses identical scope and filter predicates, reads every row by cursor, and never writes",async()=>{
  const requests=[];
  const client={rpc(name,args){
    assert.equal(name,"read_execution_list");
    requests.push(args);
    return rpc(args.p_mode,{filters:args.p_filters,size:args.p_limit,
      after:args.p_after_id?{id:args.p_after_id,created_at:args.p_after_at}:null}).then(data=>({data,error:null}));
  }};
  await db.exec("BEGIN READ ONLY");
  try {
    const all=await api.readExecutionExport(client,{...scope,filters:{birth_place:"القاهرة"}});
    assert.deepEqual(all,rows.filter(e=>!e.travel_date||e.travel_date>="2026-11-01"));
    assert.ok(requests.length>4);
    assert.ok(requests.slice(1).every(a=>a.p_after_id&&a.p_after_at));
    assert.deepEqual(await db.query("SELECT count(*) AS n FROM executions").then(r=>r.rows[0]),{n:1500});
  } finally { await db.exec("ROLLBACK"); }
});

test("ACL, view permission and row policies cannot be bypassed by the list RPC",async()=>{
  assert.equal((await rpc("summary")).total,1500);
  try {
    await db.exec("SELECT set_config('fixture.allowed','no',false)");
    await assert.rejects(rpc("page"),/صلاحية/);
    await assert.rejects(featureOptions("company"),/صلاحية/);
    await db.exec("RESET ROLE; SET ROLE anon");
    await assert.rejects(rpc("page"),/permission denied/);
    await assert.rejects(featureOptions(),/permission denied/);
  } finally { await db.exec("RESET ROLE; SET ROLE authenticated; SELECT set_config('fixture.allowed','yes',false)"); }
});

test("transport does not substitute a full history fetch when the migration is missing",async()=>{
  const client={rpc:()=>Promise.resolve({data:null,error:{code:"PGRST202",message:"missing"}})};
  await assert.rejects(api.readExecutionPage(client,scope,0,50),/تطبيق تحديث/);
});

test("route has no unconditional history store; payer/save paths stay out of the read model", () => {
  const route=readFileSync(new URL("../src/routes/executions.tsx",import.meta.url),"utf8");
  const list=readFileSync(new URL("../src/features/executions/LegacyExecutionsRoute.tsx",import.meta.url),"utf8");
  assert.doesNotMatch(route,/useCompleteFinancialTable/);
  assert.doesNotMatch(list.split("function ExistingExecutionFines")[0],/useCompleteFinancialTable<Execution>/);
  assert.match(list,/fineAmount > 0 && <ExistingExecutionFines/);
  assert.match(list,/from\("executions"\).select\("\*"\).eq\("id", openId\)/);
  assert.match(list,/const exportRows = await readExecutionExport\(supabase, scope\)/);
  assert.match(list,/await postExecutionFinancials\(/);
  assert.match(list,/await deleteExecutionWithFinancials\(/);
});

test("cold list payload includes at most 50 row objects plus compact summaries", async () => {
  const current = await rpc("page");
  const metadata = await featureOptions();
  const summary = await rpc("summary");
  const oldBytes = Buffer.byteLength(JSON.stringify(rows));
  const newBytes = [current, metadata, summary].reduce((sum, p) => sum + Buffer.byteLength(JSON.stringify(p)), 0);
  assert.equal(current.rows.length, 50);
  assert.ok(newBytes < oldBytes / 20);
  console.log(`synthetic client payload: ${oldBytes} -> ${newBytes} bytes (JSON, excludes headers and Realtime)`);
});
