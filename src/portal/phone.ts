// Phone-number normalisation for the portal. Every number is stored as E.164 so one
// physical number maps to exactly one customers.phone_e164 row (UNIQUE), whatever format
// the customer typed.
//
// Accepted (default, documented in docs/PORTAL-P2-DEV-03.md, Quadri may narrow it):
//   * Nigerian national format  0XXXXXXXXXX (11 digits, leading 0)  -> +234XXXXXXXXXX
//   * Nigerian with country code 234XXXXXXXXXX / +234XXXXXXXXXX / 00234XXXXXXXXXX
//   * Any other international number written with a leading + (generic E.164, 8-15 digits)
// Nigerian numbers must have 10 national digits starting 7, 8 or 9 (mobile ranges).
// Spaces, dashes, dots and brackets are ignored.

export type PhoneResult =
  | { ok: true; e164: string }
  | { ok: false; reason: "invalid_phone"; message: string };

const NG_NATIONAL = /^[789][0-9]{9}$/;
const E164 = /^\+[1-9][0-9]{7,14}$/;

export function normalizePhone(raw: unknown): PhoneResult {
  const invalid = (message: string): PhoneResult => ({ ok: false, reason: "invalid_phone", message });
  if (typeof raw !== "string" || !raw.trim()) return invalid("Enter your mobile number.");
  const compact = raw.trim().replace(/[\s\-().]/g, "");
  if (!/^\+?[0-9]+$/.test(compact)) return invalid("Use digits only, for example 0803 123 4567.");

  let ng: string | null = null;
  if (/^0[0-9]{10}$/.test(compact)) ng = compact.slice(1);
  else if (/^(\+|00)?234[0-9]+$/.test(compact)) ng = compact.replace(/^(\+|00)?234/, "").replace(/^0/, "");

  if (ng !== null) {
    if (!NG_NATIONAL.test(ng)) return invalid("That does not look like a Nigerian mobile number.");
    return { ok: true, e164: `+234${ng}` };
  }
  if (compact.startsWith("+") && E164.test(compact)) return { ok: true, e164: compact };
  return invalid("Enter a Nigerian mobile number (e.g. 0803 123 4567) or an international number starting with +.");
}

/** "+2348031234567" -> "+234 803 123 4567" for display; other numbers unchanged. */
export function formatPhone(e164: string): string {
  const m = /^\+234([0-9]{3})([0-9]{3})([0-9]{4})$/.exec(e164);
  return m ? `+234 ${m[1]} ${m[2]} ${m[3]}` : e164;
}

/** What to show for an account: its login e-mail, else its (legacy) phone number. */
export function accountLabel(c: { email?: string | null; phone_e164: string | null }): string {
  if (c.email) return c.email;
  return c.phone_e164 ? formatPhone(c.phone_e164) : "—";
}

/** "+2348031234567" -> "+234 803 *** 4567" for logs. */
export function maskPhone(e164: string): string {
  return e164.length > 8 ? `${e164.slice(0, 7)}***${e164.slice(-4)}` : "***";
}
