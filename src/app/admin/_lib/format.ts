// Display helpers for the admin pages (no server or client dependencies).

import type { LimitSource } from "@/lib/limits";

// "$1.62"; amounts under a cent keep four places so a $0.0031 call does not read as free.
export function usdText(s: string | null | undefined): string {
  if (s === null || s === undefined) return "—";
  const n = Number(s);
  return `$${n !== 0 && Math.abs(n) < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;
}

// "2026-11-29 14:03 UTC": the ledger's days and months are UTC too.
export function timeText(iso: string | null | undefined): string {
  return iso ? `${iso.slice(0, 16).replace("T", " ")} UTC` : "—";
}

export function durationText(startIso: string, endIso: string | null): string {
  if (!endIso) return "still running";
  const s = Math.max(0, Math.round((Date.parse(endIso) - Date.parse(startIso)) / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

export const SOURCE_TEXT: Record<LimitSource, string> = {
  "group+model": "this group, this model",
  group: "this group, all models",
  "global+model": "global, this model",
  global: "global, all models",
  default: "built-in default",
};

// Spend against a cap, with a word as well as a colour: under 75% fine, under 100% near, else at.
export function capLevel(usd: string, cap: string | null): { pct: number | null; word: string; tone: "low" | "medium" | "critical" | "info" } {
  if (cap === null) return { pct: null, word: "No cap", tone: "info" };
  const c = Number(cap);
  const pct = c > 0 ? Math.round((Number(usd) / c) * 100) : Number(usd) > 0 ? 100 : 0;
  if (c === 0) return { pct, word: "Cap is zero", tone: "critical" };
  if (pct >= 100) return { pct, word: "At cap", tone: "critical" };
  if (pct >= 75) return { pct, word: "Near cap", tone: "medium" };
  return { pct, word: "Within cap", tone: "low" };
}

function valueText(v: unknown): string {
  if (v === undefined) return "—";
  if (v === null) return "none";
  if (typeof v === "string") return v;
  return JSON.stringify(v);
}

// An audit row's before and after as readable lines: one per key of either object, marked changed
// or not. Non-object values are one "value" line.
export function diffLines(before: unknown, after: unknown): { key: string; before: string; after: string; changed: boolean }[] {
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObj(before) && !isObj(after)) {
    if (before === null && after === null) return [];
    return [{ key: "value", before: valueText(before ?? undefined), after: valueText(after ?? undefined), changed: JSON.stringify(before) !== JSON.stringify(after) }];
  }
  const b = isObj(before) ? before : {};
  const a = isObj(after) ? after : {};
  const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])];
  return keys.map((key) => ({
    key,
    before: isObj(before) ? valueText(b[key]) : "—",
    after: isObj(after) ? valueText(a[key]) : "—",
    changed: JSON.stringify(b[key]) !== JSON.stringify(a[key]),
  }));
}

// A YYYY-MM-DD date input as the start of that UTC day; `end` gives the start of the next day, so
// an "until" date includes the whole day. null for an empty or malformed value.
export function dayBound(v: string | undefined, end = false): string | null {
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const t = Date.parse(`${v}T00:00:00.000Z`);
  if (Number.isNaN(t)) return null;
  return new Date(t + (end ? 86_400_000 : 0)).toISOString();
}

export const auditsText = (n: number) => `${n} ${n === 1 ? "audit" : "audits"}`;
