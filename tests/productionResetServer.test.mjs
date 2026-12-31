import test from "node:test";
import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/loadTsModule.mjs";
import * as contract from "../src/lib/production-reset-contract.ts";

const confirmation = "تهيئة الإنتاج نهائياً";
function proved(scope) {
  const targets = scope ? contract.RESET_WIPE_TABLES : contract.RESET_OPERATIONAL_TABLES;
  const kept = scope ? contract.RESET_PRESERVED_TABLES : [...contract.RESET_PRESERVED_TABLES,...contract.RESET_CORE_TABLES];
  return {
    success:true, wipeCoreEntities:scope, remainingTotal:0, adminStillPresent:true,
    remaining:Object.fromEntries(targets.map(t=>[t,0])), deleted:Object.fromEntries(targets.map(t=>[t,2])),
    totalDeleted:targets.length*2,
    before:{...Object.fromEntries(targets.map(t=>[t,2])),...Object.fromEntries(kept.map(t=>[t,1]))},
    preserved:Object.fromEntries(kept.map(t=>[t,1])), resetCounts:{cash_boxes_reset:1},
    computed:{cashBoxBalancesZero:true,openingBalancesZero:true},
  };
}
function createServerFn() {
  let validate = (d)=>d;
  const builder = {
    middleware(){return builder;},
    inputValidator(v){validate=v;return builder;},
    handler(fn){return async ({data,context})=>fn({data:validate(data),context});},
  };
  return builder;
}
function server({backupFails=false,superAdmin=true}={}) {
  const calls=[];
  const countQuery = { count:0,error:null, not(){return this;}, or(){return this;} };
  const sb = {
    async rpc(name,args){calls.push(["rpc",name,args]);return {data:proved(args.p_wipe_core_entities),error:null};},
    from(){return {select(){return countQuery;}};},
  };
  const mod = loadTsModule("src/lib/demo-data.functions.ts",{
    "@tanstack/react-start":{createServerFn},
    "@supabase/supabase-js":{createClient:()=>sb},
    "@/integrations/supabase/auth-middleware":{requireSupabaseAuth:{}},
    "./production-reset-contract":contract,
    "./db":{},
    "./backups.server":{runBackupWithRetry:async (...args)=>{
      calls.push(["backup",...args]);
      if(backupFails) throw new Error("backup unavailable");
      return {path:"synthetic/backup.gz"};
    }},
  },{process:{env:{SUPABASE_URL:"http://local-test.invalid",SUPABASE_SERVICE_ROLE_KEY:"synthetic"}}});
  const context={userId:"synthetic-admin",supabase:{from(){return {select(){return {eq(){return {maybeSingle:async()=>({data:{is_super_admin:superAdmin,is_active:true,invite_accepted:true,permissions:{settings:{system_tools:true}}}})}}}}}}}};
  return {mod,context,calls};
}
test("prepare forwards explicit unchecked/checked scope to the same RPC after backup",async()=>{
  for(const scope of [false,true]){
    const {mod,context,calls}=server();
    const result=await mod.prepareForLaunch({context,data:{confirm:"PREPARE",wipeCoreEntities:scope,coreConfirmation:scope?"تأكيد":""}});
    assert.equal(result.status,"clean");
    assert.equal(result.backup.ok,true);
    assert.deepEqual(calls.map(c=>c[0]),["backup","rpc"]);
    assert.equal(calls[1][1],"reset_production_business_data");
    assert.deepEqual(calls[1][2],{p_confirm:confirmation,p_user_id:context.userId,p_wipe_core_entities:scope});
  }
});
test("backup failure, absent scope, missing typed full confirmation and lack of super-admin never invoke reset",async()=>{
  const broken=server({backupFails:true});
  await assert.rejects(broken.mod.prepareForLaunch({context:broken.context,data:{confirm:"PREPARE",wipeCoreEntities:false}}),/backup unavailable/);
  assert.deepEqual(broken.calls.map(c=>c[0]),["backup"]);
  const valid=server();
  await assert.rejects(valid.mod.prepareForLaunch({context:valid.context,data:{confirm:"PREPARE"}}),/scope required/);
  await assert.rejects(valid.mod.prepareForLaunch({context:valid.context,data:{confirm:"PREPARE",wipeCoreEntities:true}}));
  assert.deepEqual(valid.calls,[]);
  const limited=server({superAdmin:false});
  await assert.rejects(limited.mod.prepareForLaunch({context:limited.context,data:{confirm:"PREPARE",wipeCoreEntities:false}}));
  assert.deepEqual(limited.calls,[]);
});
test("both legacy full reset entrypoints explicitly request full scope and refuse missing confirmation",async()=>{
  const {mod,context,calls}=server();
  await assert.rejects(mod.productionCleanup({context,data:{createBackup:false}}));
  assert.deepEqual(calls,[]);
  for(const fn of [mod.productionCleanup,mod.productionWipe]){
    await fn({context,data:{confirm:confirmation,createBackup:false}});
  }
  assert.deepEqual(calls.map(c=>c[0]),["rpc","rpc"]);
  assert.ok(calls.every(c=>c[1]==="reset_production_business_data" && c[2].p_wipe_core_entities===true));
});

function mockBackup({fail=false}={}){
  const calls=[];
  const mod=loadTsModule("src/lib/backups.server.ts",{
    "node:zlib":{},
    "@/integrations/supabase/client.server":{supabaseAdmin:{
      from(table){
        const order=[];
        return {select(){return this;},order(key){order.push(key);return this;},async range(start,end){
          calls.push({table,order:[...order],start,end});
          if(fail && table==="financial_operation_requests")return{error:{message:"request table read failure"}};
          const total=table==="financial_operation_requests"?1001:1;
          return{data:Array.from({length:Math.max(0,Math.min(total,end+1)-start)},(_,i)=>({row:start+i})),error:null};
        }};
      },
    }},
  });
  return {mod,calls};
}
test("emergency backup includes audit and all paginated request data ordered by actual key",async()=>{
  const {mod,calls}=mockBackup();
  const result=await mod.buildBackupPayload("emergency");
  assert.equal(result.meta.table_counts.financial_operation_requests,1001);
  assert.equal(result.meta.table_counts.financial_audit_log,1);
  assert.deepEqual(calls.filter(c=>c.table==="financial_operation_requests").map(c=>c.order),[["operation_id"],["operation_id"]]);
  assert.deepEqual(calls.filter(c=>c.table==="financial_operation_requests").map(c=>c.start),[0,1000]);
});
test("emergency backup rejects table read failure rather than marking it empty",async()=>{
  const {mod}=mockBackup({fail:true});
  await assert.rejects(mod.buildBackupPayload("emergency"),/request table read failure/);
});
