import { describe, expect, it } from "vitest";
import type { CrawledPage } from "./crawl";
import { KEY_PAGE_LIMIT } from "./estimate";
import { chooseKeyPages } from "./key-pages";

const page = (path: string, o: Partial<CrawledPage> = {}): CrawledPage => ({
  url: `https://shop.example${path}`,
  title: null,
  depth: 1,
  source: "link",
  navFromHome: null,
  inbound: 0,
  sitemapPriority: null,
  ...o,
});
const paths = (pages: CrawledPage[], idx: number[]) => idx.map((i) => new URL(pages[i].url).pathname);

describe("chooseKeyPages", () => {
  it("puts the home page first, then nav pages above sitemap priority", () => {
    const pages = [page("/", { depth: 0, source: "start" }), page("/news/x", { sitemapPriority: 1 }), page("/our-story", { navFromHome: 1 }), page("/pricing")];
    expect(paths(pages, chooseKeyPages(pages, 0, pages.length))).toEqual(["/", "/our-story", "/news/x", "/pricing"]);
  });

  it("never chooses legal, tag or query pages", () => {
    const pages = [page("/", { depth: 0 }), page("/privacy", { navFromHome: 0 }), page("/tag/shoes", { navFromHome: 1 }), page("/shop?x=1"), page("/terms")];
    expect(paths(pages, chooseKeyPages(pages, 0, pages.length))).toEqual(["/"]);
  });

  it("takes at most two pages under one first path segment", () => {
    const pages = [page("/", { depth: 0 }), ...[1, 2, 3, 4].map((n) => page(`/services/s${n}`, { navFromHome: n })), page("/contact")];
    expect(paths(pages, chooseKeyPages(pages, 0, pages.length))).toEqual(["/", "/services/s1", "/services/s2", "/contact"]);
  });

  it("stops at KEY_PAGE_LIMIT, and gives fewer when fewer pages are good", () => {
    const many = [page("/", { depth: 0 }), ...Array.from({ length: 20 }, (_, i) => page(`/p${i}`, { navFromHome: i }))];
    expect(chooseKeyPages(many, 0, many.length)).toHaveLength(KEY_PAGE_LIMIT);
    expect(KEY_PAGE_LIMIT).toBe(8);
    const few = [page("/", { depth: 0 }), page("/about"), page("/privacy")];
    expect(paths(few, chooseKeyPages(few, 0, few.length))).toEqual(["/", "/about"]);
  });

  it("uses the start page as home when the root was not kept", () => {
    const pages = [page("/fr/", { depth: 0, source: "start" }), page("/fr/contact")];
    expect(chooseKeyPages(pages, 0, pages.length)[0]).toBe(0);
  });
});
