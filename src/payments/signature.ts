// Paystack webhook signature: x-paystack-signature = hex(HMAC-SHA512(secret, exact raw body)).
// Checked on the raw bytes BEFORE the body is parsed; constant-time comparison.
import { createHmac, timingSafeEqual } from "node:crypto";

export function computeWebhookSignature(secret: string, rawBody: string | Buffer): string {
  return createHmac("sha512", secret).update(rawBody).digest("hex");
}

export type SignatureCheck = "valid" | "missing" | "malformed" | "mismatch";

export function checkWebhookSignature(secret: string, rawBody: string | Buffer, header: string | null | undefined): SignatureCheck {
  const given = (header ?? "").trim();
  if (given === "") return "missing";
  if (!/^[0-9a-fA-F]{128}$/.test(given)) return "malformed";
  const expected = Buffer.from(computeWebhookSignature(secret, rawBody), "hex");
  const actual = Buffer.from(given, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual) ? "valid" : "mismatch";
}
