// Design slop detector, interpret step (PLAN step 9). Score in code from three things only:
// builder defaults left visible (V2), placeholder or broken images (V15) and the default-kit
// cluster (V14). Every other style tell is advisory and counts only toward V14. Wording says
// "looks like a default", never who or what made the site.

import { z } from "zod";
import type { Fact, FactValue, Finding, LlmClient, RoomResult, ScoreLine } from "@/lib/contracts";
import { clipSentence } from "@/lib/findings";
import { zFactIds } from "@/lib/llm";
import { finalScore } from "@/lib/score";
import { KIT_THRESHOLD } from "./tables";

const ROOM = "design-slop" as const;
const P = { defaults: 30, placeholders: 30, generic: 5, kit: 20 };

type Draft = Omit<Finding, "id" | "room" | "status" | "effort" | "impact"> & Partial<Pick<Finding, "status" | "effort" | "impact">> & { slug: string };

function make(d: Draft): Finding {
  const { slug, ...rest } = d;
  return { id: `${ROOM}.${slug}`, room: ROOM, status: "measured", effort: "hours", impact: "low", ...rest, title: rest.title.slice(0, 90) };
}

const list = (v: FactValue | undefined): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const num = (v: FactValue | undefined): number => (typeof v === "number" ? v : 0);
const str = (v: FactValue | undefined): string | null => (typeof v === "string" && v ? v : null);
const joinAnd = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

const LlmAnswer = (facts: Fact[]) =>
  z.object({
    summary: z.string(), // model strings are clipped in code, so a long answer is not thrown away
    summary_fact_ids: z.array(z.string()).default([]),
    screenshot_tells: z
      .array(
        z.object({
          tell: z.enum(["bento_grid", "3d_blob", "generic_illustration", "any_product_hero"]),
          region: z.string().min(3),
          note: z.string(),
          factIds: zFactIds(facts),
        }),
      ),
  });

const TELL_TEXT: Record<string, { title: string; target: Finding["target"] }> = {
  bento_grid: { title: "The first screen uses a bento grid, a common template layout", target: "page_layout" },
  "3d_blob": { title: "A stock 3D shape decorates the first screen", target: "decoration" },
  generic_illustration: { title: "The first-screen illustration looks generic", target: "decoration" },
  any_product_hero: { title: "The first screen could belong to almost any product", target: "page_layout" },
};

