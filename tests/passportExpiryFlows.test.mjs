import test from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import { readFileSync } from "node:fs";
import { loadTsModule, flush } from "./helpers/loadTsModule.mjs";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const dates = loadTsModule("src/lib/dateFormat.ts");
const expiry = loadTsModule("src/lib/passportExpiry.ts", { "@/lib/dateFormat": dates });
const identity = loadTsModule("src/lib/executionPassengerIdentity.ts");
const classifier = loadTsModule("src/lib/passengerClassification.ts", { "./executionPassengerIdentity.ts": identity });
const context = { configured: true, options: classifier.PASSENGER_CATEGORIES.map(c => ({ id: c.key, category: "passenger_type", value: c.key, is_active: true })), mapping: Object.fromEntries(classifier.PASSENGER_CATEGORIES.map(c => [c.key, c.key])) };
const scanData = (passport = "P123", expiryDate = "2020-01-01") => ({ full_name_ar: "مسافر", full_name_en: null,
  national_id: "29001010100010", date_of_birth: "1990-01-01", place_of_birth: "القاهرة", sex: "M",
  passenger_type: "male", passport_number: passport, expiry_date: expiryDate, mrz_verified: true, needs_review: false, warnings: [] });
const jsx = (type, props) => ({ type, props: props || {} });
const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node && typeof node === "object" ? [node, ...nodes(node.props?.children)] : [];
const imports = source => Object.fromEntries(ts.createSourceFile("file.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  .statements.filter(ts.isImportDeclaration).map(n => [n.moduleSpecifier.text, {}]));
function compile(source, deps, globals = {}) {
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const module = { exports: {} };
  new Function("require", "module", "exports", ...Object.keys(globals), code)(name => deps[name], module, module.exports, ...Object.values(globals));
  return module.exports;
}

test("single upload carries the read expiry into the existing execution prefill, without image data", () => {
  const storage = new Map(); let index = 0;
  const window = { sessionStorage: { removeItem: key => storage.delete(key), setItem: (key, value) => storage.set(key, value) } };
  const source = read("src/routes/executions.tsx");
  const module = compile(source + "\nexport { ExecutionsRouteWithPeriod };", {
    ...imports(source), react: { useState: initial => [index++ === 0 ? {} : initial, () => {}], useEffect() {} },
    "react/jsx-runtime": { jsx, jsxs: jsx }, "react-dom": { createPortal: node => node },
    "@/hooks/useExecutionListData": { useExecutionReadInvalidation() {} },
    "@tanstack/react-router": { createFileRoute: () => options => ({ options }) },
    "@/features/executions/LegacyExecutionsRoute": { Route: { options: { component() {} } } },
    "@/lib/passportExpiry": expiry,
  }, { window });
  const tree = module.ExecutionsRouteWithPeriod();
  const summary = nodes(tree).find(node => node.props.onPassportExtracted);
  assert.ok(summary);
  summary.props.onPassportExtracted(scanData());
  const draft = JSON.parse(storage.get("execution:fromSubmission"));
  assert.equal(draft.passport_expiry_date, "2020-01-01");
  assert.equal(draft.passport, "P123");
  assert.match(expiry.passportExpiryMessage(draft.passport_expiry_date, "2026-11-30"), /منتهي الصلاحية/);
  assert.ok(!storage.get("execution:fromSubmission").includes("image"));
});

function bulkHarness({ raw = [scanData()], stored = [], saveError = null } = {}) {
  const storage = new Map(stored.length ? [["passport-bulk-upload:text-draft:v4", JSON.stringify(stored)]] : []);
  const window = { sessionStorage: { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) }, confirm: () => true, location: { pathname: "/passport-bulk-upload" } };
  const cells = [], writes = [], ocrCalls = []; let cursor = 0, tree, readIndex = 0;
  const react = { useMemo: fn => fn(), useSyncExternalStore: (_, get) => get(),
    useState: initial => { const i = cursor++; if (!(i in cells)) cells[i] = typeof initial === "function" ? initial() : initial;
      return [cells[i], value => { cells[i] = typeof value === "function" ? value(cells[i]) : value; }]; },
    useRef: value => cells[cursor++] ??= { current: value },
  };
  const scanner = loadTsModule("src/components/PassportScanner.tsx", {
    react, "react/jsx-runtime": { jsx, jsxs: jsx }, "lucide-react": {}, sonner: {},
    "@/integrations/supabase/client": { supabase: { functions: { invoke: async (name, args) => {
      ocrCalls.push({ name, args }); return { data: { ok: true, data: raw[readIndex++] }, error: null };
    } } } },
    "@/lib/passportPreviousExecutionWarning": { warnIfPassportPassengerHasPreviousExecution: async () => {} },
    "@/lib/passengerClassification": classifier, "@/hooks/usePassengerClassification": {},
  }, { window });
  const importer = loadTsModule("src/lib/dataImport/executionImport.ts", {
    "@/integrations/supabase/client": {}, "@/lib/passportExpiry": expiry,
    "@/lib/executionPosting": { postExecutionFinancials: async args => { if (saveError) throw Error(saveError); writes.push(args); return { executionId: "saved" }; } },
    "./executionImportConfig": { splitExecutionServiceNames: () => [] },
  });
  const notice = () => null;
  const dialog = () => null;
  const workspace = loadTsModule("src/components/PassportBulkUploadWorkspaceV4.tsx", {
    react, "react/jsx-runtime": { jsx, jsxs: jsx }, "lucide-react": {},
    "@/components/PassportExpirySaveDialog": { PassportExpirySaveDialog: dialog },
    "@/lib/approvalFines": { cairoToday: () => "2026-11-30" },
    "@/components/PassportScanner": scanner, "@/lib/passportExpiry": expiry,
    "@/components/PassportExpiryNotice": { PassportExpiryNotice: notice }, "@/components/inputs/DateInput": { DateInput: "date" },
    "@/hooks/usePerm": { usePerm: () => ({ create: true }) }, "@/lib/passengerClassification": classifier,
    "@/hooks/usePassengerClassification": { usePassengerClassification: () => ({ data: context, getCurrent: async () => context }) },
    "@/lib/executionPassengerIdentity": identity,
    "@/lib/db": { useLive: () => ({ rows: [] }), useDropdownOptions: () => [], withSelected: (rows, selected) => selected ? [...rows, selected] : rows, refetchLiveTables: async () => {} },
    "@/lib/dataImport/executionImport": importer,
    sonner: { toast: { error: message => { throw Error(message); }, success() {} } },
  }, { window });
  const render = () => { cursor = 0; tree = workspace.PassportBulkUploadWorkspaceV4(); return tree; };
  const settle = async () => { for (let i = 0; i < 12; i++) { await flush(); await new Promise(resolve => setTimeout(resolve, 0)); render(); } };
  render();
  return { writes, storage, ocrCalls, render, settle, get tree() { return tree; }, notice, dialog,
    rows: () => JSON.parse(storage.get("passport-bulk-upload:text-draft:v4") || "[]"),
    upload: async (files, many = true) => { const input = nodes(tree).find(n => n.type === "input" && n.props.type === "file" && Boolean(n.props.multiple) === many && n.props.accept === "image/*");
      input.props.onChange({ currentTarget: { files } }); await settle(); },
    save: async () => { const button = nodes(tree).find(n => n.type === "button"
      && String(n.props.children).includes("إنشاء التنفيذات المحددة"));
      assert.ok(button, "bulk save button"); button.props.onClick(); await settle(); },
  };
}

test("active bulk route preserves each scanned expiry under its passport, blocks the whole expired selection, then saves corrected dates through the existing gateway", async () => {
  const h = bulkHarness({ raw: [scanData("P123"), { ...scanData("P456", "2035-01-01"), national_id: "29001010100020", sex: "F" }] });
  const files = [new File(["fixture"], "one.jpg", { type: "image/jpeg" }), new File(["fixture"], "two.jpg", { type: "image/jpeg" })];
  await h.upload(files);
  assert.equal(h.ocrCalls.length, 2);
  assert.deepEqual(h.rows().map(row => row.passport_expiry_date), ["2020-01-01", "2035-01-01"]);
  const labels = nodes(h.tree).filter(n => n.type === "label" && n.props.children?.[0] === "رقم الجواز");
  assert.equal(labels.length, 2);
  for (let i = 0; i < labels.length; i++) {
    const notice = nodes(labels[i]).find(n => n.type === h.notice);
    assert.ok(notice);
    assert.equal(notice.props.expiryDate, h.rows()[i].passport_expiry_date);
  }
  await h.save();
  assert.equal(h.writes.length, 0);
  const dialog = nodes(h.tree).find(n => n.type === h.dialog);
  assert.equal(dialog.props.message, "لا يمكن حفظ التنفيذ، جواز الراكب منتهى بتاريخ 01/01/2020");
  dialog.props.onClose(); h.render();
  nodes(h.tree).find(n => n.type === "date").props.onChange("2035-02-01"); h.render();
  await h.save();
  assert.equal(h.writes.length, 2);
  assert.deepEqual(h.writes.map(call => call.executionPatch.passport_expiry_date), ["2035-02-01", "2035-01-01"]);
  assert.ok(h.writes.every(call => call.refresh === false));
});

test("bulk single-image upload and resumed text drafts retain expiry without requiring another OCR request", async () => {
  const h = bulkHarness();
  await h.upload([new File(["fixture"], "one.jpg", { type: "image/jpeg" })], false);
  const saved = h.rows();
  assert.equal(saved[0].passport_expiry_date, "2020-01-01");
  const restored = bulkHarness({ stored: saved });
  assert.equal(restored.ocrCalls.length, 0);
  const notice = nodes(restored.tree).find(n => n.type === restored.notice);
  assert.equal(notice.props.expiryDate, "2020-01-01");
  const date = nodes(restored.tree).find(n => n.type === "date");
  date.props.onChange("2035-01-01"); restored.render();
  assert.equal(restored.rows()[0].passport_expiry_date, "2035-01-01");
  assert.equal(expiry.passportExpiryMessage(restored.rows()[0].passport_expiry_date, "2026-11-30"), null);
});

test("a valid row before an expired row cannot create a partial selected batch", async () => {
  const h = bulkHarness({ raw: [scanData("P1", "2035-01-01"), { ...scanData("P2"), national_id: "29001010100020" }] });
  await h.upload([new File(["a"], "a.jpg"), new File(["b"], "b.jpg")]);
  await h.save(); assert.equal(h.writes.length, 0);
  assert.match(nodes(h.tree).find(n => n.type === h.dialog).props.message, /01\/01\/2020/);
});
test("bulk preserves an authoritative expiry rejection from the existing import/RPC path", async () => {
  const message = "لا يمكن حفظ التنفيذ، جواز الراكب منتهى بتاريخ 30/11/2026";
  const h = bulkHarness({ raw: [scanData("P1", "2026-11-30")], saveError: message });
  await h.upload([new File(["a"], "a.jpg")]); await h.save();
  assert.equal(h.writes.length, 0);
  assert.equal(h.rows()[0].error, message);
  assert.equal(nodes(h.tree).find(n => n.type === h.dialog).props.message, message);
});
