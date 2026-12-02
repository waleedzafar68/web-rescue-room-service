import http from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertFetchableUrl, createSafeFetch, isBlockedAddress, SafeFetchError, safeFetch } from "./safeFetch";

describe("isBlockedAddress", () => {
  const blocked = [
    "127.0.0.1",
    "127.255.255.254",
    "10.0.0.1",
    "10.255.255.255",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254", // cloud metadata
    "169.254.0.1",
    "100.64.0.1",
    "100.100.100.200", // Alibaba metadata
    "100.127.255.255",
    "0.0.0.0",
    "0.1.2.3",
    "192.0.0.192", // Oracle metadata
    "192.0.2.10",
    "198.18.0.1",
    "198.51.100.7",
    "203.0.113.9",
    "224.0.0.1",
    "239.255.255.250",
    "240.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:10.0.0.1",
    "::ffff:169.254.169.254",
    "::127.0.0.1",
    "64:ff9b::a00:1",
    "fe80::1",
    "fc00::1",
    "fd00:ec2::254", // AWS IPv6 metadata
    "fec0::1",
    "ff02::1",
    "2001:db8::1",
    "2001::1", // Teredo
    "2002:7f00:1::1", // 6to4
    "100::1",
    "::ffff:0:7f00:1", // IPv4-translated 127.0.0.1
    "::ffff:0:169.254.169.254",
    "::ffff:0:0:a00:1", // outside global unicast
    "4000::1",
    "not-an-ip",
    "",
    "fe80::1%eth0",
  ];
  const allowed = [
    "8.8.8.8",
    "1.1.1.1",
    "93.184.215.14",
    "172.15.255.255",
    "172.32.0.1",
    "100.63.255.255",
    "100.128.0.1",
    "192.169.0.1",
    "11.0.0.1",
    "2606:4700:4700::1111",
    "2a00:1450:4001:82a::200e",
    "::ffff:8.8.8.8",
  ];
  it.each(blocked)("blocks %s", (ip) => expect(isBlockedAddress(ip)).toBe(true));
  it.each(allowed)("allows %s", (ip) => expect(isBlockedAddress(ip)).toBe(false));
});

describe("assertFetchableUrl", () => {
  const refused = [
    "file:///etc/passwd",
    "ftp://example.com/",
    "javascript:alert(1)",
    "gopher://example.com/",
    "http://user:pass@example.com/",
    "http://example.com:8080/",
    "https://example.com:22/",
    "http://127.0.0.1/",
    "http://2130706433/", // decimal 127.0.0.1
    "http://0x7f.1/", // hex
    "http://017700000001/", // octal
    "http://127.1/",
    "http://[::1]/",
    "http://[::ffff:169.254.169.254]/",
    "http://169.254.169.254/latest/meta-data/",
    "http://localhost/",
    "http://foo.localhost/",
    "http://intranet/",
    "http://printer.local/",
    "http://db.internal/",
    "not a url",
  ];
  it.each(refused)("refuses %s", (u) => {
    expect(() => assertFetchableUrl(u)).toThrow(SafeFetchError);
    try {
      assertFetchableUrl(u);
    } catch (e) {
      expect((e as SafeFetchError).code).toBe("blocked_url");
    }
  });
  it("accepts public names on standard ports and strips a trailing dot", () => {
    expect(assertFetchableUrl("https://Example.com./a?b=1").href).toBe("https://example.com/a?b=1");
    expect(assertFetchableUrl("http://example.com:80/").hostname).toBe("example.com");
    expect(assertFetchableUrl("https://www.example.co.uk:443/").hostname).toBe("www.example.co.uk");
  });
  it("refuses the app's own host", () => {
    process.env.VERCEL_URL = "web-rescue-room-abc.vercel.app";
    try {
      expect(() => assertFetchableUrl("https://web-rescue-room-abc.vercel.app/api/audit")).toThrow(SafeFetchError);
    } finally {
      delete process.env.VERCEL_URL;
    }
    process.env.RAILWAY_PUBLIC_DOMAIN = "wrr-service-production.up.railway.app";
    try {
      expect(() => assertFetchableUrl("https://wrr-service-production.up.railway.app/api/me")).toThrow(SafeFetchError);
    } finally {
      delete process.env.RAILWAY_PUBLIC_DOMAIN;
    }
  });
});

