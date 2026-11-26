// Server-side CustomerContext: the portal's process-wide database plus the dev-fixture gate.
import { getPortalContext } from "../portal/context.ts";
import { customerContext, type CustomerContext } from "./handlers.ts";

export async function getCustomerContext(): Promise<CustomerContext> {
  return customerContext(await getPortalContext());
}
