import { useEffect, useRef, useState } from "react";
import { CalendarClock } from "lucide-react";
import { toast } from "sonner";
import { cairoToday } from "@/lib/approvalFines";
import { normalizePassportExpiryDate, passportExpiryMessage } from "@/lib/passportExpiry";

const NOTICE_STYLE = {
  background: "#fffaf0", color: "#0f1b3d", border: "1px solid #d4af37",
  borderRadius: 10, padding: "8px 10px", fontSize: 12, fontWeight: 700,
} as const;

/** Shared presentation and notification for manual, single OCR and bulk drafts. */
export function PassportExpiryNotice({ expiryDate, passport, notify = true }: {
  expiryDate?: string | null;
  passport?: string | null;
  notify?: boolean;
}) {
  const [today, setToday] = useState(cairoToday);
  const notified = useRef("");
  useEffect(() => {
    const refresh = () => setToday(cairoToday());
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, []);
  const message = passportExpiryMessage(expiryDate, today);
  const key = `${String(passport || "").trim().toUpperCase()}|${normalizePassportExpiryDate(expiryDate) || ""}`;
  useEffect(() => {
    if (!message) { notified.current = ""; return; }
    if (!notify || notified.current === key) return;
    notified.current = key;
    toast.message("تنبيه صلاحية الجواز", {
      id: `passport-expiry:${key}`, duration: 8000,
      description: `${passport ? `رقم الجواز: ${passport}. ` : ""}${message}`,
      style: NOTICE_STYLE,
    });
  }, [message, key, passport, notify]);
  if (!message) return null;
  return <span role="status" aria-live="polite" data-passport-expiry-notice="true"
    style={{ ...NOTICE_STYLE, marginTop: 6, display: "flex", alignItems: "flex-start", gap: 7, lineHeight: 1.6 }}>
    <CalendarClock size={16} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2, color: "#9a7b22" }} />
    <span>{message}</span>
  </span>;
}
