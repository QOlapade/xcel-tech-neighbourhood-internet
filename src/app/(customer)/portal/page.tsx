"use client";
// Customer portal: welcome -> sign up / sign in (e-mail + password) -> devices + trial eligibility.
// Brand header, dev banner, nav and footer come from the shared (customer) layout (P2-DEV-04).
// Copy marked [Draft placeholder copy] (shown in development only) waits for Bola's sign-off.
// No internet access is authorised by anything on this page.
import { useCallback, useEffect, useState, type FormEvent } from "react";

type TrialState = {
  status: string;
  eligible: boolean;
  trialAllowanceMinutes: number;
  trialMinutesRemaining: number | null;
  headline: string;
  detail: string;
};
type Device = { id: string; slot: number; label: string | null; macAddress: string };
type DeviceEvent = { id: number; eventType: string; observedMac: string | null; occurredAt: string };
type PortalState = {
  authenticated: true;
  customer: { id: string; phoneDisplay: string; email: string | null; displayName: string | null };
  maxDevices: number;
  devicesRegistered: number;
  devices: Device[];
  recentDeviceEvents: DeviceEvent[];
  trial: TrialState;
};
type Notice = { kind: "error" | "ok"; title: string; text: string } | null;
type Step = "loading" | "signin" | "signup" | "account";

const EVENT_LABELS: Record<string, string> = {
  registered: "Device registered",
  third_device_rejected: "Third device rejected (limit 2)",
  removed: "Device removed",
  authenticated: "Device connected",
};

function Draft() {
  if (process.env.NODE_ENV === "production") return null;
  return <span className="xt-draft">Draft placeholder copy</span>;
}

async function call(path: string, init?: RequestInit) {
  const res = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    cache: "no-store",
  });
  const body = await res.json().catch(() => ({ ok: false, message: `HTTP ${res.status}` }));
  return { status: res.status, body };
}

function testMac(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  return ["02", ...Array.from(bytes, (b) => b.toString(16).padStart(2, "0"))].join(":");
}

