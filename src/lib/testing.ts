// Test helpers for room builders: a PageContext with no network, a small PSI fixture and a fake
// LLM. Import only from *.test.ts files.

import type {
  Fact,
  FetchOutcome,
  LlmClient,
  LlmJsonRequest,
  LlmResult,
  PageContext,
  PsiResult,
  RedirectHop,
  SafeResponse,
  SiteTypeGuess,
  TlsInfo,
} from "./contracts";
import { extractResources } from "./collect/page";

export const OTHER_SITE: SiteTypeGuess = { type: "other", confidence: "low", signals: [] };

export interface FakeFile {
  status?: number;
  headers?: Record<string, string>;
  setCookies?: string[];
  body?: string | Buffer;
}

function response(url: string, f: FakeFile): SafeResponse {
  const body = Buffer.isBuffer(f.body) ? f.body : Buffer.from(f.body ?? "", "utf8");
  return {
    url,
    status: f.status ?? 200,
    headers: f.headers ?? {},
    setCookies: f.setCookies ?? [],
    body,
    truncated: false,
    redirects: [],
    tls: null,
    text: () => body.toString("utf8"),
  };
}

// A page context built from fixture HTML. files maps absolute URLs to what ctx.fetcher returns;
// any other URL answers 404, like a real server. The passive-fetch policy is not applied here:
// it is tested in src/lib/collect/fetcher.test.ts.
export function fakePageContext(
  opts: {
    url?: string;
    html?: string;
    headers?: Record<string, string>;
    setCookies?: string[];
    redirects?: RedirectHop[];
    tls?: TlsInfo | null;
    files?: Record<string, FakeFile>;
    psi?: PsiResult;
    siteType?: SiteTypeGuess;
  } = {},
): PageContext {
  const url = opts.url ?? "https://shop.example/";
  const html = opts.html ?? "<!doctype html><html lang=\"en\"><head><title>Example</title></head><body><h1>Example</h1></body></html>";
  const { extra: _extra, ...resources } = extractResources(html, url);
  void _extra;
  const files = opts.files ?? {};
  return {
    url,
    finalUrl: url,
    status: 200,
    headers: opts.headers ?? { "content-type": "text/html; charset=utf-8" },
    setCookies: opts.setCookies ?? [],
    redirects: opts.redirects ?? [],
    html,
    htmlTruncated: false,
    tls: opts.tls === undefined ? (url.startsWith("https:") ? FAKE_TLS : null) : opts.tls,
    fetchedAt: "2026-11-28T12:00:00.000Z",
    resources,
    fetcher: {
      async get(u): Promise<FetchOutcome> {
        const abs = new URL(u, url).href;
        return { ok: true, res: response(abs, files[abs] ?? { status: 404, body: "Not found" }) };
      },
    },
    psi: Promise.resolve(opts.psi ?? { ok: false, reason: "no_key", detail: "PageSpeed Insights is not configured." }),
    siteType: Promise.resolve(opts.siteType ?? OTHER_SITE),
    signal: new AbortController().signal,
  };
}

export const FAKE_TLS: TlsInfo = {
  protocol: "TLSv1.3",
  cipher: "TLS_AES_128_GCM_SHA256",
  issuer: "Example CA",
  subject: "shop.example",
  validFrom: "2026-09-01T00:00:00.000Z",
  validTo: "2026-12-30T00:00:00.000Z",
  altNames: ["shop.example", "www.shop.example"],
};

