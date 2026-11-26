import type { Metadata, Viewport } from "next";
import "./portal.css";

export const metadata: Metadata = {
  title: "Xcel Tech Wi-Fi: register (local development)",
  description: "Xcel Tech Neighbourhood Internet customer portal. Private local development build, not a public service.",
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

export default function PortalLayout({ children }: { children: React.ReactNode }) {
  return <div className="xt">{children}</div>;
}
