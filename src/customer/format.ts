// Display formatting shared by the dashboard and package catalogue read models (P2-DEV-04).
// Data sizes are DECIMAL (1 MB = 1,000,000 bytes, 1 GB = 1,000 MB), matching the seed notes.
// Times are shown in Africa/Lagos (WAT, UTC+1), the service's only time zone.

export const SERVICE_TIME_ZONE = "Africa/Lagos";
export const BYTES_PER_MB = 1_000_000;

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;

/** 3600 -> "1 hour", 13500 -> "3 hours 45 min", 600 -> "10 min". */
export function formatDuration(seconds: number): string {
  const totalMinutes = Math.floor(Math.max(seconds, 0) / 60);
  const days = Math.floor(totalMinutes / 1440);
  if (days > 1 && totalMinutes % 1440 === 0) return plural(days, "day");
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes} min`;
  return minutes === 0 ? plural(hours, "hour") : `${plural(hours, "hour")} ${minutes} min`;
}

/** Whole minutes, never negative. */
export const toMinutes = (seconds: number) => Math.floor(Math.max(seconds, 0) / 60);

/** Whole decimal megabytes, never negative. */
export const toMb = (bytes: number) => Math.floor(Math.max(bytes, 0) / BYTES_PER_MB);

/** 0 -> "0 MB", 500_000_000 -> "500 MB", 1_250_000_000 -> "1.25 GB", 2e9 -> "2 GB". */
export function formatData(bytes: number): string {
  const mb = Math.max(bytes, 0) / BYTES_PER_MB;
  if (mb < 1000) return `${Math.floor(mb)} MB`;
  const gb = Math.floor((mb / 1000) * 100) / 100;
  return `${gb.toLocaleString("en-NG", { maximumFractionDigits: 2 })} GB`;
}

const watFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: SERVICE_TIME_ZONE, day: "numeric", month: "short", year: "numeric",
  hour: "2-digit", minute: "2-digit", hour12: false,
});

/** "4 Dec 2026, 21:15 WAT". */
export function formatWat(date: Date | string): string {
  return `${watFormatter.format(new Date(date))} WAT`;
}

/** Minor units (kobo) -> "₦1,234.50". Callers decide whether a price may be shown at all. */
export function formatNaira(minor: number, currency = "NGN"): string {
  const major = minor / 100;
  const text = major.toLocaleString("en-NG", { minimumFractionDigits: Number.isInteger(major) ? 0 : 2, maximumFractionDigits: 2 });
  return currency === "NGN" ? `₦${text}` : `${currency} ${text}`;
}