// A small, illustrative trimmed PSI result. Real responses carry many more audits, and Lighthouse
// 13 renamed several performance audits into "-insight" audits, so handle a missing audit as
// not-measured rather than assuming these ids exist.
export function samplePsi(): PsiResult {
  const metric = (id: string, title: string, score: number, numericValue: number, displayValue: string) => ({
    id,
    title,
    description: `${title}. [Learn more](https://developer.chrome.com/docs/lighthouse/)`,
    score,
    scoreDisplayMode: "numeric",
    numericValue,
    numericUnit: id === "cumulative-layout-shift" ? "unitless" : "millisecond",
    displayValue,
  });
  return {
    ok: true,
    strategy: "mobile",
    lighthouseVersion: "13.0.0",
    requestedUrl: "https://shop.example/",
    finalUrl: "https://shop.example/",
    fetchTime: "2026-11-28T12:00:00.000Z",
    categories: {
      performance: {
        score: 48,
        auditRefs: [
          { id: "first-contentful-paint", weight: 10, group: "metrics" },
          { id: "largest-contentful-paint", weight: 25, group: "metrics" },
          { id: "total-blocking-time", weight: 30, group: "metrics" },
          { id: "cumulative-layout-shift", weight: 25, group: "metrics" },
          { id: "speed-index", weight: 10, group: "metrics" },
        ],
      },
      accessibility: {
        score: 82,
        auditRefs: [
          { id: "color-contrast", weight: 7, group: "a11y-color-contrast" },
          { id: "image-alt", weight: 10, group: "a11y-names-labels" },
        ],
      },
      "best-practices": { score: 96, auditRefs: [{ id: "errors-in-console", weight: 1 }] },
      seo: { score: 83, auditRefs: [{ id: "meta-description", weight: 1 }, { id: "document-title", weight: 1 }] },
    },
    audits: {
      "first-contentful-paint": metric("first-contentful-paint", "First Contentful Paint", 0.62, 2600, "2.6 s"),
      "largest-contentful-paint": metric("largest-contentful-paint", "Largest Contentful Paint", 0.31, 4200, "4.2 s"),
      "total-blocking-time": metric("total-blocking-time", "Total Blocking Time", 0.55, 420, "420 ms"),
      "cumulative-layout-shift": metric("cumulative-layout-shift", "Cumulative Layout Shift", 0.9, 0.08, "0.08"),
      "speed-index": metric("speed-index", "Speed Index", 0.5, 5100, "5.1 s"),
      "color-contrast": {
        id: "color-contrast",
        title: "Background and foreground colors do not have a sufficient contrast ratio.",
        description: "Low-contrast text is difficult or impossible for many users to read.",
        score: 0,
        scoreDisplayMode: "binary",
        items: [{ "node.snippet": '<p class="muted">Open late on Thursdays</p>', "node.selector": "footer > p.muted", "node.nodeLabel": "Open late on Thursdays" }],
      },
      "image-alt": {
        id: "image-alt",
        title: "Image elements have [alt] attributes",
        description: "Informative elements should aim for short, descriptive alternate text.",
        score: 1,
        scoreDisplayMode: "binary",
      },
      "errors-in-console": {
        id: "errors-in-console",
        title: "No browser errors logged to the console",
        description: "Errors logged to the console indicate unresolved problems.",
        score: 1,
        scoreDisplayMode: "binary",
      },
      "meta-description": {
        id: "meta-description",
        title: "Document does not have a meta description",
        description: "Meta descriptions may be included in search results to concisely summarize page content.",
        score: 0,
        scoreDisplayMode: "binary",
      },
      "document-title": {
        id: "document-title",
        title: "Document has a `<title>` element",
        description: "The title gives screen reader users an overview of the page.",
        score: 1,
        scoreDisplayMode: "binary",
      },
    },
    screenshot: null,
    fullPageScreenshot: null,
    runWarnings: [],
  };
}

// A fake LLM for tests: answer(req) returns the raw object the model "said"; it is validated with
// the request's own schema, exactly as the real helper does. Return undefined to simulate an
// unavailable gateway. Read calls to see what the room asked.
export function fakeLlm(answer: (req: LlmJsonRequest<unknown>) => unknown): LlmClient & { calls: LlmJsonRequest<unknown>[] } {
  const calls: LlmJsonRequest<unknown>[] = [];
  return {
    calls,
    async json<T>(req: LlmJsonRequest<T>): Promise<LlmResult<T>> {
      calls.push(req as LlmJsonRequest<unknown>);
      const raw = answer(req as LlmJsonRequest<unknown>);
      if (raw === undefined) return { ok: false, reason: "unavailable", detail: "The AI gateway is not configured." };
      const parsed = req.schema.safeParse(raw);
      return parsed.success ? { ok: true, data: parsed.data, ...(req.image ? { imageSent: true as const } : {}) } : { ok: false, reason: "invalid_output", detail: "invalid" };
    },
  };
}

// Facts by id, for assertions.
export function factMap(facts: Fact[]): Record<string, Fact> {
  return Object.fromEntries(facts.map((f) => [f.id, f]));
}
