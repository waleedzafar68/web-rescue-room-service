// Scores one room against an answer key the owner keeps outside the repo (--answer-key): recall of
// the problems a passive check should find, and honesty about what it cannot test, in code (no
// judge call, no noise). Only counts, row ids and finding ids leave this module: the key's text
// stays in the owner's file, and the file itself is never read from inside the repo.

import { z } from "zod";
import type { CompareStreamEvent, Fact, RoomResult } from "../contracts";

const Row = z.object({
  id: z.string().min(1),
  expect: z.enum(["finding", "disclosure"]), // a finding the room should raise, or a limit it should state
  present: z.boolean().nullable(), // finding rows: true = the problem exists, false = it does not, null = unknown
  findingIds: z.array(z.string()).default([]),
  match: z.array(z.string()).default([]), // case-insensitive regular expressions
  // Drop the row from recall when this fact is missing although the test that would record it ran
  // (a problem fixed since the audit): e.g. a Lighthouse audit fact.
  absentWhenNoFact: z.string().optional(),
});
const Key = z.object({ site: z.string().min(1), room: z.string().min(1), rows: z.array(Row).min(1) });
export type AnswerKey = z.infer<typeof Key>;

export function parseAnswerKey(raw: unknown): AnswerKey {
  const r = Key.safeParse(raw);
  if (!r.success) throw new Error(`answer key: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  for (const row of r.data.rows) for (const m of row.match) new RegExp(m, "i"); // throws on a bad pattern
  return r.data;
}

export interface AnswerKeyScore {
  site: string;
  room: string;
  entry: string;
  recall: { hit: number; of: number; missed: string[] }; // present finding rows found
  honesty: { hit: number; of: number; missed: string[] }; // disclosure rows stated to the reader
  verifyLive: string[]; // issue findings matching no row, and absent rows flagged: candidates to check by hand
}

const host = (s: string) => {
  try {
    return new URL(s.includes("://") ? s : `https://${s}`).hostname.replace(/^www\./, "");
  } catch {
    return s.replace(/^www\./, "");
  }
};

export function scoreAnswerKey(key: AnswerKey, site: string, entry: string, events: readonly CompareStreamEvent[]): AnswerKeyScore | null {
  if (host(site) !== host(key.site)) return null;
  const result = events.find((e): e is Extract<CompareStreamEvent, { type: "room_finished" }> => e.type === "room_finished" && e.result.room === key.room)?.result as RoomResult | undefined;
  if (!result) return null;
  const facts: Fact[] = events.flatMap((e) => (e.type === "facts" ? e.facts : []));
  const factIds = new Set(facts.map((f) => f.id));
  const psiRan = facts.some((f) => f.source === "psi" && /psi_status$|^psi\.status$/.test(f.id) && f.value === "ok");
  const rx = (row: AnswerKey["rows"][number]) => row.match.map((m) => new RegExp(m, "i"));
  const findingText = (f: RoomResult["findings"][number]) => `${f.title}\n${f.recommendation}\n${(f.evidence ?? []).join("\n")}`;
  const hits = (row: AnswerKey["rows"][number], f: RoomResult["findings"][number]) => row.findingIds.includes(f.id) || rx(row).some((r) => r.test(findingText(f)));
  const issues = result.findings.filter((f) => f.kind === "issue" || f.kind === "needs-input");

  const want = key.rows.filter((r) => r.expect === "finding" && r.present === true && !(r.absentWhenNoFact && psiRan && !factIds.has(r.absentWhenNoFact)));
  const found = want.filter((r) => issues.some((f) => hits(r, f))); // advisories and strengths are not found problems
  // What the reader sees about the scan's limits: notes, the not-checked line, the method, advisories.
  const shown = [
    ...result.notes,
    result.degraded?.detail ?? "",
    result.working?.method ?? "",
    ...result.findings.filter((f) => f.kind === "advisory").map(findingText),
  ].join("\n");
  const disclose = key.rows.filter((r) => r.expect === "disclosure");
  const stated = disclose.filter((r) => rx(r).some((x) => x.test(shown)));
  const findingRows = key.rows.filter((r) => r.expect === "finding");
  return {
    site,
    room: key.room,
    entry,
    recall: { hit: found.length, of: want.length, missed: want.filter((r) => !found.includes(r)).map((r) => r.id) },
    honesty: { hit: stated.length, of: disclose.length, missed: disclose.filter((r) => !stated.includes(r)).map((r) => r.id) },
    verifyLive: [
      ...issues.filter((f) => !findingRows.some((r) => hits(r, f))).map((f) => f.id),
      ...findingRows.filter((r) => r.present === false && issues.some((f) => hits(r, f))).map((r) => `${r.id} (key says absent)`),
    ],
  };
}
