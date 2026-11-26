// Gate for local-development fixtures (P2-DEV-04): the dashboard fixture viewer and the
// automatic seeding of the illustrative package catalogue / fixture accounts.
//
//   NODE_ENV != production      -> enabled (npm run dev)
//   NODE_ENV = production       -> disabled unless DEV_FIXTURE_VIEWER=1 (LOCAL `npm run start`
//                                  and `npm run smoke` only; never set on a real deployment)
export function devFixturesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.NODE_ENV !== "production" || env.DEV_FIXTURE_VIEWER === "1";
}