export async function interpretDesign(facts: Fact[], llm?: LlmClient): Promise<RoomResult> {
  const byId = new Map(facts.map((f) => [f.id, f]));
  const v = (id: string) => byId.get(`dslop.${id}`)?.value;
  const has = (id: string) => byId.has(`dslop.${id}`);
  const ev = (id: string) => byId.get(`dslop.${id}`)?.evidence;
  const F = (id: string) => `dslop.${id}`;
  const findings: Finding[] = [];
  const lines: ScoreLine[] = [];
  const notes: string[] = [
    "A template or builder is not a defect: a site loses nothing for being built on one.",
    "Absence proves nothing: owners can remove builder markers, and code exported from a builder carries none.",
  ];
  const lowCoverage = v("coverage") === "low";

  // V20 coverage first.
  if (lowCoverage)
    findings.push(
      make({
        slug: "coverage",
        kind: "advisory",
        title: "We could not inspect this site's design",
        severity: "info",
        status: "not-measured",
        confidence: "confirmed",
        factIds: [F("coverage")],
        target: "audit_coverage",
        action: "change",
        recommendation: `${ev("coverage") ?? "The design could not be read."} The design checks did not run; this is a limit of the audit, not a fault of the site.`,
      }),
    );

  // V1 and V3: builder identity, stated as a fact.
  const aiBuilder = str(v("ai_builder"));
  if (aiBuilder) {
    const possible = v("ai_builder_confidence") === "possible";
    findings.push(
      make({
        slug: "ai_builder",
        kind: "advisory",
        title: possible ? `This site may have been built with ${aiBuilder}` : `This site was built with ${aiBuilder}`,
        severity: "info",
        confidence: possible ? "hypothesis" : "confirmed",
        factIds: [F("ai_builder"), F("ai_builder_markers")],
        target: "builder_defaults",
        action: "keep",
        recommendation: "Nothing to change: a builder is a fine choice. The checks below show which of its defaults are still visible.",
        evidence: ev("ai_builder") ? [String(ev("ai_builder")).slice(0, 200)] : undefined,
      }),
    );
  }
  const siteBuilder = str(v("site_builder"));
  if (siteBuilder)
    findings.push(
      make({
        slug: "site_builder",
        kind: "advisory",
        title: `Built on ${siteBuilder}`,
        severity: "info",
        confidence: "confirmed",
        factIds: [F("site_builder"), F("site_builder_markers")],
        target: "builder_defaults",
        action: "keep",
        recommendation: `${siteBuilder} is a fine choice. The checks below show which of its defaults are still visible.`,
        evidence: ev("site_builder") ? [String(ev("site_builder")).slice(0, 200)] : undefined,
      }),
    );

  // V2: builder defaults left in production (scored).
  const defaults = list(v("builder_defaults"));
  if (has("builder_defaults")) {
    lines.push({ check: "Builder defaults left visible (V2)", result: defaults.length ? "fail" : "pass", points: defaults.length ? -P.defaults : 0, outOf: P.defaults, factIds: [F("builder_defaults")] });
    if (defaults.length)
      findings.push(
        make({
          slug: "builder_defaults",
          kind: "issue",
          title: `Visitors may see the builder, not your brand: ${joinAnd(defaults)}`,
          severity: "high",
          confidence: "confirmed",
          factIds: [F("builder_defaults"), ...(aiBuilder ? [F("ai_builder")] : [])],
          target: "builder_defaults",
          action: "remove",
          impact: "medium",
          recommendation:
            "Remove the builder badge, give the page your own title and description, and replace the default share image and site icon with your own logo and a photo of your business.",
          evidence: list(v("builder_defaults_evidence")).slice(0, 3),
        }),
      );
  }

  if (!lowCoverage) {
    // V15: placeholder or broken images (scored).
    const placeholders = list(v("placeholder_images"));
    const broken = num(v("broken_images"));
    const generic = list(v("generic_image_names"));
    const generator = list(v("generator_image_names"));
    const checked = num(v("images_checked"));
    if (!checked && v("client_shell") === true) {
      lines.push({ check: "Placeholder or broken images (V15)", result: "not-measured", points: 0, outOf: P.placeholders, factIds: [F("images_checked")] });
      notes.push("The page draws its images with JavaScript, so the image check did not run.");
    } else if (placeholders.length || broken) {
      lines.push({ check: "Placeholder or broken images (V15)", result: "fail", points: -P.placeholders, outOf: P.placeholders, factIds: [F("placeholder_images"), F("broken_images")] });
      const hero = v("hero_placeholder") === true;
      const parts = [placeholders.length ? `${placeholders.length} placeholder image${placeholders.length > 1 ? "s" : ""}` : "", broken ? `${broken} image${broken > 1 ? "s" : ""} with no picture` : ""].filter(Boolean);
      findings.push(
        make({
          slug: hero ? "hero_placeholder" : "placeholder_images",
          kind: "issue",
          title: hero ? "The main image at the top is a placeholder" : `The page shows ${joinAnd(parts)}`,
          severity: "high",
          confidence: "confirmed",
          factIds: [F("placeholder_images"), F("broken_images"), ...(hero ? [F("hero_placeholder")] : [])],
          target: hero ? "hero_image" : "placeholder_images",
          action: "change",
          impact: "medium",
          effort: "half-day",
          recommendation: "Replace the placeholder images with real photos of your product, team or customers, and remove image tags that show no picture.",
          evidence: placeholders.slice(0, 3).map((u) => u.slice(0, 200)),
        }),
      );
    } else if (generic.length || generator.length) {
      lines.push({ check: "Placeholder or broken images (V15)", result: "partial", points: -P.generic, outOf: P.placeholders, factIds: [F("generic_image_names"), F("generator_image_names")] });
      findings.push(
        make({
          slug: "generic_images",
          kind: "issue",
          title: generator.length
            ? "Some image file names come straight from an image generator"
            : "Some images still have template file names",
          severity: "low",
          confidence: "likely",
          factIds: [F("generic_image_names"), F("generator_image_names")],
          target: "placeholder_images",
          action: "change",
          recommendation: "Check these images are your own; if so, rename them to describe what they show, which also helps search engines.",
          evidence: [...generator, ...generic].slice(0, 3).map((u) => u.slice(0, 200)),
        }),
      );
    } else
      lines.push({ check: "Placeholder or broken images (V15)", result: "pass", points: 0, outOf: P.placeholders, factIds: [F("placeholder_images"), F("broken_images")] });

    // V14: the default-kit cluster (scored), offset by V5 brand signals.
    const core = list(v("kit_core_signals"));
    const supporting = list(v("kit_supporting_signals"));
    const brand = list(v("brand_signals"));
    const cssRead = num(v("css_bytes")) > 0;
    const kitFires = cssRead && brand.length === 0 && core.length >= KIT_THRESHOLD.core && core.length + supporting.length >= KIT_THRESHOLD.total;
    const kitFacts = [F("kit_core_signals"), F("kit_supporting_signals"), F("brand_signals")];
    if (!cssRead) lines.push({ check: "Default-kit cluster (V14)", result: "not-measured", points: 0, outOf: P.kit, factIds: [F("css_bytes")] });
    else
      lines.push({
        check: `Default-kit cluster (V14): ${core.length + supporting.length} signs, ${brand.length} brand signals`,
        result: kitFires ? "fail" : "pass",
        points: kitFires ? -P.kit : 0,
        outOf: P.kit,
        factIds: kitFacts,
      });
    if (kitFires)
      findings.push(
        make({
          slug: "default_kit",
          kind: "issue",
          title: "Looks like many sites built on the same kit, with nothing of its own",
          severity: "medium",
          confidence: "likely",
          factIds: kitFacts,
          target: "component_kit",
          action: "change",
          impact: "medium",
          effort: "multi-day",
          recommendation: `Your site uses ${joinAnd([...core, ...supporting].slice(0, 5))}, with no typeface or colour of its own. Keep the kit but make it yours: one brand typeface for headings, an accent taken from your logo, and one proof element specific to your business in place of a row of identical cards. Visitors may notice the sameness.`,
        }),
      );
    if (brand.length)
      findings.push(
        make({
          slug: "brand_identity",
          kind: "strength",
          title: "Your own typeface or colour tokens are in place",
          severity: "info",
          confidence: "confirmed",
          factIds: [F("brand_signals"), F("brand_fonts"), F("brand_token_prefixes")].filter((id) => byId.has(id)),
          // Not "typeface": a strength there would merge with Coach's typeface advice and pair with Speed.
          target: "component_kit",
          action: "keep",
          recommendation: `Keep them: ${joinAnd(brand.slice(0, 3))}.`,
        }),
      );

    // Style tells: advisory, except the two that join the cluster as issues so the critic can weigh
    // a brand typeface against Speed and a brand accent against Access.
    const defaultFont = str(v("default_only_font"));
    if (defaultFont)
      findings.push(
        make({
          slug: "brand_typeface",
          kind: kitFires ? "issue" : "advisory",
          title: `${defaultFont.replace(/\b\w/g, (c) => c.toUpperCase())} is your only typeface, also the default on many sites`,
          severity: "low",
          confidence: "confirmed",
          factIds: [F("default_only_font"), F("font_families")],
          target: "typeface",
          action: "add",
          impact: "medium",
          effort: "half-day",
          recommendation: "Pick one brand typeface for headings and keep the current one for body text.",
        }),
      );
    const accent = str(v("default_accent"));
    if (accent)
      findings.push(
        make({
          slug: "default_accent",
          kind: kitFires ? "issue" : "advisory",
          title: "Your accent colour is Tailwind's unchanged default purple-blue",
          severity: "low",
          confidence: "confirmed",
          factIds: [F("default_accent")],
          target: "accent_colour",
          action: "change",
          impact: "medium",
          recommendation: `${accent}. Replace it with a colour taken from your logo, not by renaming the default to "primary".`,
          evidence: ev("default_accent") ? [String(ev("default_accent")).slice(0, 200)] : undefined,
        }),
      );

    const advisory = (slug: string, factId: string, title: string, target: Finding["target"], recommendation: string, confidence: Finding["confidence"] = "likely") =>
      findings.push(make({ slug, kind: "advisory", title, severity: "low", confidence, factIds: [F(factId)], target, action: "change", recommendation }));
    const unused = list(v("shadcn_unused_families"));
    if (num(v("shadcn_default_tokens")) >= 4 || unused.length)
      advisory(
        "shadcn_defaults",
        num(v("shadcn_default_tokens")) >= 4 ? "shadcn_default_tokens" : "shadcn_unused_families",
        unused.length ? `Your stylesheet carries the kit's ${joinAnd(unused)} colours, but the page has neither` : "Your component colours are shadcn/ui's defaults, unchanged",
        "component_kit",
        "Set the kit's colour tokens from your own palette and delete the token families the site does not use.",
        "confirmed",
      );
    if ((num(v("purple_gradients")) > 0 && v("brand_purple_token") !== true) || num(v("gradient_text")) > 0)
      advisory("purple_gradient", num(v("gradient_text")) > 0 ? "gradient_text" : "purple_gradients", "Purple-to-blue gradients or gradient text, a default look on many template sites", "decoration", "Use your brand colours for gradients, or a solid colour for headline text.");
    if (num(v("glow_decoration")) >= 2) advisory("glow", "glow_decoration", "Coloured glows, halos or grid lines decorate the page", "decoration", "Keep at most one glow, on the element you most want noticed.");
    const layout = list(v("layout_pattern"));
    if (layout.length) advisory("layout_skeleton", "layout_pattern", `Your page may follow the common template order: ${joinAnd(layout)}`, "page_layout", "Break the row of identical cards with one proof element specific to your business: a customer quote, a number or a real photo.", "hypothesis");
    const eyebrow = str(v("hero_eyebrow"));
    if (eyebrow) advisory("hero_eyebrow", "hero_eyebrow", `A small '${eyebrow.slice(0, 30)}' ${v("hero_eyebrow_form") === "pill" ? "pill" : "label"} sits above your headline`, "headline", "Keep it only if it says something a visitor needs; otherwise let the headline stand alone.", "hypothesis");
    const cards = list(v("card_style_tells"));
    if (cards.length) advisory("card_style", "card_style_tells", `Card styling defaults: ${joinAnd(cards)}`, "decoration", "Vary the cards, or drop the borders and let the content carry them.");
    if (num(v("emoji_icons")) >= 3) advisory("emoji_icons", "emoji_icons", "Emoji are used as menu or feature icons", "icons", "Replace the emoji with icons or photos that match your brand.", "confirmed");
    if (num(v("sparkle_icons")) > 0) advisory("sparkle_icons", "sparkle_icons", "Sparkle icons appear on the page, a common stock 'AI' symbol", "icons", "Use an icon that shows what the feature does.", "confirmed");
    if (str(v("icon_library")) && !kitFires) advisory("icon_library", "icon_library", `The page uses the stock ${str(v("icon_library"))} icon set`, "icons", "A stock icon set is fine; consider one custom icon or illustration for your key feature.", "confirmed");
    if (num(v("shape_svg_primitives")) > 0) advisory("shape_illustration", "shape_svg_primitives", `The hero drawing is about ${num(v("shape_svg_primitives"))} basic shapes, not an illustration of your product`, "decoration", "Show the real product, a customer or your team instead of an abstract drawing.");
    const motion = list(v("motion_tells"));
    if (motion.length) advisory("motion", "motion_tells", `Default motion: ${joinAnd(motion)}`, "motion", "Keep motion for one moment that matters, and let it stop.");
    const uniform = list(v("uniformity"));
    if (uniform.length) advisory("uniformity", "uniformity", "The same corner radius, shadow or spacing is used everywhere", "decoration", `Found ${joinAnd(uniform)}. Give the main call to action and one key section their own shape or weight.`);
    const chrome = list(v("template_chrome"));
    if (chrome.length) advisory("template_chrome", "template_chrome", `Template chrome now common on generated sites: ${joinAnd(chrome)}`, "page_layout", "Keep one of these touches at most, where it serves the content.");
  }

  // V17: palette look from the screenshot (advisory, any coverage).
  const look = str(v("screenshot_look"));
  if (look && look !== "purple-dominant accent")
    findings.push(
      make({
        slug: "palette_look",
        kind: "advisory",
        title: `Your first screen is a ${look}, a look common on generated sites`,
        severity: "low",
        confidence: "likely",
        factIds: [F("screenshot_look"), F("screenshot_palette")],
        target: "accent_colour",
        action: "change",
        recommendation: "If this is your brand, keep it; if not, take the background and accent from your logo.",
      }),
    );
  const linked = num(v("stylesheets_linked"));
  if (!lowCoverage && linked > num(v("stylesheets_read"))) notes.push(`Read ${num(v("stylesheets_read"))} of the ${linked} stylesheets the page links; tells in the others were not checked.`);
  if (v("screenshot_status") !== "ok") notes.push("Google's screenshot was not available, so the palette and screenshot checks did not run.");
  else if (v("screenshot_source") === "final_may_show_loading")
    notes.push("Google's full-page capture could not be used, so the colours come from its first-screen screenshot, which may show a loading screen instead of the page.");

  // One LLM call: explain the code facts, and judge the screenshot when the model can see it.
  let usedLlm = false;
  let sawShot = false; // the model that answered was actually sent the screenshot
  let llmDetail: string | null = llm ? null : "No AI explanation; every score and finding here comes from code.";
  const shot = str(v("screenshot"));
  if (llm && !lowCoverage) {
    const promptFacts = facts.filter((f) => f.id !== F("screenshot"));
    const r = await llm.json({
      system:
        "You are the Design slop detector. Explain, for a non-technical owner, what the code-found design facts mean together: whether the site looks like an unedited template or kit default, and what to customise first. Say 'looks like a default' or 'looks like many sites on the same kit' only when the kit facts list a default value (dslop.kit_core_signals is not empty). Never say or suggest who or what made the site. Style tells are weak alone; only the cluster matters. If an image of the first screen is attached, list at most three of these tells you can actually see, naming the visible region: bento_grid, 3d_blob, generic_illustration, any_product_hero. If no image is attached, or none of them is visible, return an empty list.",
      task: 'Answer with {"summary":"<= 3 plain sentences: what the facts mean together, then the first thing to customise, named from the facts","summary_fact_ids":["<ids of the facts the summary rests on>"],"screenshot_tells":[{"tell":"bento_grid|3d_blob|generic_illustration|any_product_hero","region":"where on the screen","note":"one plain sentence","factIds":["dslop.screenshot_status"]}]}. The example shows the shape and tone only; take every detail from these facts. Example: {"summary":"The site keeps its builder\'s default share image and kit colours, so it looks like many others. Start with the share image and an accent from the logo.","summary_fact_ids":["dslop.example_share_image"],"screenshot_tells":[]}',
      facts: promptFacts,
      schema: LlmAnswer(promptFacts),
      maxTokens: 600,
      ...(shot ? { image: shot } : {}),
    });
    if (r.ok) {
      usedLlm = true;
      // The model may explain, never score or name an author; a summary that does either is dropped.
      const summary = clipSentence(r.data.summary, 500);
      const cites = [...new Set(r.data.summary_fact_ids.filter((id) => promptFacts.some((f) => f.id === id)))];
      // "Same kit" or "a default" needs a default value in the kit facts.
      const kitClaim = !list(v("kit_core_signals")).length && /same kit|one kit|kit default|looks like (a|an)( \w+)? (default|template)/i.test(summary);
      if (summary && !kitClaim && !/\b(score[sd]?|grade[sd]?|\d+\s*(\/|out of)\s*100)\b|\b(made|built|generated|written|created) (by|with|using) (an? )?(AI|LLM|ChatGPT|language model)\b|\bAI[- ](made|built|generated|written)\b/i.test(summary)) {
        // As an advisory finding the reader and the chair see it; it is never scored and
        // never in a conflict. Without a fact to cite it stays a note.
        if (cites.length)
          findings.push(
            make({
              slug: "overall",
              kind: "advisory",
              title: "What the design checks add up to, and what to customise first",
              severity: "info",
              confidence: "likely",
              factIds: cites,
              target: "builder_defaults",
              action: "change",
              recommendation: summary,
            }),
          );
        else notes.unshift(summary);
      }
      sawShot = !!shot && r.imageSent === true;
      if (sawShot)
        for (const t of r.data.screenshot_tells.slice(0, 3))
          findings.push(
            make({
              slug: `screenshot_${t.tell}`,
              kind: "advisory",
              title: TELL_TEXT[t.tell].title,
              severity: "low",
              confidence: "hypothesis",
              factIds: [F("screenshot_status"), ...t.factIds.filter((id) => id !== F("screenshot_status"))],
              target: TELL_TEXT[t.tell].target,
              action: "change",
              recommendation: `Seen at ${clipSentence(t.region, 80)}: ${clipSentence(t.note, 200)} This is an untested model judgement of the screenshot.`,
            }),
          );
    } else llmDetail = `No AI explanation (${r.detail}); every score and finding here comes from code.`;
  }
  if (!lowCoverage && (!usedLlm || (shot && !sawShot))) notes.push("The screenshot layout check (bento grids, stock 3D shapes) did not run.");

  if (lowCoverage)
    return {
      room: ROOM,
      score: null,
      outOf: 100,
      scoreLabel: "Free of visible machine defaults",
      working: null,
      findings,
      notes,
      degraded: { reason: "low_coverage", detail: ev("coverage") ?? "The design could not be inspected." },
      usedLlm,
    };

  const measured = lines.filter((l) => l.result !== "not-measured");
  const raw = 100 + lines.reduce((s, l) => s + l.points, 0);
  const { score, cap } = finalScore(raw, findings);
  notes.push("A high score means free of machine defaults, not that the design is good.");
  return {
    room: ROOM,
    score: measured.length ? score : null,
    outOf: 100,
    scoreLabel: "Free of visible machine defaults",
    working: measured.length
      ? {
          method: "Starts at 100; only builder defaults left visible, placeholder images and the default-kit cluster deduct. Other style tells are advisory and only count toward the cluster.",
          lines,
          ...(cap ? { cap } : {}),
        }
      : null,
    findings,
    notes,
    ...(llmDetail ? { degraded: { reason: "llm_unavailable" as const, detail: llmDetail } } : {}),
    usedLlm,
  };
}
