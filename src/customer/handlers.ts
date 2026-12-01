// HTTP contract for the customer dashboard and package catalogue (P2-DEV-04). Framework-free
// like src/portal/handlers.ts: the Next.js routes and server pages call these, and the tests
// and walkthrough exercise the same code on a fresh database.
//
//   GET  /api/dashboard                         -> signed-in customer's dashboard (portal session cookie)
//   GET  /api/dashboard?fixture=trial-exhausted -> LOCAL DEVELOPMENT FIXTURE VIEWER (illustrative data)
//   GET  /api/dashboard?fixture=paid-active
//   GET  /api/packages                          -> catalogue with price-source badges, checkout closed
//   POST /api/packages/checkout                 -> always 403 live_payments_closed (no DB write at all)
import type { PortalContext } from "../portal/handlers.ts";
import { getCookie, readSessionToken, SESSION_COOKIE } from "../portal/session.ts";
import type { Customer } from "../db/types.ts";
import { getDashboard, type DashboardView } from "./dashboard.ts";
import { devFixturesEnabled } from "./dev-fixtures.ts";
import { ensureFixtureAccounts, FIXTURE_KEYS, isFixtureKey } from "./fixtures.ts";
import { CHECKOUT_CLOSED, ensureCatalogueSeeded, getCatalogue, type Catalogue } from "./packages.ts";

export interface CustomerContext extends PortalContext {
  /** Fixture viewer + auto-seeding allowed (see devFixturesEnabled). */
  devFixtures: boolean;
}

export function customerContext(portal: PortalContext, env: Record<string, string | undefined> = process.env): CustomerContext {
  return { ...portal, devFixtures: devFixturesEnabled(env) };
}

export type DashboardResult =
  | { kind: "dashboard"; view: DashboardView }
  | { kind: "signed_out" }
  | { kind: "fixture_viewer_disabled" }
  | { kind: "unknown_fixture"; fixture: string };

/** Resolves what /dashboard shows: a fixture account (dev viewer) or the session's own account. */
export async function resolveDashboard(
  ctx: CustomerContext, input: { fixture?: string | null; sessionToken?: string | null },
): Promise<DashboardResult> {
  if (input.fixture) {
    if (!ctx.devFixtures) return { kind: "fixture_viewer_disabled" };
    if (!isFixtureKey(input.fixture)) return { kind: "unknown_fixture", fixture: input.fixture };
    const ids = await ensureFixtureAccounts(ctx.db);
    return { kind: "dashboard", view: await getDashboard(ctx.db, ids[input.fixture], { fixtureKey: input.fixture }) };
  }
  let customerId: string | null = null;
  try {
    customerId = readSessionToken(input.sessionToken, ctx.sessionSecret());
  } catch {
    customerId = null; // no session secret configured: nobody is signed in
  }
  if (!customerId) return { kind: "signed_out" };
  const [customer] = await ctx.db.query<Customer>(
    "SELECT id FROM customers WHERE id = $1 AND account_status = 'active' AND identity_verified_at IS NOT NULL", [customerId]);
  if (!customer) return { kind: "signed_out" };
  return { kind: "dashboard", view: await getDashboard(ctx.db, customer.id) };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

const fixtureViewer = (ctx: CustomerContext) => ({
  enabled: ctx.devFixtures,
  label: "LOCAL DEVELOPMENT FIXTURE VIEWER",
  fixtures: ctx.devFixtures ? FIXTURE_KEYS.map((k) => ({ key: k, url: `/dashboard?fixture=${k}`, api: `/api/dashboard?fixture=${k}` })) : [],
});

// GET /api/dashboard[?fixture=trial-exhausted|paid-active]
export async function handleDashboard(request: Request, ctx: CustomerContext): Promise<Response> {
  const fixture = new URL(request.url).searchParams.get("fixture");
  const result = await resolveDashboard(ctx, { fixture, sessionToken: getCookie(request, SESSION_COOKIE) });
  switch (result.kind) {
    case "dashboard":
      return json(200, { ...result.view, fixtureViewer: fixtureViewer(ctx) });
    case "signed_out":
      return json(200, { ok: true, authenticated: false, source: null,
        message: "Not signed in. Sign in on /portal first.", fixtureViewer: fixtureViewer(ctx) });
    case "fixture_viewer_disabled":
      return json(403, { ok: false, error: "fixture_viewer_disabled",
        message: "The fixture viewer is only available in local development (DEV_FIXTURE_VIEWER=1 under NODE_ENV=production)." });
    case "unknown_fixture":
      return json(404, { ok: false, error: "unknown_fixture",
        message: `Unknown fixture "${result.fixture}". Use one of: ${FIXTURE_KEYS.join(", ")}.` });
  }
}

/** Catalogue for the page and the API (seeds the illustrative fixtures first in local dev). */
export async function loadCatalogue(ctx: CustomerContext): Promise<Catalogue> {
  if (ctx.devFixtures) await ensureCatalogueSeeded(ctx.db);
  // Real customers only see packages that are on sale; local dev also shows fixtures / drafts.
  return getCatalogue(ctx.db, { onlyOnSale: !ctx.devFixtures });
}

// GET /api/packages
export async function handlePackages(_request: Request, ctx: CustomerContext): Promise<Response> {
  return json(200, await loadCatalogue(ctx));
}

// POST /api/packages/checkout — deliberately a stub: live payments are closed in P2-DEV-04.
export function handleCheckout(): Response {
  return json(403, { ok: false, error: "live_payments_closed", livePaymentsEnabled: false, message: CHECKOUT_CLOSED.notice });
}
