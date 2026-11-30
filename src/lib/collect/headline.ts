// The page's own headline and whether it is the home page, shared by Relevance, Coach, Content and
// Searchability so the rooms cannot disagree. Pure, like alt.ts.

import type { CheerioAPI } from "cheerio";
import type { Element } from "domhandler";
import type { PageContext } from "@/lib/contracts";

const DIALOG = 'dialog, [role=dialog], [role=alertdialog], [aria-modal="true"]';
const COOKIE = "[class*=cookie i], [id*=cookie i], [class*=consent i], [id*=consent i]";

// Inside a pop-up: an ancestor below <body> that matches and holds no main landmark (a body class such
// as "cookies-on" is not a pop-up). A cookie or consent class alone also needs the box to hold under half
// the page's text, so a page wrapper such as "has-cookie-banner" is not a pop-up.
// shortcut: text length counts inline script text too; strip scripts first if a page wrapper is ever misread.
export const inPopup = ($: CheerioAPI, el: Element) => {
  const all = $("body").text().length;
  return $(el)
    .parentsUntil("body")
    .filter(`${DIALOG}, ${COOKIE}`)
    .toArray()
    .some((p) => $(p).find("main, [role=main]").length === 0 && ($(p).is(DIALOG) || $(p).text().length * 2 < all));
};

// H1s of the page itself: a heading inside a cookie or consent dialog is not the page's headline.
export const pageH1s = ($: CheerioAPI): Element[] => $("h1").toArray().filter((el) => !inPopup($, el));

// The page the root address serves is the home page, whatever path it redirects to.
export const isHomePage = (ctx: Pick<PageContext, "url" | "finalUrl">) =>
  [ctx.url, ctx.finalUrl].some((u) => new URL(u).pathname.replace(/\/+$/, "") === "");
