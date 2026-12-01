"use client";
// "Minutes left" tile. While a device is online it counts down every second from the balance the
// server rendered, and refreshes the page every minute so it re-syncs with what Omada reported.
// Offline it simply shows the balance (connected time only runs while a device is online).
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

function clock(total: number): string {
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function MinutesLeft({ seconds, online, label }: { seconds: number | null; online: boolean; label: string }) {
  const router = useRouter();
  const [left, setLeft] = useState(seconds);

  useEffect(() => { setLeft(seconds); }, [seconds]);

  useEffect(() => {
    if (!online || seconds === null) return;
    const tick = setInterval(() => setLeft((v) => (v === null ? v : Math.max(0, v - 1))), 1000);
    const sync = setInterval(() => router.refresh(), 60_000);
    return () => { clearInterval(tick); clearInterval(sync); };
  }, [online, seconds, router]);

  if (left === null) {
    return (
      <>
        <b data-testid="remaining-minutes">—</b>
        <small>{label}</small>
      </>
    );
  }
  return (
    <>
      <b data-testid="remaining-minutes">{Math.floor(left / 60)} min</b>
      <small data-testid="countdown">
        {online ? <>{clock(left)} left · <span className="xt-live">● online, counting down</span></> : <>{label} · paused while offline</>}
      </small>
    </>
  );
}
