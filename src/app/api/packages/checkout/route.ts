import { handleCheckout } from "../../../../customer/handlers.ts";

export const dynamic = "force-dynamic";

// Live payments are closed in this build: always 403, nothing is written.
export function POST(): Response {
  return handleCheckout();
}
