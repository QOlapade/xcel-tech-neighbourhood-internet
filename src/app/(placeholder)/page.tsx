import Link from "next/link";

export default function WelcomePage() {
  return (
    <>
      <div className="card">
        <h1>Welcome (placeholder)</h1>
        <p>
          This is a private development placeholder for the neighbourhood Wi-Fi portal. It does not
          register anyone, take payments or control network access.
        </p>
      </div>
      <div className="card">
        <h2>Planned customer journey</h2>
        <ol>
          <li>Connect to the open public SSID.</li>
          <li>Branded captive portal opens.</li>
          <li>Verify a mobile number by OTP and register the device (max 2 per account).</li>
          <li>One 60-minute trial of accumulated connected time (no daily reset).</li>
          <li>Trial exhausted: access suspended, payment required.</li>
          <li>Pick a time, data or combined package; pay via Paystack checkout.</li>
          <li>Server verifies the payment; only then is the paid allowance credited.</li>
          <li>Paid allowance exhausted: one further 60-minute trial becomes available.</li>
          <li>That trial exhausted: payment required again.</li>
        </ol>
        <p>
          <Link href="/portal">Open the captive portal placeholder</Link>
        </p>
      </div>
    </>
  );
}
