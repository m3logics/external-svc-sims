// All timestamps in the simulator are epoch milliseconds, rendered as UTC.

const pad = (n: number) => String(n).padStart(2, "0");

/** "YYYY-MM-DD HH:MM:SS" (UTC) — matches PayStation's order_date_time format. */
export function fmtDateTime(ms: number): string {
  const d = new Date(ms);
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
  );
}

/** "YYYY-MM-DD" (UTC) */
export function fmtDate(ms: number): string {
  return fmtDateTime(ms).slice(0, 10);
}

/** ISO 8601 string or null. */
export function iso(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}

/** Parses "YYYY-MM-DD" as UTC midnight; returns null on invalid input. */
export function parseYmdStartMs(ymd: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (!Number.isFinite(ms)) return null;
  if (fmtDate(ms) !== ymd) return null;
  return ms;
}

/** Parses an ISO instant; returns null on invalid input. */
export function parseIsoMs(value: string): number | null {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export const DAY_MS = 86_400_000;
export const MINUTE_MS = 60_000;
