export default function CaptivePortalPlaceholder() {
  return (
    <div className="card">
      <h1>Captive portal (placeholder)</h1>
      <p>Later jobs add phone OTP, device registration and the trial display here.</p>
      <form aria-disabled="true">
        <label htmlFor="phone">Mobile number</label>
        <br />
        <input id="phone" type="tel" placeholder="080XXXXXXXX" disabled />
        <br />
        <button type="button" disabled>
          Send OTP (disabled: OTP flow arrives in P2-DEV-03)
        </button>
      </form>
      <p>
        <small>No phone numbers are collected by this build.</small>
      </p>
    </div>
  );
}
