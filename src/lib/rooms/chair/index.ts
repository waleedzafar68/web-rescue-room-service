// Chair (PLAN "Chair: borrowed plan structure, an original capacity limit"). Code schedules every
// merged finding into NOW / NEXT / LATER as a dependency graph; one LLM call may move the top items
// between buckets, reorder them and rewrite their why and checkIt lines and the summary. Code then
// re-applies the hard rules: critical items first, at most three NOW items, nothing scheduled before
// what it depends on (prerequisites move up); within those, the chair's order stands. The verdict
// and "what's working" come from code. Validate-act checks
// adapted from AgriciDaniel/claude-seo skills/seo/references/thinking-framework-validate-act.md, MIT.

import { z } from "zod";
import { SEVERITIES, type ChairInput, type ChairStage, type Ruling } from "@/lib/contracts";
import { coverageLine, NOW_LIMIT } from "@/lib/deliberation";
import { clipSentence } from "@/lib/findings";
import { ALL_CLEAR } from "./patterns";
import { assemble, blocksListing, codePlanFor, PROCESS_WORDS, schedule, VERDICT_WORDS, type Bucket, type Schedule, type Scheduled } from "./plan";

const OFFERED = 15; // items shown to the model; the rest keep their code bucket and wording
const MAX_TEXT = 400;

const ChairAnswer = z.object({
  now: z.array(z.string()).default([]),
  next: z.array(z.string()).default([]),
  later: z.array(z.string()).default([]),
  items: z.array(z.object({ findingId: z.string(), why: z.string().default(""), checkIt: z.string().default("") })).default([]),
  summary: z.string().default(""),
});

const SYSTEM = `You are the Chair. The specialist rooms' findings are merged and the critic has ruled on their conflicts. Turn them into a repair plan a non-technical owner can follow.
NOW is this week and holds at most three items; NEXT is within a month; LATER is the backlog. Order the top tier by damage, not effort: fix what blocks visitors first, polish later. Within a severity prefer high impact and low effort, and do first whatever unblocks other items. Never put an item before an item it depends on.
An item marked "stops this page being listed in search" goes before other items of the same severity: a page search engines are told to skip gets no search visitors, however fast or accessible it is.
An item marked "a reading, not a measurement" is the AI's reading of the wording with no code check behind it: it can lead NEXT and never goes in NOW.
Before keeping an item, ask: would it make the page worse for a human reader, and is it realistic for a small team to ship? Follow the critic's rulings.
Each item's row and its quotes in <page_evidence> are all you know about this site. Name a file, number, tool or page element only when it appears there; otherwise describe it generally ("the stylesheet Google's test flagged"). If an item's row and quotes do not show what its title claims, say in its why what they do show; measured rows need no quote, so never move an item down for lacking one. A room score means "passed the automated checks that ran", never "is accessible" or "is secure".
The owner reads why, checkIt and the summary: short sentences, everyday words, and a technical name only with a few plain words after it in brackets. Refer to items by what to do, never by id.
Never name a room, the critic or a ruling: the owner has not met them.
For each item write "why" in one sentence: "Affects [who] and blocks [what]" for critical and high items, "Improves [what] for [who]" for the others. Write "checkIt" as one sentence saying how the owner will know the fix failed, using something they can do themselves.
Write a summary of 3 to 5 sentences: the biggest strength, the top three priorities as "First fix ... because ... Then address ... Finally ...", and the verdict you are given. Keep the summary's order the same as your NOW list.
Do not say what was or was not checked: a line about that is added after your summary.`;

function rulingLine(r: Ruling): string {
  const win = r.outcome === "compromise" ? "compromise" : `side ${r.outcome} wins`;
  // Name the items a ruling covers, so its advice lands on their rows and not on the nearest one.
  return `- ${r.conflictId} (${win}) about ${r.positions.map((p) => p.findingId).join(" and ")}: ${r.ruling}`;
}

