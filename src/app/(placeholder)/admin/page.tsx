export default function AdminPlaceholder() {
  const planned = [
    "Active customers, today's revenue, connected devices, data consumed",
    "Customer suspension and device removal",
    "Package creation and pricing (data-driven)",
    "Payment reconciliation",
    "Bandwidth configuration and usage reports",
    "WAN monitoring (Airtel primary, Starlink backup)",
    "Audit logs",
    "Disconnect one customer immediately without restarting the network",
  ];
  return (
    <div className="card">
      <h1>Private admin (placeholder)</h1>
      <p>
        No authentication exists yet, so this page shows no data. The real admin portal must be
        private, restricted to authorised administrators, and protected by MFA.
      </p>
      <h2>Planned sections</h2>
      <ul>
        {planned.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}
