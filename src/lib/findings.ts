// Shared helpers for room findings: the card order and clipping model-written text.

import type { Fact, Finding } from "./contracts";
import { ADDRESSES_AGENTS, LINK_LIKE } from "./rooms/relevance/terms";
import { severityRank } from "./score";

const KIND_ORDER: Record<Finding["kind"], number> = { issue: 0, "needs-input": 1, advisory: 2, strength: 3 };

// Issues first, then by severity. A model's ranking (finding ids, best first) orders only findings
// of the same kind and severity, so a low item never shows above a medium one.
export function byKindAndSeverity(order: readonly string[] = []) {
  const at = (id: string) => {
    const i = order.indexOf(id);
    return i < 0 ? order.length : i;
  };
  return (a: Finding, b: Finding) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || severityRank(a.severity) - severityRank(b.severity) || at(a.id) - at(b.id);
}

// At most n characters, cut at the last sentence end in the second half, else at a word with "...".
export function clipSentence(s: string, n: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  if (t.length <= n) return t;
  const head = t.slice(0, n);
  const end = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  if (end >= n / 2) return head.slice(0, end + 1);
  const space = head.lastIndexOf(" ", n - 3);
  return `${head.slice(0, space > 0 ? space : n - 3)}...`;
}

// A model sentence appended to a finding's recommendation: no address, nothing aimed at agents, and
// no number that is not in what the finding rests on (its row, its evidence and its cited facts).
export function sentenceFits(text: string, f: Finding, facts: readonly Fact[]): boolean {
  if (ADDRESSES_AGENTS.test(text) || LINK_LIKE.test(text)) return false;
  const cited = facts.filter((x) => f.factIds.includes(x.id)).map((x) => `${JSON.stringify(x.value)} ${x.label ?? ""} ${x.evidence ?? ""}`);
  const known = [f.title, f.recommendation, ...(f.evidence ?? []), ...cited].join(" ");
  const digits = new Set(known.match(/\d+/g) ?? []);
  return (text.match(/\d+/g) ?? []).every((d) => digits.has(d));
}
