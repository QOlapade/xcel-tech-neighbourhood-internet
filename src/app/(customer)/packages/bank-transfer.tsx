"use client";
// Pay-by-bank-transfer button and the customer's transfer list (interim, until Paystack).
// The amount always comes from the package row on the server; this page never sends one.
import { useCallback, useEffect, useState } from "react";

type Bank = { enabled: boolean; bankName?: string; accountNumber?: string; accountName?: string; instructions?: string | null };
type Transfer = {
  id: string; reference: string; packageName: string | null; amountLabel: string;
  status: "pending" | "confirmed" | "rejected"; createdAtWat: string; decidedAtWat: string | null; adminNote: string | null;
};

async function call(path: string, init?: RequestInit) {
  const res = await fetch(path, { ...init, headers: { "content-type": "application/json" }, cache: "no-store" });
  const body = await res.json().catch(() => ({ ok: false, message: `HTTP ${res.status}` }));
  return { status: res.status, body };
}

const changed = () => window.dispatchEvent(new Event("xt-transfers-changed"));

function Copy({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="xt-link" onClick={() => {
      void navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); });
    }}>{done ? "Copied" : "Copy"}</button>
  );
}

export function BankTransferButton({ packageId, packageName }: { packageId: string; packageName: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; signIn: boolean } | null>(null);
  const [result, setResult] = useState<{ transfer: Transfer; bank: Bank } | null>(null);

  async function start() {
    setBusy(true); setError(null);
    const { status, body } = await call("/api/payments/bank-transfer", { method: "POST", body: JSON.stringify({ packageId }) });
    setBusy(false);
    if (!body.ok) { setError({ text: body.message, signIn: status === 401 }); return; }
    setResult({ transfer: body.transfer, bank: body.bank });
    changed();
  }

  if (result) {
    const { transfer, bank } = result;
    return (
      <div className="xt-alert xt-alert-ok" role="status" data-testid="transfer-details">
        <strong>Send {transfer.amountLabel} for {packageName}</strong>
        <dl className="xt-kv" style={{ marginTop: 8 }}>
          <dt>Bank</dt><dd>{bank.bankName}</dd>
          <dt>Account number</dt><dd><b className="mono">{bank.accountNumber}</b> <Copy text={bank.accountNumber ?? ""} /></dd>
          <dt>Account name</dt><dd>{bank.accountName}</dd>
          <dt>Amount</dt><dd><b>{transfer.amountLabel}</b> (exactly)</dd>
          <dt>Reference</dt><dd><b className="mono" style={{ fontSize: 18 }}>{transfer.reference}</b> <Copy text={transfer.reference} /></dd>
        </dl>
        <p style={{ margin: "8px 0 0" }}>
          Put <b>{transfer.reference}</b> in the transfer description / narration. Your package starts as soon as we
          confirm the money has arrived.
        </p>
        {bank.instructions && <p style={{ margin: "8px 0 0" }}>{bank.instructions}</p>}
      </div>
    );
  }
  return (
    <>
      <button type="button" className="xt-btn" onClick={() => void start()} disabled={busy}>
        {busy ? "Please wait…" : "Pay by bank transfer"}
      </button>
      {error && (
        <div className="xt-alert xt-alert-error" role="alert">
          <strong>Could not start the payment</strong>
          {error.text} {error.signIn && <a href="/portal">Sign in or create an account</a>}
        </div>
      )}
    </>
  );
}

const STATUS_LABEL = { pending: "Waiting for confirmation", confirmed: "Confirmed — package active", rejected: "Not received" };

export function MyTransfers() {
  const [transfers, setTransfers] = useState<Transfer[] | null>(null);
  const load = useCallback(async () => {
    const { body } = await call("/api/payments/bank-transfer");
    setTransfers(body.ok ? body.transfers : null);
  }, []);
  useEffect(() => {
    void load();
    const on = () => void load();
    window.addEventListener("xt-transfers-changed", on);
    return () => window.removeEventListener("xt-transfers-changed", on);
  }, [load]);
  if (!transfers || transfers.length === 0) return null;
  return (
    <section className="xt-card" aria-labelledby="xt-transfers-h" data-testid="my-transfers">
      <h2 id="xt-transfers-h">Your bank transfers</h2>
      <ul className="xt-log">
        {transfers.map((t) => (
          <li key={t.id} data-type={t.status}>
            <span>
              <b className="mono">{t.reference}</b> · {t.packageName} · {t.amountLabel}
              <br />{STATUS_LABEL[t.status]}{t.adminNote ? ` — ${t.adminNote}` : ""}
            </span>
            <time>{t.decidedAtWat ?? t.createdAtWat}</time>
          </li>
        ))}
      </ul>
      <button type="button" className="xt-link" onClick={() => void load()}>Refresh</button>
    </section>
  );
}
