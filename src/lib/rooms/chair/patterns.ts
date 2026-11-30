// Dependency-free so the benchmark script (plain Node, no path aliases) can import them.

/** A summary sentence claiming everything was checked. */
export const ALL_CLEAR = /\b(everything|all (the )?checks?)\b[^.]*\b(checked|tested|ran)\b|\bnothing\b[^.]*\b(unchecked|untested|left out)\b/i;

/** Process wording an owner should never see in a plan row. */
export const PROCESS_WORDS =
  /\b([Tt]he critic|critic ruled|ruled for|conflict\.\d+|side [ab] wins|Raised by|Agreed with|per the agreed plan|fresh audit|Text slop detector|Design slop detector|Benchmark coach|(?:Searchability|Speed|Shield|Access|Relevance|Content|Scout) room)\b/;
