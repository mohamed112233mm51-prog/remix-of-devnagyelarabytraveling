import test from "node:test";
import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/loadTsModule.mjs";

const dateFormat = loadTsModule("src/lib/dateFormat.ts");
const expiry = loadTsModule("src/lib/passportExpiry.ts", { "@/lib/dateFormat": dateFormat });

test("expiry normalization accepts ISO, display dates and Arabic digits without guessing invalid dates", () => {
  for (const raw of ["2024-02-29", "29/02/2024", "٢٩/٠٢/٢٠٢٤", "۲۰۲۴-۰۲-۲۹"]) {
    assert.equal(expiry.normalizePassportExpiryDate(raw), "2024-02-29");
  }
  for (const raw of [null, undefined, "", "2026-02-29", "31/04/2026", "2026-13-01", "2030-01-01junk", "not a date"]) {
    assert.equal(expiry.normalizePassportExpiryDate(raw), null);
    assert.equal(expiry.passportExpiryMessage(raw, "2026-11-30"), null);
  }
});
test("a passport stays valid through its printed expiry day and expires the following Cairo day", () => {
  assert.equal(expiry.passportExpiryMessage("2026-11-30", "2026-11-29"), null);
  assert.equal(expiry.passportExpiryMessage("2026-11-30", "2026-11-30"), null);
  assert.match(expiry.passportExpiryMessage("2026-11-30", "2026-12-01"), /منتهي الصلاحية منذ 30\/11\/2026/);
  assert.match(expiry.passportExpiryMessage("2024-02-29", "2024-03-01"), /29\/02\/2024/);
  assert.match(expiry.passportExpiryMessage("2025-12-31", "2026-01-01"), /31\/12\/2025/);
});

function noticeHarness(initialProps) {
  let cells = [], cursor = 0, effects = [], currentDay = "2026-11-30", tree, props = initialProps;
  const notifications = [], timers = new Map(), listeners = new Map();
  const react = {
    useState(initial) { const i = cursor++; if (!(i in cells)) cells[i] = typeof initial === "function" ? initial() : initial;
      return [cells[i], value => { cells[i] = typeof value === "function" ? value(cells[i]) : value; }]; },
    useRef(value) { return cells[cursor++] ??= { current: value }; },
    useEffect(fn, deps) { const i = cursor++; const previous = cells[i];
      if (!previous || deps.some((value, j) => !Object.is(value, previous.deps[j]))) {
        effects.push(() => { previous?.cleanup?.(); cells[i] = { deps, cleanup: fn() }; });
      }
    },
  };
  const jsx = (type, props) => ({ type, props: props || {} });
  const window = { setInterval: fn => { timers.set(1, fn); return 1; }, clearInterval: key => timers.delete(key),
    addEventListener: (key, fn) => listeners.set(key, fn), removeEventListener: key => listeners.delete(key) };
  const module = loadTsModule("src/components/PassportExpiryNotice.tsx", {
    react, "react/jsx-runtime": { jsx, jsxs: jsx }, "lucide-react": {},
    "@/lib/approvalFines": { cairoToday: () => currentDay }, "@/lib/passportExpiry": expiry,
    sonner: { toast: { message: (title, options) => notifications.push({ title, options }) } },
  }, { window });
  const render = () => { cursor = 0; tree = module.PassportExpiryNotice(props); while (effects.length) effects.shift()(); return tree; };
  return { render, notifications, timers, listeners, setProps: next => { props = next; },
    day: next => { currentDay = next; timers.get(1)?.(); },
    unmount: () => { for (const cell of cells) cell?.cleanup?.(); } };
}
test("notice uses navy/gold inline styling without a floating notification", () => {
  const h = noticeHarness({ passport: "P123", expiryDate: "2020-01-01" });
  const node = h.render();
  assert.equal(node.props.role, "status");
  assert.equal(node.props.style.color, "#0f1b3d");
  assert.equal(node.props.style.background, "#fffaf0");
  assert.equal(node.props.style.border, "1px solid #d4af37");
  assert.equal(h.notifications.length, 0);
  h.render(); h.render();
  assert.equal(h.notifications.length, 0);
  h.unmount();
  assert.equal(h.timers.size, 0); assert.equal(h.listeners.size, 0);
});
test("correcting or clearing the date removes the inline notice without floating notifications", () => {
  const h = noticeHarness({ passport: "P123", expiryDate: "2020-01-01" }); h.render();
  for (const date of ["2030-01-01", "", null]) {
    h.setProps({ passport: "P123", expiryDate: date }); assert.equal(h.render(), null);
  }
  h.setProps({ passport: "P123", expiryDate: "2020-01-01" }); h.render();
  assert.equal(h.notifications.length, 0);
});
test("open drafts refresh inline at Cairo midnight without floating notifications", () => {
  const h = noticeHarness({ passport: "P123", expiryDate: "2026-11-30" });
  assert.equal(h.render(), null);
  h.day("2026-12-01"); assert.ok(h.render());
  assert.equal(h.notifications.length, 0);
  const saved = noticeHarness({ expiryDate: "2020-01-01" });
  assert.ok(saved.render()); assert.equal(saved.notifications.length, 0);
});

test("blocking message shares the inline expiry rule and formats the printed date", () => {
  assert.equal(expiry.passportExpirySaveError("٢٩/٠٢/٢٠٢٤", "2024-03-01"), "لا يمكن حفظ التنفيذ، جواز الراكب منتهى بتاريخ 29/02/2024");
  for (const date of [null, "", "2026-11-30", "2035-01-01"]) assert.equal(expiry.passportExpirySaveError(date, "2026-11-30"), null);
  assert.equal(expiry.isPassportExpirySaveError("لا يمكن حفظ التنفيذ، جواز الراكب منتهى بتاريخ 01/01/2020"), true);
  assert.equal(expiry.isPassportExpirySaveError("offline"), false);
});
test("save rejection uses the existing ERP modal with a gold review action and no continue-to-save action", () => {
  let closed = false;
  const jsx = (type, props) => ({ type, props });
  const { PassportExpirySaveDialog } = loadTsModule("src/components/PassportExpirySaveDialog.tsx", { "react/jsx-runtime": { jsx, jsxs: jsx }, "@/components/Modal": { Modal: "erp-modal" } });
  const tree = PassportExpirySaveDialog({ message: "لا يمكن حفظ التنفيذ، جواز الراكب منتهى بتاريخ 01/01/2020", onClose: () => { closed = true; } });
  assert.equal(tree.type, "erp-modal"); assert.equal(tree.props.open, true);
  assert.equal(tree.props.children.props.role, "alert");
  assert.equal(tree.props.children.props.style.color, "#0f1b3d");
  assert.equal(tree.props.footer.props.className, "btn btn-gold");
  assert.equal(tree.props.footer.props.children, "مراجعة بيانات الجواز");
  tree.props.footer.props.onClick(); assert.equal(closed, true);
  assert.equal(PassportExpirySaveDialog({ message: null, onClose() {} }).props.open, false);
});
