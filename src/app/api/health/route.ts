import { project, version11Modules, version11Tables } from "@/lib/project";

export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({
    status: "ok",
    service: project.product,
    brand: project.brand,
    operator: project.operator,
    job: project.job,
    stage: project.stage,
    appVersion: project.appVersion,
    dataModel: {
      version: project.dataModelVersion,
      moduleGroups: Object.keys(version11Modules).length,
      tableCount: version11Tables.length,
      tables: version11Tables,
    },
    integrations: {
      database: "local PGlite/PostgreSQL via src/db; wired to /portal (registration, OTP, devices), /dashboard and /packages (read-only)",
      payments: "not connected; checkout closed (Paystack test mode pending Quadri)",
      otp: "dev_stub only (no SMS sent); real provider pending Quadri (spend gate)",
      radius: "not connected (lab job later)",
      omadaController: "not connected",
    },
    time: new Date().toISOString(),
  });
}
