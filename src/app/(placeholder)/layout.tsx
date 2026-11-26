import Link from "next/link";
import { project } from "@/lib/project";

// Neutral developer chrome for the remaining placeholder screens (/, /admin). The customer
// screens (/portal, /dashboard, /packages) use the Xcel Tech branded (customer) layout.
export default function PlaceholderLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <header className="header">
        <strong>[Placeholder header] {project.product}</strong>
        <small>{project.brand} service, operated by {project.operator}</small>
        <div className="placeholder-tag">
          PLACEHOLDER: developer screens. The branded customer screens are /portal, /dashboard and /packages.
        </div>
      </header>
      <nav>
        <Link href="/">Welcome</Link>
        <Link href="/portal">Customer portal</Link>
        <Link href="/dashboard">Dashboard</Link>
        <Link href="/packages">Packages (illustrative)</Link>
        <Link href="/admin">Admin</Link>
        <a href="/api/health">/api/health</a>
      </nav>
      <main>{children}</main>
      <footer>
        {project.job}: {project.stage}. Data model Version {project.dataModelVersion}.
      </footer>
    </>
  );
}
