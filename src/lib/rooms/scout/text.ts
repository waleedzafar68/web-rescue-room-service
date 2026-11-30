// Visible-text helpers shared by Scout and the coach (both owned by the same builder). Raw server
// HTML only: no JavaScript ran, so client-rendered text is absent.

import type { CheerioAPI } from "cheerio";
import type { AnyNode } from "domhandler";

const SKIP = new Set(["script", "style", "noscript", "template", "svg", "iframe", "head", "select", "option"]);
const BLOCK = new Set([
  "p", "div", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "section", "article", "header", "footer", "nav",
  "main", "aside", "br", "tr", "td", "th", "table", "blockquote", "figure", "figcaption", "form", "dd", "dt", "dl",
  "address", "button", "label", "hr", "pre",
]);

// Text of a node with a line break at every block boundary, so "<p>A</p><p>B</p>" reads "A\nB".
// siblingsApart: for a link or button label, two elements side by side with no space between them
// (two inline spans styled as two lines) read as two words.
export function blockText(nodes: AnyNode | AnyNode[], siblingsApart = false): string {
  const out: string[] = [];
  const walk = (n: AnyNode) => {
    if (n.type === "text") out.push(n.data);
    else if (n.type === "tag") {
      if (SKIP.has(n.name) || n.attribs.hidden !== undefined || n.attribs["aria-hidden"] === "true") return;
      const block = BLOCK.has(n.name);
      if (block) out.push("\n");
      n.children.forEach((c, i) => {
        if (siblingsApart && c.type === "tag" && n.children[i - 1]?.type === "tag") out.push(" ");
        walk(c);
      });
      if (block) out.push("\n");
    } else if (n.type === "root") for (const c of n.children) walk(c);
  };
  for (const n of Array.isArray(nodes) ? nodes : [nodes]) walk(n);
  return out
    .join("")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

export function bodyText($: CheerioAPI): string {
  const body = $("body").get(0);
  return body ? blockText(body) : blockText($.root().get(0)!);
}

export const clean = (s: string | undefined | null) => (s ?? "").replace(/\s+/g, " ").trim();

export function wordCount(s: string): number {
  return s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

// schema.org @type values from JSON-LD (including @graph and nested objects) and microdata.
export function schemaTypes($: CheerioAPI): string[] {
  const types = new Set<string>();
  const visit = (v: unknown, depth: number) => {
    if (depth > 6 || v === null || typeof v !== "object") return;
    if (Array.isArray(v)) return v.forEach((x) => visit(x, depth + 1));
    const o = v as Record<string, unknown>;
    const t = o["@type"];
    for (const x of Array.isArray(t) ? t : [t]) if (typeof x === "string") types.add(x.replace(/^.*[/:]/, ""));
    for (const x of Object.values(o)) visit(x, depth + 1);
  };
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      visit(JSON.parse($(el).text()), 0);
    } catch {
      // invalid JSON-LD is Searchability's finding, not a reason to fail here
    }
  });
  $("[itemtype]").each((_, el) => {
    for (const t of ($(el).attr("itemtype") ?? "").split(/\s+/)) if (t) types.add(t.replace(/^.*\//, ""));
  });
  return [...types].slice(0, 40);
}
