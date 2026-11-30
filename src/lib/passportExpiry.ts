import { parseDisplayDate, toDisplayDate } from "@/lib/dateFormat";

/** Passport validity is document metadata, independent of approval validity. */
export function normalizePassportExpiryDate(value: unknown): string | null {
  const text = String(value ?? "").trim().replace(/[٠-٩۰-۹]/g, digit =>
    String("٠١٢٣٤٥٦٧٨٩".includes(digit) ? "٠١٢٣٤٥٦٧٨٩".indexOf(digit) : "۰۱۲۳۴۵۶۷۸۹".indexOf(digit)),
  );
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : parseDisplayDate(text);
  if (!iso) return null;
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? iso : null;
}

/** Valid through the printed expiry day; compare date-only values in Cairo. */
export function isPassportExpired(expiry: unknown, today: string): boolean {
  const iso = normalizePassportExpiryDate(expiry);
  const reference = normalizePassportExpiryDate(today);
  return Boolean(iso && reference && iso < reference);
}

export function passportExpiryMessage(expiry: unknown, today: string): string | null {
  return isPassportExpired(expiry, today)
    ? `جواز السفر منتهي الصلاحية منذ ${toDisplayDate(normalizePassportExpiryDate(expiry))}. يُرجى مراجعة الجواز قبل استكمال التنفيذ.`
    : null;
}

const SAVE_ERROR_PREFIX = "لا يمكن حفظ التنفيذ، جواز الراكب منتهى بتاريخ";

export function passportExpirySaveError(expiry: unknown, today: string): string | null {
  return isPassportExpired(expiry, today)
    ? `${SAVE_ERROR_PREFIX} ${toDisplayDate(normalizePassportExpiryDate(expiry))}`
    : null;
}

/** Recognize the same database rejection without replacing unrelated errors. */
export function isPassportExpirySaveError(message: unknown): boolean {
  return String(message || "").startsWith(SAVE_ERROR_PREFIX);
}
