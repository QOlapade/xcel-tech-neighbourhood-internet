import { illustrativeFixturePackages } from "@/lib/project";

export default function FixturePackagesPage() {
  return (
    <>
      <div className="fixture-banner">
        ILLUSTRATIVE FIXTURES ONLY — not approved commercial offers or tariffs. Names, allowances and
        validity come from the illustrative table in the project spec. No prices are shown because
        official prices have not been set by Quadri.
      </div>
      <div className="card">
        <h1>Packages (illustrative fixtures)</h1>
        <table>
          <thead>
            <tr>
              <th>Fixture</th>
              <th>Type</th>
              <th>Allowance</th>
              <th>Validity</th>
              <th>Price</th>
            </tr>
          </thead>
          <tbody>
            {illustrativeFixturePackages.map((p) => (
              <tr key={p.name}>
                <td>{p.name} (fixture)</td>
                <td>{p.type}</td>
                <td>{p.allowance}</td>
                <td>{p.validity}</td>
                <td>Not set</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p>
          <small>
            Prices will live in the database (packages table) and are read by the server; the
            browser never sends an amount.
          </small>
        </p>
      </div>
    </>
  );
}
