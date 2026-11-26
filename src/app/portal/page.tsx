"use client";
// Customer portal: welcome -> phone -> OTP -> devices + trial eligibility (P2-DEV-03).
// Local development only. Copy marked [Draft placeholder copy] waits for Bola's sign-off.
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
  customer: { id: string; phoneDisplay: string };
  maxDevices: number;
  devicesRegistered: number;
  devices: Device[];
  recentDeviceEvents: DeviceEvent[];
  trial: TrialState;
};
type Notice = { kind: "error" | "ok"; title: string; text: string } | null;
type Step = "loading" | "phone" | "otp" | "account";

const EVENT_LABELS: Record<string, string> = {
  registered: "Device registered",
  third_device_rejected: "Third device rejected (limit 2)",
  removed: "Device removed",
  authenticated: "Device connected",
};

function Draft() {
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
  const [phone, setPhone] = useState("");
  const [phoneDisplay, setPhoneDisplay] = useState("");
  const [code, setCode] = useState("");
  const [devCode, setDevCode] = useState<string | null>(null);
  const [state, setState] = useState<PortalState | null>(null);
  const [mac, setMac] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [deviceNotice, setDeviceNotice] = useState<Notice>(null);

  const load = useCallback(async () => {
    const { body } = await call("/api/portal/status");
    if (body.authenticated) {
      setState(body as PortalState);
      setStep("account");
    } else {
      setStep("phone");
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (step === "account" && !mac) setMac(testMac());
  }, [step, mac]);

  async function requestCode(e?: FormEvent) {
    e?.preventDefault();
    setBusy(true); setNotice(null);
    const { body } = await call("/api/portal/register", { method: "POST", body: JSON.stringify({ phone }) });
    setBusy(false);
    if (!body.ok) { setNotice({ kind: "error", title: "Could not send a code", text: body.message }); return; }
    setPhoneDisplay(body.phoneDisplay);
    setDevCode(body.devStubCode ?? null);
    setCode("");
    setStep("otp");
  }

  async function verify(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setNotice(null);
    const { body } = await call("/api/portal/verify-otp", { method: "POST", body: JSON.stringify({ phone, code }) });
    setBusy(false);
    if (!body.ok) { setNotice({ kind: "error", title: "Verification failed", text: body.message }); return; }
    setState(body as PortalState);
    setDevCode(null);
    setNotice({ kind: "ok", title: body.newAccount ? "Account created" : "Signed in",
      text: `${body.customer.phoneDisplay} is verified.` });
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
    setState(null); setPhone(""); setCode(""); setNotice(null); setDeviceNotice(null); setMac("");
    setStep("phone");
  }

  const stepIndex = step === "otp" ? 1 : step === "account" ? 2 : 0;
  const stepNames = ["Phone", "Verify", "Devices"];
  const full = state ? state.devicesRegistered >= state.maxDevices : false;

  return (
    <>
      <div className="xt-devbar">
        <strong>LOCAL DEVELOPMENT BUILD</strong> · No SMS is sent · No internet access is switched on
      </div>
      <header className="xt-header">
        <div className="xt-header-inner">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img className="xt-logo" src="/brand/xceltech/logo/lockup-horizontal-full-colour.svg"
            alt="Xcel Tech" width={168} height={47} />
          <span className="xt-pill">Wi-Fi</span>
        </div>
      </header>

      <main className="xt-main">
        <section className="xt-hero" aria-labelledby="xt-title">
          <Draft />
          <h1 id="xt-title">Neighbourhood Wi-Fi</h1>
          <p>
            Simple internet for your neighbourhood. Register your mobile number, add up to two devices,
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

        {step === "phone" && (
          <form className="xt-card" onSubmit={requestCode} noValidate>
            <h2>Enter your mobile number</h2>
            <p>One mobile number per account. We will send a 6-digit code to confirm it. <Draft /></p>
            <label className="xt-label" htmlFor="xt-phone">Mobile number</label>
            <input id="xt-phone" className="xt-input" type="tel" inputMode="tel" autoComplete="tel"
              placeholder="0803 123 4567" value={phone} onChange={(e) => setPhone(e.target.value)} required />
            <p className="xt-hint">Nigerian numbers like 0803 123 4567 or +234 803 123 4567.</p>
            <button className="xt-btn" type="submit" disabled={busy}>{busy ? "Sending…" : "Send code"}</button>
            {notice && <Alert notice={notice} />}
          </form>
        )}

        {step === "otp" && (
          <form className="xt-card" onSubmit={verify} noValidate>
            <h2>Enter the 6-digit code</h2>
            <p>Sent to <strong>{phoneDisplay}</strong>. The code expires in 10 minutes. <Draft /></p>
            {devCode && (
              <div className="xt-alert xt-alert-dev" role="status">
                <strong>DEV STUB OTP: no SMS was sent</strong>
                Local testing code: <span className="xt-devcode" data-testid="dev-otp">{devCode}</span>
              </div>
            )}
            <label className="xt-label" htmlFor="xt-code">Verification code</label>
            <input id="xt-code" className="xt-input xt-input-code" inputMode="numeric" autoComplete="one-time-code"
              maxLength={6} placeholder="••••••" value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} required />
            <button className="xt-btn" type="submit" disabled={busy || code.length !== 6}>
              {busy ? "Checking…" : "Verify number"}
            </button>
            {notice && <Alert notice={notice} />}
            <p className="xt-hint">
              <button type="button" className="xt-link" onClick={() => { setStep("phone"); setNotice(null); }}>Change number</button>
              {" · "}
              <button type="button" className="xt-link" onClick={() => void requestCode()}>Send a new code</button>
            </p>
          </form>
        )}

        {step === "account" && state && (
          <>
            <div className="xt-card">
              <div className="xt-account">
                <div>
                  <div className="xt-muted" style={{ margin: 0 }}>Account</div>
                  <strong style={{ fontSize: 18 }}>{state.customer.phoneDisplay}</strong>
                </div>
                <span className="xt-verified">✓ Number verified</span>
              </div>
              {notice && <Alert notice={notice} />}
            </div>

            <section className="xt-card xt-trial" aria-labelledby="xt-trial-h">
              <div className="xt-kicker">Free trial</div>
              <h2 id="xt-trial-h">{state.trial.headline}</h2>
              {state.trial.trialMinutesRemaining !== null && (
                <div className="xt-trial-minutes">{state.trial.trialMinutesRemaining}<small>minutes</small></div>
              )}
              <p style={{ marginTop: 10 }}>{state.trial.detail} <Draft /></p>
              <div className="xt-note">
                Status: <code>{state.trial.status}</code>. Development build: no internet access is
                switched on yet, so the trial clock has not started.
              </div>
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
                    </li>
                  );
                })}
              </ul>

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

            <button type="button" className="xt-btn xt-btn-ghost" onClick={() => void signOut()}>
              Sign out (restart walkthrough)
            </button>
          </>
        )}
      </main>

      <footer className="xt-footer">
        <p>Xcel Tech, owned and run by Excel Palace Global Concept.</p>
        <p>Private local development build · not a public service</p>
      </footer>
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
