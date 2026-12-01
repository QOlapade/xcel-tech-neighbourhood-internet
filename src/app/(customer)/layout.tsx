import type { Metadata, Viewport } from "next";
import { devFixturesEnabled } from "@/customer/dev-fixtures.ts";
import { CustomerNav } from "./customer-nav";
import "./portal.css";

// Shared Xcel Tech customer shell for /portal, /dashboard and /packages: the Signet brand
// header, fonts and palette from Tola's kit (public/brand/xceltech/, unchanged), the
// local-development banner and the customer navigation. /, /admin keep the neutral
// placeholder chrome in src/app/(placeholder)/.
export const metadata: Metadata = {
  title: { default: "Xcel Tech Wi-Fi", template: "%s · Xcel Tech Wi-Fi" },
  description: "Xcel Tech Neighbourhood Internet — sign in, buy a package and get online.",
  robots: { index: false, follow: false },
  icons: {
    icon: [
      { url: "/brand/xceltech/favicon/favicon.ico" },
      { url: "/brand/xceltech/favicon/favicon-32.png", sizes: "32x32", type: "image/png" },
    ],
    apple: "/brand/xceltech/favicon/favicon-180.png",
  },
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#6E1A28" };

export default function CustomerLayout({ children }: { children: React.ReactNode }) {
  // The development banner only shows in local development / fixture builds (DEV_FIXTURE_VIEWER).
  const dev = devFixturesEnabled();
  return (
    <div className="xt">
      {dev && (
        <div className="xt-devbar">
          <strong>LOCAL DEVELOPMENT BUILD</strong> · No SMS is sent · Test data shown
        </div>
      )}
      <header className="xt-header">
        <div className="xt-header-inner">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img className="xt-logo" src="/brand/xceltech/logo/lockup-horizontal-full-colour.svg"
            alt="Xcel Tech" width={168} height={47} />
          <span className="xt-pill">Wi-Fi</span>
        </div>
      </header>
      <CustomerNav />
      <main className="xt-main">{children}</main>
      <footer className="xt-footer">
        <p>Xcel Tech, owned and run by Excel Palace Global Concept.</p>
        {dev && <p>Local development build</p>}
      </footer>
    </div>
  );
}
