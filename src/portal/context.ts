// Process-wide PortalContext for the Next.js server: ONE database handle per server process
// (kept on globalThis so dev hot-reloads reuse it), migrated on first use. State persists
// across requests and restarts:
//   * DATABASE_URL set   -> that local PostgreSQL
//   * otherwise          -> PGlite on disk at PGLITE_DATA_DIR (default .data/pglite, git-ignored)
// PGlite is single-process: stop `npm run dev` / `npm run start` before `npm run db:reset`.
import { openDatabase, type Db } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { createOtpProvider } from "../otp/index.ts";
import type { OtpProvider } from "../otp/provider.ts";
import type { PortalContext } from "./handlers.ts";
import { sessionSecret } from "./session.ts";

const g = globalThis as typeof globalThis & { __xtPortalDb?: Promise<Db>; __xtOtp?: OtpProvider };

function database(): Promise<Db> {
  g.__xtPortalDb ??= openDatabase().then(async (db) => {
    await migrate(db);
    return db;
  }).catch((err) => {
    g.__xtPortalDb = undefined;
    throw err;
  });
  return g.__xtPortalDb;
}

export async function getPortalContext(): Promise<PortalContext> {
  return {
    db: await database(),
    otpProvider: () => (g.__xtOtp ??= createOtpProvider()),
    sessionSecret: () => sessionSecret(),
    secureCookies: process.env.NODE_ENV === "production" && process.env.PORTAL_INSECURE_COOKIES !== "1",
  };
}
