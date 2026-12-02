// The worst case of one deep audit: AI pages times one audit's reservation (runEstimateUsd), plus the
// site-wide chair's call and one retry at its worst case. Pure and client-safe: the deep audit form
// shows it and POST /api/deep reserves it.

import type { DeepEstimate, DeepMode } from "./contracts";
import { estimateByModel, MODELS, runEstimateUsd, worstCallUsd, type ModelId, type ModelProfile } from "@/lib/models";

export const KEY_PAGE_LIMIT = 8;
// The site chair's prompt is capped well under this many UTF-8 bytes (15 rows, one 200-character quote each),
// which is what the run client's spend check counts as tokens.
export const SITE_PLAN_INPUT_TOKENS = 24_000;
export const SITE_PLAN_CALLS = 2; // the call and its one retry

export const aiPages = (mode: DeepMode, maxPages: number): number => (mode === "full" ? maxPages : Math.min(KEY_PAGE_LIMIT, maxPages));

export function sitePlanEstimateUsd(profile: ModelProfile): number {
  const judge = profile.judge;
  return SITE_PLAN_CALLS * worstCallUsd(judge, SITE_PLAN_INPUT_TOKENS, MODELS[judge].roles.judge.maxTokens);
}

export function deepEstimateByModel(profile: ModelProfile, mode: DeepMode, maxPages: number): Partial<Record<ModelId, number>> {
  const n = aiPages(mode, maxPages);
  const out: Partial<Record<ModelId, number>> = {};
  for (const [m, usd] of Object.entries(estimateByModel(profile)) as [ModelId, number][]) out[m] = usd * n;
  out[profile.judge] = (out[profile.judge] ?? 0) + sitePlanEstimateUsd(profile);
  return out;
}

export function deepEstimate(profile: ModelProfile, mode: DeepMode, maxPages: number): DeepEstimate {
  const byModel = deepEstimateByModel(profile, mode, maxPages);
  return {
    byModel,
    totalUsd: Object.values(byModel).reduce((a, b) => a + (b ?? 0), 0),
    aiPages: aiPages(mode, maxPages),
    perPageUsd: runEstimateUsd(profile),
    sitePlanUsd: sitePlanEstimateUsd(profile),
  };
}
