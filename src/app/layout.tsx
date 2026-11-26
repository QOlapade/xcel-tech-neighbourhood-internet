import type { Metadata, Viewport } from "next";
import Link from "next/link";
import "./globals.css";
import { project } from "@/lib/project";

export const metadata: Metadata = {
  title: `${project.product} (placeholder)`,
  description: "Private local development placeholder. Not a public service.",
  robots: { index: false, follow: false },
};

export const viewport: Viewport = { width: "device-width", initialScale: 1 };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="header">
          <strong>[Placeholder header] {project.product}</strong>
          <small>{project.brand} service, operated by {project.operator}</small>
          <div className="placeholder-tag">
            PLACEHOLDER — no logo or brand kit applied. Private local build only.
          </div>
        </header>
        <nav>
          <Link href="/">Welcome</Link>
          <Link href="/portal">Captive portal</Link>
          <Link href="/dashboard">Dashboard</Link>
          <Link href="/packages">Fixture packages</Link>
          <Link href="/admin">Admin</Link>
          <a href="/api/health">/api/health</a>
        </nav>
        <main>{children}</main>
        <footer>
          {project.job}: {project.stage}. Data model Version {project.dataModelVersion}.
        </footer>
      </body>
    </html>
  );
}
