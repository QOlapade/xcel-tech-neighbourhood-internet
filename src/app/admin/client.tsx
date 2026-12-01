"use client";
// Client pieces of the private admin console: sign-in form, sign-out and a generic JSON action
// form that calls the guarded /api/admin/* routes and refreshes the server-rendered page.
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

async function send(path: string, method: string, body?: unknown) {
  const res = await fetch(path, {
    method, cache: "no-store", credentials: "same-origin",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await res.json().catch(() => ({ ok: false, message: `HTTP ${res.status}` }));
  return { status: res.status, data: data as Record<string, unknown> };
}

export function LoginForm() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    const r = await send("/api/admin/login", "POST", { email: f.get("email"), password: f.get("password") });
    setBusy(false);
    if (r.status === 200) router.refresh();
    else setError(String(r.data.message ?? r.data.error ?? `HTTP ${r.status}`));
  }
  return (
    <form className="xa-form" onSubmit={onSubmit} data-testid="admin-login-form">
      <label>Admin e-mail<input name="email" type="email" autoComplete="username" required /></label>
      <label>Password<input name="password" type="password" autoComplete="current-password" required minLength={12} /></label>
      <button className="xa-btn" type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
      {error && <p className="xa-msg err" role="alert">{error}</p>}
    </form>
  );
}

export function LogoutButton() {
  const router = useRouter();
  return (
    <button className="xa-btn xa-btn-ghost xa-btn-sm" type="button"
      onClick={async () => { await send("/api/admin/logout", "POST"); router.refresh(); }}>
      Sign out
    </button>
  );
}

export type FieldSpec =
  | { name: string; label: string; type: "text" | "textarea"; required?: boolean; defaultValue?: string; placeholder?: string; wide?: boolean }
  | { name: string; label: string; type: "number"; required?: boolean; defaultValue?: number | null; scale?: number; step?: string; placeholder?: string }
  | { name: string; label: string; type: "select"; options: { value: string; label: string }[]; defaultValue?: string };

/**
 * Renders `fields`, converts number inputs (× scale, empty -> null), merges `fixed`, and sends
 * the JSON body to `endpoint`. `nest` puts the numeric fields under a key (e.g. packages[0]).
 */
export function ActionForm(props: {
  endpoint: string; method: "POST" | "PUT" | "PATCH" | "DELETE"; submitLabel: string; fields?: FieldSpec[];
  fixed?: Record<string, unknown>; nestAs?: string; confirm?: string; ghost?: boolean; small?: boolean; testId?: string;
  /** Show this field of a successful response (e.g. a one-time temporary password) instead of "Saved.". */
  showResultKey?: string; resultLabel?: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ err: boolean; text: string } | null>(null);
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (props.confirm && !window.confirm(props.confirm)) return;
    const f = new FormData(e.currentTarget);
    const body: Record<string, unknown> = { ...(props.fixed ?? {}) };
    for (const field of props.fields ?? []) {
      const raw = String(f.get(field.name) ?? "").trim();
      if (field.type === "number") {
        body[field.name] = raw === "" ? null : Math.round(Number(raw) * (field.scale ?? 1));
      } else {
        body[field.name] = raw;
      }
    }
    setBusy(true);
    const r = await send(props.endpoint, props.method, props.nestAs ? { [props.nestAs]: [body] } : body);
    setBusy(false);
    if (r.status >= 200 && r.status < 300) {
      if (props.showResultKey && r.data[props.showResultKey] !== undefined) {
        setMsg({ err: false, text: `${props.resultLabel ?? props.showResultKey}: ${String(r.data[props.showResultKey])}` });
        return; // keep it on screen; refreshing would clear it
      }
      setMsg({ err: false, text: "Saved." });
      router.refresh();
    } else {
      setMsg({ err: true, text: String(r.data.message ?? r.data.error ?? `HTTP ${r.status}`) });
    }
  }
  const fields = props.fields ?? [];
  return (
    <form className={fields.length ? "xa-form" : "xa-inline"} onSubmit={onSubmit} data-testid={props.testId}>
      {fields.map((field) => (
        <label key={field.name} className={"wide" in field && field.wide ? "wide" : undefined}>
          {field.label}
          {field.type === "select" ? (
            <select name={field.name} defaultValue={field.defaultValue}>
              {field.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          ) : field.type === "textarea" ? (
            <textarea name={field.name} rows={2} required={field.required} defaultValue={field.defaultValue} placeholder={field.placeholder} />
          ) : field.type === "number" ? (
            <input name={field.name} type="number" step={field.step ?? "any"} min="0" required={field.required}
              defaultValue={field.defaultValue === null || field.defaultValue === undefined ? "" : field.defaultValue / (field.scale ?? 1)}
              placeholder={field.placeholder} />
          ) : (
            <input name={field.name} type="text" required={field.required} defaultValue={field.defaultValue} placeholder={field.placeholder} />
          )}
        </label>
      ))}
      <button className={`xa-btn${props.ghost ? " xa-btn-ghost" : ""}${props.small ? " xa-btn-sm" : ""}`} type="submit" disabled={busy}>
        {busy ? "Working…" : props.submitLabel}
      </button>
      {msg && <span className={`xa-msg${msg.err ? " err" : ""}`} role={msg.err ? "alert" : "status"}>{msg.text}</span>}
    </form>
  );
}
