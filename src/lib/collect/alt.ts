// Empty alt text, shared by Access and Searchability so the two rooms cannot disagree.
// alt="" marks an image as decoration. That is right for some images, but when no image on the
// page has a description and several real pictures are all marked that way, they are unlikely all
// to be decoration.

import type { CheerioAPI } from "cheerio";

type El = Parameters<CheerioAPI>[0];

const TINY = 64; // px: icons and spacers declared this small are taken as decoration

// The address a lazy loader fills in later: any attribute but src whose name ends in src, srcset
// or original (data-src, data-lazy-src, srcset, data-original), holding a real address.
export const lazySource = (el: El) =>
  Object.entries((el as { attribs?: Record<string, string> }).attribs ?? {}).find(([a, v]) => a !== "src" && /(src|srcset|original)$/i.test(a) && !!v.trim() && !/^data:/i.test(v.trim()))?.[1];

export function blankAlt($: CheerioAPI, imgs: El[]): { described: number; blank: El[]; inLinks: number; allBlank: boolean } {
  const tiny = (el: El) => ["width", "height"].some((a) => {
    const v = ($(el).attr(a) ?? "").trim();
    return /^\d+(\.\d+)?(px)?$/i.test(v) && parseFloat(v) <= TINY;
  });
  // Hidden from screen readers: under aria-hidden, or role presentation or none.
  const hidden = (el: El) => $(el).closest('[aria-hidden="true"]').length > 0 || /^(presentation|none)$/i.test(($(el).attr("role") ?? "").trim());
  const lazy = lazySource;
  // A data: source with nothing to load later is a placeholder or an inline icon, not a picture.
  const placeholder = (el: El) => /^data:/i.test(($(el).attr("src") ?? "").trim()) && !lazy(el);
  // alt="" inside a link or button that has its own name is the right markup: a card's thumbnail
  // beside its headline, an icon beside its label (WCAG technique H2).
  const namedControl = (el: El) => {
    const c = $(el).closest("a[href], button, [role=button]");
    return c.length > 0 && (!!c.text().replace(/\s+/g, " ").trim() || ["aria-label", "aria-labelledby", "title"].some((a) => (c.attr(a) ?? "").trim()));
  };
  // Counted over every image: one description anywhere means the page does describe its images.
  const described = imgs.filter((el) => !!($(el).attr("alt") ?? "").trim()).length;
  const blank = imgs.filter((el) => $(el).attr("alt") !== undefined && !($(el).attr("alt") ?? "").trim() && !tiny(el) && !hidden(el) && !placeholder(el) && !namedControl(el));
  const inLinks = blank.filter((el) => $(el).closest("a[href]").length > 0).length;
  const url = (el: El) =>
    ([(lazy(el) ?? "").trim().split(/[\s,]+/)[0], $(el).attr("src")].find((u) => u && !/^data:/i.test(u.trim())) ?? "").trim().split(/[?#]/)[0];
  const raster = blank.some((el) => !/\.svg$/i.test(url(el)));
  return { described, blank, inLinks, allBlank: described === 0 && blank.length >= 5 && raster };
}