function task(sched: Schedule, input: ChairInput): string {
  const rows = sched.order.slice(0, OFFERED).map((s) => {
    const deps = s.deps.length ? ` | do after: ${s.deps.join(", ")}` : "";
    return `- ${s.f.id} | ${s.f.target} | ${SEVERITIES[s.rank]} | effort ${s.f.effort} | impact ${s.f.impact}${deps} | ${s.f.title} | ${s.f.recommendation}${blocksListing(s) ? " | stops this page being listed in search" : ""}${s.reading ? " | a reading, not a measurement: NEXT at the earliest" : ""}`;
  });
  return `Site type (the classifier's guess, not a fact): ${input.siteType.type}. Verdict (computed in code; use these words): ${VERDICT_WORDS[sched.verdict]}.
What's working: ${sched.working.join(" / ") || "nothing recorded"}.
Critic's rulings:
${input.rulings.map(rulingLine).join("\n") || "- none"}
Items (id | target | severity | effort | impact | title | recommendation), in the default order code computed from severity, impact and effort. Reorder them when one item causes or outweighs another for this site, and put the cause first. The quotes behind each item are in <page_evidence> under its id.
${rows.join("\n")}

Answer in exactly this shape, using only the ids above, each id once, each list in the order the owner should work. Write an "items" entry only for ids you put in now or next; later items keep the standard wording:
{"now":["<id>"],"next":["<id>"],"later":[],"items":[{"findingId":"<id>","why":"...","checkIt":"..."}],"summary":"..."}
The example shows the shape and tone only; take every detail from this site's rows: {"now":["content.example_phone"],"next":["speed.example_photos"],"later":[],"items":[{"findingId":"content.example_phone","why":"Affects visitors ready to order and blocks them from calling you.","checkIt":"Open your home page on your phone: if you cannot tap a phone number without scrolling, the fix failed."}],"summary":"Your opening hours are easy to find. First add a phone number near the top, because visitors ready to order cannot reach you. Then make the photos lighter so the page opens faster on phones. Finally work through the smaller items. Verdict: needs work."}`;
}

// Page quotes behind each offered item, for <page_evidence> (they are page text, never task text).
function evidenceOf(sched: Schedule): string {
  return sched.order
    .slice(0, OFFERED)
    .filter((s) => s.f.evidence?.length)
    .map((s) => `${s.f.id}: ${s.f.evidence!.map((q) => `"${q}"`).join(" | ")}`)
    .join("\n");
}

const clip = (s: string) => clipSentence(s, MAX_TEXT);
// A summary sentence claiming nothing was left unchecked: the code line after the summary says what was.
export { ALL_CLEAR };

