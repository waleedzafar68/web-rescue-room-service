import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { DeepPagePdf } from "./contracts";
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

  it("puts the CSP first in the head and loads nothing but data: images", () => {
    expect(html).toMatch(/<head>\s*<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">/);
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

  it("shows a page's screenshot as our JPEG data URI, and says why a page has none", async () => {
    const jpeg = await sharp({ create: { width: 48, height: 96, channels: 3, background: "#1d6b43" } }).jpeg().toBuffer();
    const uri = `data:image/jpeg;base64,${jpeg.toString("base64")}`;
    const pages = fixturePages();
    pages[0].screenshot = { uri, source: "final" };
    pages[2].screenshot = { uri, source: "final_may_show_loading" };
    const doc = deepReportHtml({ view: fixtureView(), pages });
    const sections = doc.slice(doc.indexOf("<h2>Page by page")).split('<div class="page">').slice(1);
    const at = (idx: number) => sections[idx];
    expect(sections).toHaveLength(3);
    expect(doc.match(/<img /g)).toHaveLength(2);
    expect(at(0)).toContain(`<img src="${uri}" alt="First screen of /page-0?q=`);
    expect(at(0)).toContain("on a phone, from Google&#39;s PageSpeed test\"><figcaption>First screen on a phone, from Google&#39;s PageSpeed test.</figcaption>");
    expect(at(2)).toContain("First screen on a phone, from Google&#39;s PageSpeed test. It may show the loading screen.");
    // Page 1 is not a key page of a Standard deep audit; in Full depth, or on a key page, the test just returned nothing.
    expect(at(1)).toContain("No screenshot: in Standard depth Google&#39;s test runs only on the key pages.");
    const full = deepReportHtml({ view: fixtureView({ mode: "full", report: { ...fixtureView().report!, mode: "full" } }), pages: fixturePages() });
    expect(full.match(/No screenshot: Google&#39;s test did not return one for this page\./g)).toHaveLength(3);
    expect(html.match(/No screenshot: Google&#39;s test did not return one for this page\./g)).toHaveLength(1); // page 0, the key page
  });

  it("does not blame Google for a missing picture when its test ran (an old report, or a picture we dropped)", () => {
    const pages = fixturePages().map((p) => ({ ...p, summary: { ...p.summary, psi: true } }));
    const full = deepReportHtml({ view: fixtureView({ mode: "full", report: { ...fixtureView().report!, mode: "full" } }), pages });
    expect(full.match(/No screenshot was kept for this page\./g)).toHaveLength(3);
    expect(full).not.toContain("did not return one");
    const standard = deepReportHtml({ view: fixtureView(), pages });
    expect(standard.match(/No screenshot was kept for this page\./g)).toHaveLength(1); // page 0, the key page
    expect(standard.match(/No screenshot: in Standard depth/g)).toHaveLength(2);
  });

  it("prints no image whose source is not our own JPEG data URI", () => {
    for (const uri of ["https://shop.example/shot.jpg", "data:image/png;base64,AAAA", `data:image/jpeg;base64,AAAA" onerror="alert(1)`, "data:image/svg+xml;base64,PHN2Zz4="]) {
      const pages = fixturePages().map((p) => ({ ...p, screenshot: { uri, source: "final" as const } }));
      const doc = deepReportHtml({ view: fixtureView(), pages });
      expect(doc).not.toMatch(/<img|onerror="|https:\/\/shop\.example\/shot|base64,AAAA|PHN2Zz4/);
      expect(doc).toContain("No screenshot: in Standard depth");
    }
  });

  it("still renders a page saved before screenshots were kept", () => {
    // A page object from before the field existed: no screenshot key at all.
    const old = fixturePages().map((p) => {
      const o: Partial<DeepPagePdf> = { ...p };
      delete o.screenshot;
      return o as DeepPagePdf;
    });
    expect(deepReportHtml({ view: fixtureView(), pages: old })).toContain("No screenshot: in Standard depth");
  });

  it("uses no em dash anywhere", () => {
    expect(html).not.toContain("—");
    expect(pdfHeaderHtml(NASTY[0])).not.toContain("<script");
    expect(pdfFooterHtml()).toContain('<span class="pageNumber"></span>');
  });
});
