// Tiny HTTP helpers shared by the admin handlers (framework-free, like src/portal/handlers.ts).
export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
      ...headers,
    },
  });
}

/** Parses a JSON object body; anything else -> null. */
export async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  const text = await request.text();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export class AdminInputError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "AdminInputError";
    this.code = code;
    this.status = status;
  }
}

export const isUuid = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);

/** Required free-text reason (1..500 chars after trimming). */
export function requireReason(body: Record<string, unknown>, field = "reason"): string {
  const v = body[field];
  if (typeof v !== "string" || !v.trim()) throw new AdminInputError("reason_required", `"${field}" is required`);
  if (v.trim().length > 500) throw new AdminInputError("reason_too_long", `"${field}" must be at most 500 characters`);
  return v.trim();
}
