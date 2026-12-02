import { describe, expect, it } from "vitest";
import { deepReportHtml, esc, pdfFooterHtml, pdfHeaderHtml } from "./report-html";
import { fixturePages, fixtureView, NASTY } from "./testing";

const html = deepReportHtml({ view: fixtureView(), pages: fixturePages() });
const section = (from: string, to?: string) => html.slice(html.indexOf(from), to ? html.indexOf(to) : undefined);

describe("esc", () => {
  it("turns the five HTML characters into entities and null into nothing", () => {
    expect(esc(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
    expect(esc(null)).toBe("");
    expect(esc(undefined)).toBe("");
    expect(esc(42)).toBe("42");
  });
});

describe("deepReportHtml", () => {
  it("escapes every value from the audited site: no markup of its own reaches the document", () => {
    expect(html).not.toMatch(/<script|<img|<link|<iframe/i);
    expect(html).not.toMatch(/<[^>]*\s(src|href)\s*=/i);
    expect(html.match(/<style>([\s\S]*?)<\/style>/)![1]).not.toContain("url(");
    expect(html).toContain("&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&amp;amp;"); // "&amp;" in a recommendation is shown as typed
    expect(html).toContain("javascript:alert(1)"); // as text only: there is no link to put it in
  });

  it("puts the CSP first in the head and loads nothing", () => {
    expect(html).toMatch(/<head>\s*<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">/);
  });

  it("has the sections in order", () => {
    const at = ["Website audit: shop.example", "<h2>Summary", "<h2>The site plan", "<h2>Site-wide issues", "<h2>Page by page"].map((s) => html.indexOf(s));
    expect(at.every((n) => n >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(html).toContain("Now: fix this week");
    expect(html).toContain("And 2 more."); // 17 later items, 15 shown
  });

  it("looks site issue addresses up in view.pages by idx", () => {
    const issues = section("<h2>Site-wide issues", "<h2>Page by page");
    for (const i of [0, 1, 2]) expect(issues).toContain(esc(fixtureView().pages[i].url));
    expect(issues).toContain("On 3 of 3 pages. Probably in a shared template: fix it once.");
  });

  it("does not repeat a site-wide issue in a page section, and says how many affect the page", () => {
    const pages = section("<h2>Page by page");
    expect(pages).not.toContain("Sitewide finding on the page");
    expect(pages).toContain("One page issue"); // on one page only, so not site-wide: listed with the page
    expect(pages).toContain("Own finding &lt;/title&gt;");
    expect(pages.match(/Also affected by 1 site-wide issue listed above/g)).toHaveLength(3);
    expect(pages).toContain("Add a content security policy"); // the page plan's NOW
  });

  it("uses no em dash anywhere", () => {
    expect(html).not.toContain("—");
    expect(pdfHeaderHtml(NASTY[0])).not.toContain("<script");
    expect(pdfFooterHtml()).toContain('<span class="pageNumber"></span>');
  });
});