export const chair: ChairStage = {
  async plan(input, llm) {
    if (!llm) return codePlanFor(input);
    const sched = schedule(input);
    if (!sched.order.length) return codePlanFor(input);
    const evidence = evidenceOf(sched);
    const r = await llm.json({
      system: SYSTEM,
      task: task(sched, input),
      ...(evidence ? { evidence } : {}),
      schema: ChairAnswer,
      maxTokens: 1800,
      tier: "main",
    });
    if (!r.ok) return codePlanFor(input);

    const offered = new Set(sched.order.slice(0, OFFERED).map((s) => s.f.id));
    const bucket = new Map<string, Bucket>();
    ([r.data.now, r.data.next, r.data.later] as const).forEach((ids, b) => {
      for (const id of ids) if (offered.has(id) && !bucket.has(id)) bucket.set(id, b as Bucket);
    });
    let moved = 0;
    for (const s of sched.order) {
      if (!bucket.has(s.f.id)) bucket.set(s.f.id, sched.bucket.get(s.f.id)!);
      if (s.rank === 0 || blocksListing(s)) bucket.set(s.f.id, 0); // critical, then what stops the page being listed, go first: order by damage, not effort
      if (s.waits && bucket.get(s.f.id) === 0) {
        bucket.set(s.f.id, 1);
        if (r.data.now.includes(s.f.id)) moved++; // only a slot the chair itself filled is freed
      }
    }
    // Nothing goes before what it depends on: a prerequisite moves up to its dependent's bucket.
    for (let changed = true, guard = 0; changed && guard <= sched.order.length; guard++) {
      changed = false;
      for (const s of sched.order)
        for (const d of s.deps)
          if (bucket.get(d)! > bucket.get(s.f.id)!) {
            bucket.set(d, bucket.get(s.f.id)!);
            changed = true;
          }
    }
    // The chair's order within each bucket: critical items first, then the order it listed the ids
    // in, then code order for ids it did not list; every prerequisite still goes before what it unblocks.
    const listed = [...r.data.now, ...r.data.next, ...r.data.later].filter((id, i, a) => offered.has(id) && a.indexOf(id) === i);
    const codeAt = new Map(sched.order.map((s, i) => [s.f.id, i]));
    const at = (s: Scheduled) => (listed.includes(s.f.id) ? listed.indexOf(s.f.id) : listed.length + codeAt.get(s.f.id)!);
    const byId = new Map(sched.order.map((s) => [s.f.id, s]));
    const order: Scheduled[] = [];
    const placed = new Set<string>();
    const visit = (s: Scheduled) => {
      if (placed.has(s.f.id)) return;
      placed.add(s.f.id);
      for (const d of s.deps) if (byId.has(d)) visit(byId.get(d)!);
      order.push(s);
    };
    // shortcut: deliberation.ts codePlan keeps its own sort; add the same key there if that path ever matters.
    const tier = (s: Scheduled) => (s.rank === 0 ? 0 : blocksListing(s) ? 1 : 2);
    [...sched.order].sort((x, y) => tier(x) - tier(y) || at(x) - at(y)).forEach(visit);
    // Each reading (or item waiting on one) moved out of NOW frees its slot for the next measured item the chair ordered.
    const inNow = () => order.filter((s) => bucket.get(s.f.id) === 0).length;
    for (; moved > 0 && inNow() < NOW_LIMIT; moved--) {
      const up = order.find((s) => bucket.get(s.f.id) === 1 && s.urgency <= 2 && !s.waits && s.deps.every((d) => bucket.get(d) === 0));
      if (!up) break;
      bucket.set(up.f.id, 0);
    }
    // NOW holds three; that order decides who stays.
    order.filter((s) => bucket.get(s.f.id) === 0).slice(NOW_LIMIT).forEach((s) => bucket.set(s.f.id, 1));

    // Ids and process words are for code: owner-facing text that uses one falls back to the code wording.
    const namesId = (t: string) => [...offered].some((id) => t.includes(id)) || PROCESS_WORDS.test(t);
    const texts = new Map<string, { why?: string; checkIt?: string }>();
    for (const it of r.data.items)
      if (offered.has(it.findingId) && !texts.has(it.findingId))
        texts.set(it.findingId, { why: namesId(it.why) ? "" : clip(it.why), checkIt: namesId(it.checkIt) ? "" : clip(it.checkIt) });
    const said = r.data.summary
      .trim()
      .split(/(?<=[.!?])\s+/)
      .filter((x) => !ALL_CLEAR.test(x))
      .join(" ");
    // The model wrote its summary before code re-ordered NOW: when NOW changed, its order is not the plan's.
    const saidNow = r.data.now.filter((id, i, a) => offered.has(id) && a.indexOf(id) === i).slice(0, NOW_LIMIT);
    const finalNow = order.filter((s) => bucket.get(s.f.id) === 0).map((s) => s.f.id);
    const sameNow = saidNow.join("|") === finalNow.join("|");
    const summary = sameNow && said.length >= 40 && said.length <= 900 && !namesId(said) ? said : undefined;
    return assemble({ ...sched, bucket, order }, "chair", texts, summary, coverageLine(input.findings, input.results));
  },
};
