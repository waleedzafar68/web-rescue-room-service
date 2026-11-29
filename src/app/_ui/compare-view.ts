// Folds the comparison stream into one column per entry. POST /api/compare interleaves one
// complete audit stream per entry, each event tagged with its entry id; an event without an entry
// is a refusal for the whole comparison. Pure, so it can be tested without a browser.

import type { CompareStreamEvent, StreamEvent } from "@/lib/contracts";
import { deriveView, type RunView } from "./view";

export interface CompareColumn {
  entry: string; // the entry id the request sent (a ConfigId)
  view: RunView;
  settled: boolean; // finished or stopped: nothing more will arrive for this entry
}

export interface CompareView {
  refusal: Extract<StreamEvent, { type: "error" }> | null; // the whole comparison was refused
  columns: CompareColumn[];
  agreed: Set<string> | null; // finding ids in every entry's NOW; null until every column has settled
}

export function deriveCompare(events: CompareStreamEvent[], entries: string[]): CompareView {
  const byEntry = new Map<string, StreamEvent[]>(entries.map((id) => [id, []]));
  let refusal: CompareView["refusal"] = null;
  for (const e of events) {
    if (e.entry) byEntry.get(e.entry)?.push(e);
    else if (e.type === "error" && e.fatal) refusal = e;
  }
  const columns = entries.map((entry) => {
    const view = deriveView(byEntry.get(entry)!);
    return { entry, view, settled: view.done || !!view.fatal };
  });
  const settled = columns.length > 0 && columns.every((c) => c.settled);
  return { refusal, columns, agreed: settled ? agreedNow(columns.map((c) => c.view)) : null };
}

// Plan items that appear in the NOW band of every entry that produced a plan (at least two).
// shortcut: items match by finding id ("<room>.<slug>", stable per check); two models wording the
// same AI-raised issue with different slugs count as different items. Match on target if that bites.
export function agreedNow(views: RunView[]): Set<string> {
  const plans = views.map((v) => v.plan).filter((p) => p !== null);
  if (plans.length < 2) return new Set();
  const [first, ...rest] = plans;
  return new Set(first.now.map((i) => i.findingId).filter((id) => rest.every((p) => p.now.some((i) => i.findingId === id))));
}
