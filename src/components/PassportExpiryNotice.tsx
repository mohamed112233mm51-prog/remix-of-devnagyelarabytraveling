import { useEffect, useState } from "react";
import { CalendarClock } from "lucide-react";
import { cairoToday } from "@/lib/approvalFines";
import { passportExpiryMessage } from "@/lib/passportExpiry";

const NOTICE_STYLE = {
  background: "#fffaf0", color: "#0f1b3d", border: "1px solid #d4af37",
  borderRadius: 10, padding: "8px 10px", fontSize: 12, fontWeight: 700,
} as const;

/** Inline status below the passport field in manual, single OCR and bulk drafts. */
export function PassportExpiryNotice({ expiryDate }: {
  expiryDate?: string | null;
}) {
  const [today, setToday] = useState(cairoToday);
  useEffect(() => {
    const refresh = () => setToday(cairoToday());
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, []);
  const message = passportExpiryMessage(expiryDate, today);
  if (!message) return null;
  return <span role="status" aria-live="polite" data-passport-expiry-notice="true"
    style={{ ...NOTICE_STYLE, marginTop: 6, display: "flex", alignItems: "flex-start", gap: 7, lineHeight: 1.6 }}>
    <CalendarClock size={16} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2, color: "#9a7b22" }} />
    <span>{message}</span>
  </span>;
}
