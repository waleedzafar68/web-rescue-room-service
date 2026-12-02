import { describe, expect, it } from "vitest";
import { ipHash } from "./audit-log";
import { oneAtATime, visitorKey } from "./anonymous";

const req = (ip: string) => new Request("https://app.example/api/audit", { headers: { "x-real-ip": ip } });

describe("visitorKey", () => {
  it("is one key for a whole IPv6 /64, however the address is written", () => {
    const key = visitorKey(req("2001:db8:1:2::a"));
    expect(visitorKey(req("2001:DB8:1:2:ffff:0:0:b"))).toBe(key);
    expect(visitorKey(req("2001:0db8:0001:0002:1:2:3:4"))).toBe(key);
    expect(visitorKey(req("2001:db8:1:3::a"))).not.toBe(key);
    expect(visitorKey(req("2001:db8::1"))).not.toBe(visitorKey(req("2001:db8:0:1::1")));
    // The audit log still tells two addresses in one /64 apart.
    expect(ipHash(req("2001:db8:1:2::a").headers)).not.toBe(ipHash(req("2001:db8:1:2::b").headers));
  });

  it("keeps IPv4 and IPv4-mapped addresses whole", () => {
    expect(visitorKey(req("203.0.113.1"))).not.toBe(visitorKey(req("203.0.113.2")));
    expect(visitorKey(req("::ffff:203.0.113.1"))).not.toBe(visitorKey(req("::ffff:203.0.113.2")));
  });
});

describe("oneAtATime", () => {
  it("runs one task at a time, in order, and carries on after a failure", async () => {
    let running = 0;
    let most = 0;
    const order: number[] = [];
    const task = (n: number, fail = false) => async () => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      order.push(n);
      if (fail) throw new Error("boom");
      return n;
    };
    const results = await Promise.allSettled([oneAtATime(task(1)), oneAtATime(task(2, true)), oneAtATime(task(3))]);
    expect(most).toBe(1);
    expect(order).toEqual([1, 2, 3]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  });
});
