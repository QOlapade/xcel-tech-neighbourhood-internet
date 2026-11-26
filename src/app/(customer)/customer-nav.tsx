"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";

const LINKS = [
  { href: "/portal", label: "Account" },
  { href: "/dashboard", label: "Dashboard" },
  { href: "/packages", label: "Packages" },
] as const;

export function CustomerNav() {
  const pathname = usePathname();
  return (
    <nav className="xt-nav" aria-label="Customer">
      <div className="xt-nav-inner">
        {LINKS.map((l) => (
          <Link key={l.href} href={l.href} className="xt-nav-link"
            aria-current={pathname === l.href ? "page" : undefined}>
            {l.label}
          </Link>
        ))}
      </div>
    </nav>
  );
}
