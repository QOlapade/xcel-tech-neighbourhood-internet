import type { Metadata, Viewport } from "next";
import "./admin.css";

// PRIVATE admin console shell (P2-DEV-07). Never route /admin or /api/admin/* from a guest
// network path (docs/VERIFICATION-P2-DEV-07.md). Brand kit: public/brand/xceltech/ (unchanged).
export const metadata: Metadata = {
  title: { default: "Xcel Tech admin (private, local development)", template: "%s · Xcel Tech admin (private)" },
  description: "Private Xcel Tech operations console. Local development only.",
  robots: { index: false, follow: false, nocache: true },
  icons: { icon: [{ url: "/brand/xceltech/favicon/favicon.ico" }] },
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#1A1210" };

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="xa">
      <div className="xa-privbar" data-testid="admin-private-bar">
        <strong>PRIVATE ADMIN CONSOLE</strong> · LOCAL DEVELOPMENT ONLY · NEVER EXPOSE ON GUEST NETWORK
      </div>
      {children}
      <footer className="xa-foot">
        Xcel Tech, owned and run by Excel Palace Global Concept · Private operations console · Figures are computed from
        recorded database rows only · Live payments closed · No RADIUS / Omada changes are made from this console (P2-DEV-08 not built).
      </footer>
    </div>
  );
}