export default function PortalPage() {
  const [step, setStep] = useState<Step>("loading");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [phone, setPhone] = useState("");
  const [state, setState] = useState<PortalState | null>(null);
  const [mac, setMac] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [deviceNotice, setDeviceNotice] = useState<Notice>(null);
  // Set when Omada sent the guest here from the Xcel Tech Wi-Fi (clientMac, apMac, ...).
  const [omada, setOmada] = useState<Record<string, string> | null>(null);
  const [connectNotice, setConnectNotice] = useState<Notice>(null);
  const manualDevices = !omada && process.env.NODE_ENV !== "production";

  useEffect(() => {
    try {
      const q = new URLSearchParams(window.location.search);
      if (q.get("clientMac")) {
        const ctx = Object.fromEntries(q.entries());
        sessionStorage.setItem("xt_omada", JSON.stringify(ctx));
        setOmada(ctx);
        window.history.replaceState(null, "", window.location.pathname);
      } else {
        const saved = sessionStorage.getItem("xt_omada");
        if (saved) setOmada(JSON.parse(saved));
      }
    } catch { /* storage unavailable: connect needs the redirect again */ }
  }, []);

  async function connect() {
    if (!omada) return;
    setBusy(true); setConnectNotice(null);
    const { body } = await call("/api/portal/connect", { method: "POST", body: JSON.stringify({ omada }) });
    if (body.state) setState(body.state as PortalState);
    if (!body.ok) {
      setBusy(false);
      setConnectNotice({ kind: "error", title: body.error === "no_allowance" ? "Nothing left to use" : "Could not connect", text: body.message });
      return;
    }
    // Hand the one-time login to the Omada controller (it checks it with RADIUS, then lets you online).
    const form = document.createElement("form");
    form.method = "POST";
    form.action = body.authUrl;
    for (const [k, v] of Object.entries(body.fields as Record<string, string>)) {
      const input = document.createElement("input");
      input.type = "hidden"; input.name = k; input.value = v;
      form.appendChild(input);
    }
    document.body.appendChild(form);
    try { sessionStorage.removeItem("xt_omada"); } catch { /* ignore */ }
    form.submit();
  }

  async function removeDevice(id: string, name: string) {
    if (!window.confirm(`Remove ${name} from your account? You can add another device in its place.`)) return;
    setBusy(true);
    const { body } = await call(`/api/portal/devices/${id}`, { method: "DELETE" });
    setBusy(false);
    if (body.ok) { setState(body as PortalState); setConnectNotice(null); setDeviceNotice({ kind: "ok", title: "Device removed", text: name }); }
    else setDeviceNotice({ kind: "error", title: "Could not remove the device", text: body.message });
  }

  const load = useCallback(async () => {
    const { body } = await call("/api/portal/status");
    if (body.authenticated) {
      setState(body as PortalState);
      setStep("account");
    } else {
      setStep("signin");
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (step === "account" && !mac && manualDevices) setMac(testMac());
  }, [step, mac, manualDevices]);

  async function submitAuth(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setNotice(null);
    const signup = step === "signup";
    const { body } = await call(signup ? "/api/portal/signup" : "/api/portal/login", {
      method: "POST",
      body: JSON.stringify(signup ? { email, password, displayName, phone } : { email, password }),
    });
    setBusy(false);
    if (!body.ok) {
      setNotice({ kind: "error", title: signup ? "Could not create your account" : "Could not sign you in", text: body.message });
      return;
    }
    setState(body as PortalState);
    setPassword("");
    setNotice({ kind: "ok", title: body.newAccount ? "Account created" : "Signed in", text: `Welcome, ${body.customer.displayName ?? body.customer.email}.` });
    setStep("account");
  }

  async function addDevice(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setDeviceNotice(null); setNotice(null);
    const { status, body } = await call("/api/portal/devices", {
      method: "POST", body: JSON.stringify({ macAddress: mac, label }),
    });
    setBusy(false);
    if (body.state) setState(body.state as PortalState);
    if (!body.ok) {
      setDeviceNotice({ kind: "error",
        title: status === 409 && body.error === "device_limit_reached" ? "Maximum 2 devices reached" : "Device not added",
        text: body.message });
      return;
    }
    setDeviceNotice({ kind: "ok", title: `Device ${body.device.slot} registered`, text: body.device.label ?? body.device.macAddress });
    setLabel("");
    setMac(testMac());
  }

  async function signOut() {
    await call("/api/portal/session", { method: "DELETE" });
    setState(null); setPassword(""); setNotice(null); setDeviceNotice(null); setMac("");
    setStep("signin");
  }

  const stepIndex = step === "account" ? 1 : 0;
  const stepNames = ["Account", "Devices"];
  const full = state ? state.devicesRegistered >= state.maxDevices : false;

  return (
    <>
      <section className="xt-hero" aria-labelledby="xt-title">
        <Draft />
        <h1 id="xt-title">Neighbourhood Wi-Fi</h1>
        <p>
          Simple internet for your neighbourhood. Create an account with your e-mail, add up to two devices,
          and start with a free 60-minute trial.
        </p>
      </section>

      <ol className="xt-steps" aria-label="Registration steps">
        {stepNames.map((name, i) => (
          <li key={name} data-state={i < stepIndex ? "done" : i === stepIndex ? "current" : "todo"}>
            {i + 1}. {name}
          </li>
        ))}
      </ol>

      {step === "loading" && <div className="xt-card"><p>Loading…</p></div>}

      {(step === "signin" || step === "signup") && (
        <form className="xt-card" onSubmit={submitAuth} noValidate>
          <h2>{step === "signup" ? "Create your account" : "Sign in"}</h2>
          <p>
            {step === "signup"
              ? "Use your e-mail address and choose a password (at least 8 characters)."
              : "Sign in with the e-mail and password you signed up with."} <Draft />
          </p>
          {step === "signup" && (
            <>
              <label className="xt-label" htmlFor="xt-name">Your name</label>
              <input id="xt-name" className="xt-input" style={{ fontSize: 16 }} autoComplete="name" maxLength={80}
                placeholder="e.g. Ada Obi" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
            </>
          )}
          <label className="xt-label" htmlFor="xt-email">E-mail</label>
          <input id="xt-email" className="xt-input" style={{ fontSize: 16 }} type="email" inputMode="email"
            autoComplete="email" autoCapitalize="off" spellCheck={false} placeholder="name@example.com"
            value={email} onChange={(e) => setEmail(e.target.value)} required />
          <label className="xt-label" htmlFor="xt-password">Password</label>
          <input id="xt-password" className="xt-input" style={{ fontSize: 16 }} type="password"
            autoComplete={step === "signup" ? "new-password" : "current-password"} minLength={8}
            value={password} onChange={(e) => setPassword(e.target.value)} required />
          {step === "signup" && (
            <>
              <label className="xt-label" htmlFor="xt-phone">Mobile number (optional)</label>
              <input id="xt-phone" className="xt-input" style={{ fontSize: 16 }} type="tel" inputMode="tel"
                autoComplete="tel" placeholder="0803 123 4567" value={phone} onChange={(e) => setPhone(e.target.value)} />
              <p className="xt-hint">So we can reach you about your payments. Not used to sign in.</p>
            </>
          )}
          <button className="xt-btn" type="submit" disabled={busy || !email || password.length < (step === "signup" ? 8 : 1)}>
            {busy ? "Please wait…" : step === "signup" ? "Create account" : "Sign in"}
          </button>
          {notice && <Alert notice={notice} />}
          <p className="xt-hint">
            {step === "signup" ? "Already have an account? " : "New here? "}
            <button type="button" className="xt-link"
              onClick={() => { setStep(step === "signup" ? "signin" : "signup"); setNotice(null); }}>
              {step === "signup" ? "Sign in" : "Create an account"}
            </button>
            {step === "signin" && <> · Forgot your password? Ask Xcel Tech to reset it.</>}
          </p>
        </form>
      )}

      {step === "account" && state && (
        <>
          <div className="xt-card">
            <div className="xt-account">
              <div>
                <div className="xt-muted" style={{ margin: 0 }}>Account</div>
                <strong style={{ fontSize: 18 }}>{state.customer.displayName ?? state.customer.phoneDisplay}</strong>
                {state.customer.displayName && <div className="xt-muted" style={{ margin: 0 }}>{state.customer.phoneDisplay}</div>}
              </div>
              <span className="xt-verified">✓ Signed in</span>
            </div>
            {notice && <Alert notice={notice} />}
          </div>

          {omada && (
            <section className="xt-card" aria-labelledby="xt-connect-h" data-testid="connect-card">
              <h2 id="xt-connect-h">Connect this device</h2>
              <p>You are on the Xcel Tech Wi-Fi{omada.ssidName ? ` (${omada.ssidName})` : ""}. Tap below to go online with your account.</p>
              <button type="button" className="xt-btn" onClick={() => void connect()} disabled={busy}>
                {busy ? "Connecting…" : "Connect to the internet"}
              </button>
              {connectNotice && <Alert notice={connectNotice} />}
              {connectNotice && <p className="xt-hint"><a href="/packages">Buy a package</a></p>}
            </section>
          )}

          <section className="xt-card xt-trial" aria-labelledby="xt-trial-h">
            <div className="xt-kicker">Free trial</div>
            <h2 id="xt-trial-h">{state.trial.headline}</h2>
            {state.trial.trialMinutesRemaining !== null && (
              <div className="xt-trial-minutes">{state.trial.trialMinutesRemaining}<small>minutes</small></div>
            )}
            <p style={{ marginTop: 10 }}>{state.trial.detail} <Draft /></p>
            <div className="xt-note">The clock only runs while one of your devices is online.</div>
          </section>

          <section className="xt-card" aria-labelledby="xt-dev-h">
            <h2 id="xt-dev-h">Your devices</h2>
            <div className="xt-count" data-testid="device-count">
              <b>{state.devicesRegistered} / {state.maxDevices}</b>
              <span>devices registered · they share one balance</span>
            </div>
            <ul className="xt-slots">
              {Array.from({ length: state.maxDevices }, (_, i) => {
                const d = state.devices.find((x) => x.slot === i + 1);
                return (
                  <li className="xt-slot" key={i} data-empty={!d}>
                    <span className="xt-slot-n">{i + 1}</span>
                    <span className="xt-slot-body">
                      <strong>{d ? d.label ?? `Device ${d.slot}` : "Empty slot"}</strong>
                      <span>{d ? d.macAddress : "Not registered"}</span>
                    </span>
                    {d && (
                      <button type="button" className="xt-link" disabled={busy}
                        onClick={() => void removeDevice(d.id, d.label ?? `Device ${d.slot}`)}>Remove</button>
                    )}
                  </li>
                );
              })}
            </ul>

            {!manualDevices && !omada && (
              <p className="xt-hint">To add a device, join the Xcel Tech Wi-Fi on it and sign in. It is added when you tap Connect.</p>
            )}
            {manualDevices && !full && (
            <form onSubmit={addDevice} noValidate>
              <label className="xt-label" htmlFor="xt-label">Device name (optional)</label>
              <input id="xt-label" className="xt-input" style={{ fontSize: 16 }} maxLength={40}
                placeholder={full ? "e.g. Tablet" : `e.g. ${state.devicesRegistered === 0 ? "My phone" : "Laptop"}`}
                value={label} onChange={(e) => setLabel(e.target.value)} />
              <label className="xt-label" htmlFor="xt-mac">Device MAC address (test value)</label>
              <div className="xt-row">
                <input id="xt-mac" className="xt-input" value={mac} onChange={(e) => setMac(e.target.value)}
                  autoCapitalize="off" spellCheck={false} />
                <button type="button" className="xt-btn xt-btn-ghost" onClick={() => setMac(testMac())}>New</button>
              </div>
              <p className="xt-hint">
                Development only: a random test MAC is filled in. On the live network the access point supplies it.
              </p>
              <button className="xt-btn" type="submit" disabled={busy}>
                {busy ? "Adding…" : `Add device ${Math.min(state.devicesRegistered + 1, state.maxDevices + 1)}`}
              </button>
            </form>
            )}
            {deviceNotice && <Alert notice={deviceNotice} />}
          </section>

          {state.recentDeviceEvents.length > 0 && (
            <section className="xt-card" aria-labelledby="xt-log-h">
              <h2 id="xt-log-h">Device activity</h2>
              <ul className="xt-log">
                {state.recentDeviceEvents.map((e) => (
                  <li key={e.id} data-type={e.eventType}>
                    <span>
                      {EVENT_LABELS[e.eventType] ?? e.eventType}
                      {e.observedMac && <><br /><code>{e.observedMac}</code></>}
                    </span>
                    <time dateTime={e.occurredAt}>
                      {new Date(e.occurredAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                    </time>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <a className="xt-btn xt-btn-link" href="/packages">Buy a package</a>
          <a className="xt-btn xt-btn-link" href="/dashboard">Open your dashboard</a>

          <button type="button" className="xt-btn xt-btn-ghost" onClick={() => void signOut()}>
            Sign out
          </button>
        </>
      )}
    </>
  );
}

function Alert({ notice }: { notice: NonNullable<Notice> }) {
  return (
    <div className={`xt-alert ${notice.kind === "error" ? "xt-alert-error" : "xt-alert-ok"}`}
      role={notice.kind === "error" ? "alert" : "status"}>
      <strong>{notice.title}</strong>
      {notice.text}
    </div>
  );
}
