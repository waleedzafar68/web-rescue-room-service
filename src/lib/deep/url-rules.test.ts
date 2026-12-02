import { describe, expect, it } from "vitest";
import { checkCandidate, dedupeKey, isTrapUrl, normalisePageUrl } from "./url-rules";

const START = "https://shop.example/";
const check = (raw: string, variants = new Map<string, number>()) => checkCandidate(raw, START, START, variants);

describe("normalisePageUrl", () => {
  it("gives one form per page address", () => {
    expect(normalisePageUrl("/about#team", START)).toBe("https://shop.example/about");
    expect(normalisePageUrl("https://Shop.Example.:443/a", START)).toBe("https://shop.example/a");
    expect(normalisePageUrl("http://shop.example:80/a", START)).toBe("http://shop.example/a");
    expect(normalisePageUrl("https://shop.example//a///b", START)).toBe("https://shop.example/a/b");
    expect(normalisePageUrl("/cart;jsessionid=ABC123/x", START)).toBe("https://shop.example/cart/x");
    expect(normalisePageUrl("/p?utm_source=x&b=2&a=1&gclid=9&a=0", START)).toBe("https://shop.example/p?a=0&a=1&b=2");
    expect(normalisePageUrl("/p?utm_medium=mail", START)).toBe("https://shop.example/p");
  });

  it("refuses what is not a fetchable page address", () => {
    expect(normalisePageUrl("mailto:a@shop.example", START)).toBeNull();
    expect(normalisePageUrl("javascript:alert(1)", START)).toBeNull();
    expect(normalisePageUrl("https://user:pw@shop.example/", START)).toBeNull();
    expect(normalisePageUrl("https://shop.example:8080/", START)).toBeNull();
  });
});

describe("dedupeKey", () => {
  it("makes /about and /about/ one page and keeps the root's slash", () => {
    expect(dedupeKey("https://shop.example/about")).toBe(dedupeKey("https://shop.example/about/"));
    expect(dedupeKey("https://shop.example/")).toBe("https://shop.example/");
  });
});

describe("checkCandidate", () => {
  it("counts www and the apex as one site, a subdomain as another", () => {
    expect(check("https://www.shop.example/about")).toEqual({ ok: true, url: "https://www.shop.example/about" });
    expect(check("http://shop.example/about").ok).toBe(true);
    expect(check("https://blog.shop.example/")).toEqual({ ok: false, reason: "off_site" });
    expect(check("https://other.example/")).toEqual({ ok: false, reason: "off_site" });
  });

  it("refuses addresses that change something or never end, through both checks", () => {
    for (const u of ["/logout", "/cart", "/my-account/orders", "/?add-to-cart=12", "/?s=shoes", "/search?q=x", "/blog/post?replytocom=5", "/wp-login.php"]) {
      expect(check(u)).toEqual({ ok: false, reason: "trap" });
      expect(isTrapUrl(new URL(u, START).href)).toBe(true);
    }
    expect(isTrapUrl("https://shop.example/cart.js")).toBe(true); // a page request only: site-fetch skips the trap check for assets
    expect(isTrapUrl("https://shop.example/about")).toBe(false);
  });

  it("refuses files", () => {
    for (const u of ["/menu.pdf", "/img/a.JPG", "/feed.xml", "/data.json", "/a.docx"]) expect(check(u)).toEqual({ ok: false, reason: "file_type" });
  });

  it("allows one query parameter, refuses two, and a third variant of one path", () => {
    const v = new Map<string, number>();
    expect(check("/shoes?page=2", v).ok).toBe(true);
    expect(check("/shoes?a=1&b=2", v)).toEqual({ ok: false, reason: "query" });
    expect(check("/shoes?page=3", v).ok).toBe(true);
    expect(check("/shoes?page=4", v)).toEqual({ ok: false, reason: "query" });
    expect(check("/boots?page=4", v).ok).toBe(true);
  });

  it("refuses deep and repeating paths", () => {
    expect(check("/1/2/3/4/5/6/7/8/9/10/11")).toEqual({ ok: false, reason: "trap" });
    expect(check("/1/2/3/4/5/6/7/8/9/10").ok).toBe(true);
    expect(check("/a/a/a/")).toEqual({ ok: false, reason: "trap" });
    expect(check(`/${"x".repeat(600)}`)).toEqual({ ok: false, reason: "trap" });
  });
});
