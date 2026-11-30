// The page's own headline and whether it is the home page, shared by Relevance, Coach, Content and
// Searchability so the rooms cannot disagree. Pure, like alt.ts.

import type { CheerioAPI } from "cheerio";
import type { Element } from "domhandler";
import type { PageContext } from "@/lib/contracts";

const POPUP = 'dialog, [role=dialog], [role=alertdialog], [aria-modal="true"], [class*=cookie i], [id*=cookie i], [class*=consent i], [id*=consent i]';

// Inside a pop-up: an ancestor below <body> that matches and holds no main landmark (a body class such as "cookies-on" is not a pop-up).
export const inPopup = ($: CheerioAPI, el: Element) =>
  $(el).parentsUntil("body").filter(POPUP).toArray().some((p) => $(p).find("main, [role=main]").length === 0);

// H1s of the page itself: a heading inside a cookie or consent dialog is not the page's headline.
export const pageH1s = ($: CheerioAPI): Element[] => $("h1").toArray().filter((el) => !inPopup($, el));

// The page the root address serves is the home page, whatever path it redirects to.
export const isHomePage = (ctx: Pick<PageContext, "url" | "finalUrl">) =>
  [ctx.url, ctx.finalUrl].some((u) => new URL(u).pathname.replace(/\/+$/, "") === "");
