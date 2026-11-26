import type { Metadata, Viewport } from "next";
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
      <body>{children}</body>
    </html>
  );
}