describe("safeFetch against a local server", () => {
  let server: http.Server;
  let port = 0;
  const seenHosts: string[] = [];
  const lookups: string[] = [];
  let endlessClosed = false;

  // Fixture names: site.test and www.site.test resolve to the local server; evil.test resolves to
  // a private address; mixed.test has one public and one private answer; empty.test has none.
  const dns: Record<string, { address: string; family: number }[]> = {
    "site.test": [{ address: "127.0.0.1", family: 4 }],
    "www.site.test": [{ address: "127.0.0.1", family: 4 }],
    "evil.test": [{ address: "10.0.0.5", family: 4 }],
    "metadata.test": [{ address: "169.254.169.254", family: 4 }],
    "mixed.test": [
      { address: "93.184.215.14", family: 4 },
      { address: "192.168.0.10", family: 4 },
    ],
    "empty.test": [],
  };
  let guarded: ReturnType<typeof createSafeFetch>;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seenHosts.push(req.headers.host ?? "");
      const path = req.url ?? "/";
      if (path === "/ok") return void res.writeHead(200, { "content-type": "text/html; charset=utf-8", "set-cookie": ["a=1; Secure", "b=2"] }).end("<html>hello</html>");
      if (path === "/hop") return void res.writeHead(302, { location: "/ok" }).end();
      if (path === "/to-www") return void res.writeHead(301, { location: `http://www.site.test:${port}/ok` }).end();
      if (path === "/to-private") return void res.writeHead(302, { location: `http://evil.test:${port}/` }).end();
      if (path === "/to-metadata") return void res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" }).end();
      if (path === "/to-file") return void res.writeHead(302, { location: "file:///etc/passwd" }).end();
      if (path.startsWith("/loop")) return void res.writeHead(302, { location: `/loop${path.length}` }).end();
      if (path === "/big") return void res.writeHead(200, { "content-type": "text/plain" }).end("x".repeat(50_000));
      if (path === "/gzip") {
        res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
        return void res.end(zlib.gzipSync("compressed body"));
      }
      if (path === "/bomb") {
        res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
        return void res.end(zlib.gzipSync(Buffer.alloc(5_000_000)));
      }
      if (path === "/slow") return; // never answers
      if (path === "/hop-endless") {
        // A redirect whose body never ends: the client must drop the socket, not drain it.
        req.socket.on("close", () => (endlessClosed = true));
        res.writeHead(302, { location: "/ok" });
        return void res.write("x".repeat(1000));
      }
      res.writeHead(404).end("nope");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    port = (server.address() as AddressInfo).port;
    guarded = createSafeFetch({
      lookup: async (host) => {
        lookups.push(host);
        if (host === "slowdns.test") return new Promise(() => {}); // a name server that never answers
        if (!(host in dns)) throw new Error("ENOTFOUND");
        return dns[host];
      },
      // Production blocks loopback; the test lets only the local server's address through.
      isBlocked: (ip) => ip !== "127.0.0.1" && isBlockedAddress(ip),
      ports: [80, 443, port],
    });
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const at = (host: string, path: string) => `http://${host}:${port}${path}`;

  it("fetches a page, connecting to the checked address with the original Host header", async () => {
    const before = lookups.length;
    const res = await guarded(at("site.test", "/ok"));
    expect(res.status).toBe(200);
    expect(res.text()).toBe("<html>hello</html>");
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.setCookies).toEqual(["a=1; Secure", "b=2"]);
    expect(seenHosts.at(-1)).toBe(`site.test:${port}`);
    expect(lookups.length - before).toBe(1); // one resolution per hop: the socket reuses it
  });

  it("follows same-site redirects manually and records each hop", async () => {
    const res = await guarded(at("site.test", "/hop"));
    expect(res.url).toBe(at("site.test", "/ok"));
    expect(res.redirects).toHaveLength(1);
    expect(res.redirects[0]).toMatchObject({ url: at("site.test", "/hop"), status: 302 });
    const www = await guarded(at("site.test", "/to-www"));
    expect(new URL(www.url).hostname).toBe("www.site.test");
  });

  it("re-checks every redirect hop", async () => {
    await expect(guarded(at("site.test", "/to-private"))).rejects.toMatchObject({ code: "blocked_address" });
    await expect(guarded(at("site.test", "/to-metadata"))).rejects.toMatchObject({ code: "blocked_url" });
    await expect(guarded(at("site.test", "/to-file"))).rejects.toMatchObject({ code: "blocked_url" });
  });

  it("asks beforeRedirect about each hop before requesting it, and stops when it throws", async () => {
    const asked: string[] = [];
    const refuse = async (next: URL) => {
      asked.push(next.pathname);
      throw new SafeFetchError("blocked_url", "refused");
    };
    await expect(guarded(at("site.test", "/hop"), { beforeRedirect: refuse })).rejects.toMatchObject({ code: "blocked_url", message: "refused" });
    expect(asked).toEqual(["/ok"]);
  });

  it("caps redirects", async () => {
    await expect(guarded(at("site.test", "/loop"), { maxRedirects: 3 })).rejects.toMatchObject({ code: "too_many_redirects" });
  });

  it("refuses private, mixed and empty DNS answers (fails closed)", async () => {
    await expect(guarded(at("evil.test", "/"))).rejects.toMatchObject({ code: "blocked_address" });
    await expect(guarded(at("metadata.test", "/"))).rejects.toMatchObject({ code: "blocked_address" });
    await expect(guarded(at("mixed.test", "/"))).rejects.toMatchObject({ code: "blocked_address" });
    await expect(guarded(at("empty.test", "/"))).rejects.toMatchObject({ code: "dns" });
    await expect(guarded(at("unknown.test", "/"))).rejects.toMatchObject({ code: "dns" });
  });

  it("truncates at the size cap, also after decompression", async () => {
    const big = await guarded(at("site.test", "/big"), { maxBytes: 1_000 });
    expect(big.body.length).toBe(1_000);
    expect(big.truncated).toBe(true);
    const bomb = await guarded(at("site.test", "/bomb"), { maxBytes: 10_000 });
    expect(bomb.body.length).toBe(10_000);
    expect(bomb.truncated).toBe(true);
  });

  it("decodes gzip", async () => {
    const res = await guarded(at("site.test", "/gzip"));
    expect(res.text()).toBe("compressed body");
    expect(res.truncated).toBe(false);
  });

  it("times out", async () => {
    await expect(guarded(at("site.test", "/slow"), { timeoutMs: 300 })).rejects.toMatchObject({ code: "timeout" });
  });

  it("the time cap covers a DNS lookup that never answers", async () => {
    const started = Date.now();
    await expect(guarded(at("slowdns.test", "/"), { timeoutMs: 300 })).rejects.toMatchObject({ code: "timeout" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("drops the socket of a redirect instead of draining a body that never ends", async () => {
    const res = await guarded(at("site.test", "/hop-endless"));
    expect(res.url).toBe(at("site.test", "/ok"));
    for (let i = 0; i < 50 && !endlessClosed; i++) await new Promise((r) => setTimeout(r, 20));
    expect(endlessClosed).toBe(true);
  });

  it("HEAD returns headers and no body", async () => {
    const res = await guarded(at("site.test", "/ok"), { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.body.length).toBe(0);
  });

  it("the production fetcher refuses the local server outright", async () => {
    await expect(safeFetch(`http://127.0.0.1:${port}/ok`)).rejects.toMatchObject({ code: "blocked_url" });
    await expect(safeFetch("http://localhost/")).rejects.toMatchObject({ code: "blocked_url" });
  });
});
