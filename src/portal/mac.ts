// MAC address normalisation. On the real network the MAC is supplied by the access point /
// controller redirect (P2-DEV-08+, firmware behaviour unverified). In this local build the
// portal asks for it or generates a locally-administered TEST MAC so the flow can be
// exercised without hardware. A MAC is NOT a permanent identity (private MAC randomisation),
// which is why replacement is a separate, unactivated hook (src/portal/device-replacement.ts).
import { randomBytes } from "node:crypto";

export type MacResult = { ok: true; mac: string } | { ok: false; reason: "invalid_mac"; message: string };

export function normalizeMac(raw: unknown): MacResult {
  const invalid: MacResult = {
    ok: false, reason: "invalid_mac",
    message: "Enter a device MAC address like 02:AB:CD:12:34:56.",
  };
  if (typeof raw !== "string") return invalid;
  const hex = raw.trim().toLowerCase().replace(/[\s:\-.]/g, "");
  if (!/^[0-9a-f]{12}$/.test(hex)) return invalid;
  if (hex === "000000000000" || hex === "ffffffffffff") return invalid;
  // Multicast bit set (first octet odd) can never be a client NIC.
  if (parseInt(hex.slice(0, 2), 16) & 1) return invalid;
  return { ok: true, mac: hex.match(/.{2}/g)!.join(":") };
}

/** Locally administered, unicast test MAC (02:xx:...) for development walkthroughs. */
export function randomTestMac(): string {
  const b = randomBytes(5);
  return ["02", ...Array.from(b, (x) => x.toString(16).padStart(2, "0"))].join(":");
}
