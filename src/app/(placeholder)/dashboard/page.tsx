export default function DashboardPlaceholder() {
  const rows: [string, string][] = [
    ["Account / trial status", "— (not connected to the entitlement engine)"],
    ["Remaining time", "—"],
    ["Remaining data", "—"],
    ["Registered devices", "— of 2"],
    ["Package expiry", "—"],
    ["Payment history", "—"],
  ];
  return (
    <div className="card">
      <h1>Customer dashboard (placeholder)</h1>
      <table>
        <tbody>
          {rows.map(([label, value]) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              <td>{value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
