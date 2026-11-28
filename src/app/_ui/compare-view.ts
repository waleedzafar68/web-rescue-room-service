// Folds the comparison stream into one column per model. POST /api/compare interleaves one
// complete audit stream per model, each event tagged with its model; an event without a model is
// a refusal for the whole comparison. Pure, so it can be tested without a browser.

import type { CompareStreamEvent, StreamEvent } from "@/lib/contracts";
import type { ModelId } from "@/lib/models";
import { deriveView, type RunView } from "./view";

export interface CompareColumn {
  model: ModelId;
  view: RunView;
  settled: boolean; // finished or stopped: nothing more will arrive for this model
}

export interface CompareView {
  refusal: Extract<StreamEvent, { type: "error" }> | null; // the whole comparison was refused
  columns: CompareColumn[];
  agreed: Set<string> | null; // finding ids in every model's NOW; null until every column has settled
}

export function deriveCompare(events: CompareStreamEvent[], models: ModelId[]): CompareView {
  const byModel = new Map<ModelId, StreamEvent[]>(models.map((m) => [m, []]));
  let refusal: CompareView["refusal"] = null;
  for (const e of events) {
    if (e.model) byModel.get(e.model)?.push(e);
    else if (e.type === "error" && e.fatal) refusal = e;
  }
  const columns = models.map((model) => {
    const view = deriveView(byModel.get(model)!);
    return { model, view, settled: view.done || !!view.fatal };
  });
  const settled = columns.length > 0 && columns.every((c) => c.settled);
  return { refusal, columns, agreed: settled ? agreedNow(columns.map((c) => c.view)) : null };
}

// Plan items that appear in the NOW band of every model that produced a plan (at least two).
// shortcut: items match by finding id ("<room>.<slug>", stable per check); two models wording the
// same AI-raised issue with different slugs count as different items. Match on target if that bites.
export function agreedNow(views: RunView[]): Set<string> {
  const plans = views.map((v) => v.plan).filter((p) => p !== null);
  if (plans.length < 2) return new Set();
  const [first, ...rest] = plans;
  return new Set(first.now.map((i) => i.findingId).filter((id) => rest.every((p) => p.now.some((i) => i.findingId === id))));
}
