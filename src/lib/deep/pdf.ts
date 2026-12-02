// The deep audit PDF (docs/ARCHITECTURE.md "Deep audits", PDF): our own escaped HTML (report-html.ts)
// printed by the renderer's shared Chromium. The page is never navigated to a URL: setContent puts the
// HTML in place, JavaScript is off, the context is offline, and every request is aborted and counted.
// The print takes the deep audit's one render slot, then one of the renderer's own two slots: deep
// renders and PDFs together hold at most one, so a single-page audit always has a slot.
// Server-only.

import "server-only";
import type { BrowserContextOptions } from "playwright";
import { RENDER_SLOTS, sharedBrowser } from "@/lib/collect/render";
import { deepRenderSlot } from "./runner";

export const PDF_CONTEXT: BrowserContextOptions = { javaScriptEnabled: false, offline: true, serviceWorkers: "block", acceptDownloads: false, permissions: [] };

const SLOT_WAIT_MS = 15_000; // the same wait a render accepts for a free slot
const TOTAL_MS = 45_000; // one print, from the new context to the PDF bytes
const SET_CONTENT_MS = 30_000;

async function print(html: string, opts: { headerHtml: string; footerHtml: string }): Promise<{ pdf: Buffer; blocked: number }> {
  const browser = await sharedBrowser();
  const context = await browser.newContext(PDF_CONTEXT);
  let blocked = 0;
  // A print that overruns is stopped by closing its context; the page calls below then throw.
  const kill = setTimeout(() => void context.close().catch(() => undefined), TOTAL_MS);
  try {
    await context.route("**/*", (r) => {
      blocked++;
      return r.abort();
    });
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: "load", timeout: SET_CONTENT_MS });
    const pdf = await page.pdf({
      format: "A4",
      printBackground: true,
      margin: { top: "18mm", bottom: "18mm", left: "14mm", right: "14mm" },
      displayHeaderFooter: true,
      headerTemplate: opts.headerHtml,
      footerTemplate: opts.footerHtml,
    });
    return { pdf, blocked };
  } finally {
    clearTimeout(kill);
    await context.close().catch(() => undefined);
  }
}

// null: the renderer is off (RENDER_JS=0), no slot freed up within 15 s, or the print failed (a render
// that overran its kill timer closes the shared browser, which fails a print beside it).
export async function htmlToPdf(html: string, opts: { headerHtml: string; footerHtml: string }): Promise<{ pdf: Buffer; blocked: number } | null> {
  if (process.env.RENDER_JS === "0") return null;
  let gaveUp = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const busy = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      gaveUp = true;
      resolve(null);
    }, SLOT_WAIT_MS);
  });
  const job = deepRenderSlot()
    .run(async () =>
      gaveUp
        ? null
        : RENDER_SLOTS.run(async () => {
            if (gaveUp) return null;
            clearTimeout(timer);
            return print(html, opts);
          }),
    )
    .catch((err) => {
      console.warn(`[pdf] failed: ${(err as Error)?.name ?? "error"}: ${String((err as Error)?.message ?? err).split("\n")[0]}`);
      return null;
    });
  try {
    return await Promise.race([job, busy]);
  } finally {
    clearTimeout(timer);
  }
}
