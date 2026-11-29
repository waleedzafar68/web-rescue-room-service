// USD amounts as integer micro-dollars (millionths), so sums and cap checks never drift. Postgres
// keeps them as numeric(14,6); queries read them as text (`col::text`) and write them as text.
// The library API shows amounts as decimal strings with six places ("1.624000").

export type Micros = number; // an integer
export type UsdString = string; // "1.624000"

const MICROS = 1_000_000;
const USD = /^(-?)(\d{1,8})(?:\.(\d{1,6}))?$/;

export function isUsd(s: string): boolean {
  return USD.test(s.trim());
}

// "1.5" or "1.500000" (a numeric read as text) to micro-dollars.
export function parseUsd(s: string): Micros {
  const m = USD.exec(s.trim());
  if (!m) throw new Error("not a USD amount");
  const n = Number(m[2]) * MICROS + Number((m[3] ?? "").padEnd(6, "0"));
  return m[1] ? -n : n;
}

export function formatUsd(micros: Micros): UsdString {
  const a = Math.abs(micros);
  return `${micros < 0 ? "-" : ""}${Math.floor(a / MICROS)}.${String(a % MICROS).padStart(6, "0")}`;
}

// A float USD amount from the run client or the price table, rounded up to the micro-dollar so the
// ledger never under-counts (toFixed first, so 0.1 does not become 100,001).
export function microsUp(usd: number): Micros {
  return Math.ceil(Number((Math.max(0, usd) * MICROS).toFixed(3)));
}
