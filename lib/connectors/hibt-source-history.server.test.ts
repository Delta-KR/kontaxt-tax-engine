import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const native = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("./https-source-transport.server", () => ({
  fetchSourceHttps: native.fetch,
  HttpsSourceTransportError: class extends Error {},
}));
import {
  readHibtSourceHistory,
  HibtSourceHistoryReadError,
} from "./hibt-source-history.server";
import {
  hibtSourceHistoryRequestSchema,
  hibtSourceHistoryResultSchema,
  hibtSourceHistoryTimeRange,
  hibtSourceHistoryEarliestStartDate,
  hibtSourceHistoryMatchesRequest,
  hibtSourceHistoryJson,
  hibtSourceHistoryCsv,
  type HibtSourceHistoryRequest,
} from "./hibt-source-history";
const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const NOW = Date.parse("2026-09-10T09:00:00Z"),
  API_KEY = "synthetic-key+/%=a",
  SECRET = "synthetic-secret&value";
function request(): HibtSourceHistoryRequest {
  return {
    ownerId: OWNER,
    exchangeSlug: "hibt",
    symbol: "BTC/USDT",
    startDate: "2026-09-08",
    endDate: "2026-09-09",
    credentials: { apiKey: API_KEY, secret: SECRET },
    readOnlyConfirmation: true,
  };
}
const TIME = `{"code":"0","data":${NOW}}`;
const MARKET =
  '{"code":"0","data":[{"symbol":"BTC/USDT","baseSymbol":"USDT","coinSymbol":"BTC","enable":1,"coinScale":8}]}';
const ROW =
  '{"orderId":90071992547409939999,"symbol":"BTC/USDT","direction":0,"type":1,"status":1,"amount":0.001200000000000000,"price":"82429.080000000000000000","avgPrice":8.242908e4,"tradedAmount":"0.001199999999999999","turnover":"98.91489599999991757092","baseSymbol":"USDT","coinSymbol":"BTC","completedTime":1741772251663,"canceledTime":0,"time":1740000000000,"meta":{"a/b~c":1.2300e-19}}';
const history = (rows = [ROW]) =>
  ' {"code":"0","data":[' + rows.join(",") + '],"message":"success"}';
function harness(
  bodies: (string | Response | Error)[] = [TIME, MARKET, history()],
) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    calls.push({
      url: new URL(String(url)),
      init: {
        ...init,
        headers: { ...Object.fromEntries(new Headers(init?.headers)) },
      },
    });
    const next = bodies.shift();
    if (next instanceof Error) throw next;
    if (next === undefined) throw new Error("Unexpected request");
    return typeof next === "string" ? new Response(next) : next;
  });
  const requestBudget = vi.fn(async () => ({ ok: true }));
  return {
    calls,
    fetch,
    requestBudget,
    deps: { authenticatedOwnerId: OWNER, fetch, requestBudget, now: () => NOW },
  };
}
function changed(field: string, value: unknown) {
  const row = JSON.parse(ROW);
  row[field] = value;
  return JSON.stringify(row);
}
beforeEach(() => {
  native.fetch.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Hibt regular-user source order reader", () => {
  it("uses exactly three fixed read endpoints and the independently calculated official signing contract", async () => {
    const h = harness(),
      r = await readHibtSourceHistory(request(), h.deps);
    expect(h.requestBudget.mock.calls).toEqual([["hibt"], ["hibt"], ["hibt"]]);
    expect(h.calls.map((c) => [c.url.href, c.init.method])).toEqual([
      ["https://api.hibt0.com/user-open-api/v1/common/systemTime", "GET"],
      ["https://api.hibt0.com/user-open-api/v1/common/symbols", "GET"],
      ["https://api.hibt0.com/user-open-api/v1/trade/history", "POST"],
    ]);
    const call = h.calls[2],
      headers = new Headers(call.init.headers);
    expect(headers.get("x-access-key")).toBe(API_KEY);
    expect(headers.get("x-timestamp")).toBe(String(NOW));
    // Computed independently by Python hmac/hashlib from the official ASCII-sorted raw-value contract.
    expect(headers.get("x-signature")).toBe(
      "4181ed238651f40ddf60fa8f74bed7a770cbe5b6849df9f66e574d4f9e32d114",
    );
    expect(call.url.search).toBe("");
    const form = await new Response(call.init.body, {
      headers: { "Content-Type": headers.get("content-type")! },
    }).formData();
    expect(Object.fromEntries(form)).toEqual({
      symbol: "BTC/USDT",
      startTime: "1788793200000",
      endTime: "1788965999999",
      reqTime: String(NOW),
    });
    expect(call.init.redirect).toBe("error");
    expect(call.init.cache).toBe("no-store");
    expect(
      h.calls
        .slice(0, 2)
        .every((c) => !new Headers(c.init.headers).has("x-access-key")),
    ).toBe(true);
    expect(r.source).toMatchObject({
      queryTimeBasis: "unverified",
      queryTimeUnit: "milliseconds",
      startTime: 1788793200000,
      endTime: 1788965999999,
    });
  });
  it("corroborates literal official example preimage with independent synthetic-secret vector", () => {
    // The official page publishes its preimage and digest but does not publish the secret.
    // This asserts a reproducible synthetic vector; it does not claim to reproduce that undisclosed-key digest.
    const preimage =
      "amount=0.12&direction=ASK&price=7126.4285&reqTime=1672502400000&symbol=BTC/USDT&timestamp=1672502400000";
    expect(createHmac("sha256", SECRET).update(preimage).digest("hex")).toBe(
      "d6ac14de9d847ab87b474dbe73b5adc3679a99e77c8874bd73126509650f0ef3",
    );
  });
  it("preserves large source IDs, decimal lexical tokens and distinct native field meanings", async () => {
    const h = harness(),
      r = await readHibtSourceHistory(request(), h.deps),
      x = r.records[0];
    expect(x).toMatchObject({
      orderId: "90071992547409939999",
      orderSize: "0.001200000000000000",
      orderPrice: "82429.080000000000000000",
      averagePrice: "8.242908e4",
      sourceExecutedQuantity: "0.001199999999999999",
      sourceTurnover: "98.91489599999991757092",
      executedAmount: null,
      executedCost: null,
      sourceQuantityUnit: null,
      sourceTurnoverUnit: null,
      fee: null,
      feeCurrency: null,
      timeUnit: null,
      timestamp: null,
      sourceTimeRaw: "1741772251663",
    });
    expect(x.jsonNumberPaths).toContain("/meta/a~1b~0c");
    expect(JSON.parse(x.rawJson).meta["a/b~c"]).toBe("1.2300e-19");
    expect(r.taxImport).toBe(false);
    expect(r.coverage.complete).toBe(false);
    // A documented query window is not an established execution-time filter: older source times stay intact.
    expect(r.records).toHaveLength(1);
  });
  it.each([
    ["0", "0"],
    ["0", "1"],
    ["1", "0"],
    ["1", "1"],
  ])(
    "keeps order size unit unknown for direction %s and type %s",
    async (direction, type) => {
      const row = {
        orderId: "1",
        symbol: "BTC/USDT",
        amount: "123",
        direction,
        type,
        tradedAmount: "0",
        avgPrice: "0",
      };
      const r = await readHibtSourceHistory(
        request(),
        harness([TIME, MARKET, history([JSON.stringify(row)])]).deps,
      );
      expect(r.records[0].orderSizeCurrency).toBeNull();
      expect(r.records[0].executedAmount).toBeNull();
      expect(r.records[0].sourceExecutedQuantity).toBe("0");
    },
  );
  it("keeps undocumented optional fields null instead of zero", async () => {
    const r = await readHibtSourceHistory(
      request(),
      harness([TIME, MARKET, history(['{"orderId":"x","symbol":"BTC/USDT"}'])])
        .deps,
    );
    expect(r.records[0]).toMatchObject({
      orderSize: null,
      sourceExecutedQuantity: null,
      sourceTurnover: null,
      averagePrice: null,
      fee: null,
      side: null,
      createdTimeRaw: null,
    });
  });
  it("accepts an empty source response without completeness claims", async () => {
    const r = await readHibtSourceHistory(
      request(),
      harness([TIME, MARKET, history([])]).deps,
    );
    expect(r.coverage).toMatchObject({
      recordsReceived: 0,
      recordsReturned: 0,
      truncated: false,
      complete: false,
      hasMore: null,
    });
  });
  it("returns the first 100 source rows with an explicit truncation count and no invented upstream limit", async () => {
    const rows = Array.from(
      { length: 101 },
      (_, i) => `{"orderId":"${i}","symbol":"BTC/USDT"}`,
    );
    const r = await readHibtSourceHistory(
      request(),
      harness([TIME, MARKET, history(rows)]).deps,
    );
    expect(r.records).toHaveLength(100);
    expect(r.coverage).toMatchObject({
      recordsReceived: 101,
      recordsReturned: 100,
      truncated: true,
      upstreamLimit: null,
      hasMore: null,
    });
  });
  it("rejects cross-market records even beyond the retained first100", async () => {
    const rows = Array.from(
      { length: 101 },
      (_, i) =>
        `{"orderId":"${i}","symbol":"${i === 100 ? "ETH/USDT" : "BTC/USDT"}"}`,
    );
    await expect(
      readHibtSourceHistory(
        request(),
        harness([TIME, MARKET, history(rows)]).deps,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("does not erase native currency names when their docs labels conflict", async () => {
    const row = changed("baseSymbol", "BTC");
    const r = await readHibtSourceHistory(
      request(),
      harness([TIME, MARKET, history([row])]).deps,
    );
    expect(r.records[0].nativeBaseSymbol).toBe("BTC");
    expect(r.records[0].orderSizeCurrency).toBeNull();
  });
  it("uses native HTTPS by default and never patched global fetch", async () => {
    const h = harness();
    native.fetch.mockImplementation(h.fetch);
    const global = vi.fn();
    vi.stubGlobal("fetch", global);
    await readHibtSourceHistory(request(), {
      authenticatedOwnerId: OWNER,
      requestBudget: h.requestBudget,
      now: () => NOW,
    });
    expect(native.fetch).toHaveBeenCalledTimes(3);
    expect(global).not.toHaveBeenCalled();
  });
  it("binds source identity to owner and API account but not the selected query dates", async () => {
    const a = await readHibtSourceHistory(request(), harness().deps);
    const b = await readHibtSourceHistory(
      { ...request(), startDate: "2026-09-07" },
      harness().deps,
    );
    const c = await readHibtSourceHistory(
      {
        ...request(),
        credentials: { apiKey: "another-api-key", secret: SECRET },
      },
      harness().deps,
    );
    const d = await readHibtSourceHistory(
      { ...request(), ownerId: OTHER },
      { ...harness().deps, authenticatedOwnerId: OTHER },
    );
    expect(a.records[0].sourceId).toBe(b.records[0].sourceId);
    expect(a.records[0].sourceId).not.toBe(c.records[0].sourceId);
    expect(a.records[0].sourceId).not.toBe(d.records[0].sourceId);
  });
});

describe("Hibt bounds, inputs and private data isolation", () => {
  it.each([OTHER, undefined, ""])(
    "rejects incorrect authenticated owner %s before budget/network",
    async (owner) => {
      const h = harness();
      await expect(
        readHibtSourceHistory(request(), {
          ...h.deps,
          authenticatedOwnerId: owner as string,
        }),
      ).rejects.toMatchObject({ code: "owner" });
      expect(h.fetch).not.toHaveBeenCalled();
      expect(h.requestBudget).not.toHaveBeenCalled();
    },
  );
  it.each([
    { readOnlyConfirmation: false },
    { exchangeSlug: "binance" },
    { symbol: "BTC/BTC" },
    { symbol: "BTC/USDT?x=1" },
    { symbol: "btc/usdt" },
    { startDate: "2026-02-30" },
    { endDate: "2026-09-10" },
    { startDate: "2026-06-10" },
    { startDate: "2026-08-01" },
    { startDate: "2026-09-09", endDate: "2026-09-08" },
    { host: "https://evil.test" },
    { credentials: { apiKey: API_KEY, secret: "bad\nvalue" } },
    { credentials: { apiKey: API_KEY, secret: SECRET, uid: "x" } },
  ])("rejects invalid request %# before any network", async (change) => {
    const h = harness();
    await expect(
      readHibtSourceHistory({ ...request(), ...change }, h.deps),
    ).rejects.toMatchObject({ code: "input" });
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it("caps complete KST dates and uses three calendar months with clamped month days", () => {
    expect(hibtSourceHistoryEarliestStartDate(NOW)).toBe("2026-06-11");
    expect(
      hibtSourceHistoryEarliestStartDate(Date.parse("2026-05-31T09:00:00Z")),
    ).toBe("2026-03-01");
    expect(
      hibtSourceHistoryTimeRange(
        { ...request(), startDate: "2026-08-10" },
        NOW,
      ),
    ).not.toBeNull();
    expect(
      hibtSourceHistoryTimeRange(
        { ...request(), startDate: "2026-08-09" },
        NOW,
      ),
    ).toBeNull();
    expect(hibtSourceHistoryTimeRange(request(), NaN)).toBeNull();
  });
  it.each([0, 1, 2])("applies budget before network call %s", async (index) => {
    const h = harness();
    let n = 0;
    h.requestBudget.mockImplementation(async () => ({ ok: n++ !== index }));
    await expect(
      readHibtSourceHistory(request(), h.deps),
    ).rejects.toMatchObject({ code: "limit" });
    expect(h.fetch).toHaveBeenCalledTimes(index);
  });
  it.each([
    '{"code":"0","data":0}',
    '{"code":"0","data":1789030830001}',
    '{"code":"0","data":1.7890308e12}',
    '{"code":"0","data":"oops"}',
  ])("rejects an invalid or stale server clock", async (time) => {
    const h = harness([time]);
    await expect(
      readHibtSourceHistory(request(), h.deps),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });
  it.each([
    '{"code":"0","data":[]}',
    '{"code":"0","data":[{"symbol":"ETH/USDT"}]}',
    '{"code":"0","data":[{"symbol":"BTC/USDT"},{"symbol":"BTC/USDT"}]}',
  ])(
    "requires unique documented public market identity before private auth",
    async (market) => {
      const h = harness([TIME, market]);
      await expect(
        readHibtSourceHistory(request(), h.deps),
      ).rejects.toMatchObject({ code: "market" });
      expect(h.fetch).toHaveBeenCalledTimes(2);
    },
  );
  it.each([
    '{"orderId":"a","symbol":"ETH/USDT"}',
    '{"symbol":"BTC/USDT"}',
    changed("tradedAmount", "NaN"),
    changed("direction", []),
    "null",
    '{"orderId":"x","symbol":"BTC/USDT","__proto__":{"x":1}}',
  ])("rejects malformed or cross-scope order %#", async (row) => {
    await expect(
      readHibtSourceHistory(
        request(),
        harness([TIME, MARKET, history([row])]).deps,
      ),
    ).rejects.toBeInstanceOf(HibtSourceHistoryReadError);
  });
  it("rejects repeated source order IDs instead of hiding them", async () => {
    await expect(
      readHibtSourceHistory(
        request(),
        harness([TIME, MARKET, history([ROW, ROW])]).deps,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it.each([
    API_KEY,
    SECRET,
    "4181ed238651f40ddf60fa8f74bed7a770cbe5b6849df9f66e574d4f9e32d114",
  ])(
    "rejects reflected private material without exposing it",
    async (value) => {
      const h = harness([TIME, MARKET, history([changed("note", value)])]);
      const error = await readHibtSourceHistory(request(), h.deps).catch(
        (e) => e,
      );
      expect(error).toBeInstanceOf(HibtSourceHistoryReadError);
      expect(String(error)).not.toContain(value);
      expect(error.cause).toBeUndefined();
    },
  );
  it.each([
    "apiKey",
    "secret",
    "authorization",
    "access_token",
    "cookie",
    "private-key",
  ])("rejects credential-like response keys %s", async (key) => {
    await expect(
      readHibtSourceHistory(
        request(),
        harness([TIME, MARKET, history([changed(key, "unrelated-value")])])
          .deps,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("clears temporary auth headers after success and keeps no secret in exports", async () => {
    const h = harness();
    let captured: Record<string, string> | undefined;
    const fetch: typeof globalThis.fetch = async (u, i) => {
      if (i?.method === "POST") captured = i.headers as Record<string, string>;
      return h.fetch(u, i);
    };
    const r = await readHibtSourceHistory(request(), { ...h.deps, fetch });
    expect(Object.values(captured!)).toEqual(["", "", "", "", ""]);
    for (const value of [hibtSourceHistoryJson(r), hibtSourceHistoryCsv(r)]) {
      expect(value).not.toContain(API_KEY);
      expect(value).not.toContain(SECRET);
    }
  });
  it("scrubs headers and sanitizes an arbitrary fetch rejection", async () => {
    let headers: Record<string, string> | undefined;
    const h = harness([TIME, MARKET]);
    const fetch: typeof globalThis.fetch = async (u, i) => {
      if (i?.method === "POST") {
        headers = i.headers as Record<string, string>;
        throw new Error(SECRET + API_KEY);
      }
      return h.fetch(u, i);
    };
    const error = await readHibtSourceHistory(request(), {
      ...h.deps,
      fetch,
    }).catch((e) => e);
    expect(String(error)).not.toContain(SECRET);
    expect(error.cause).toBeUndefined();
    expect(Object.values(headers!).every((v) => v === "")).toBe(true);
  });
  it.each([
    [401, "credentials"],
    [403, "credentials"],
    [429, "limit"],
    [500, "unavailable"],
    [302, "unavailable"],
  ] as const)("sanitizes HTTP %s", async (status, code) => {
    const h = harness([TIME, MARKET, new Response(SECRET, { status })]);
    await expect(
      readHibtSourceHistory(request(), h.deps),
    ).rejects.toMatchObject({ code });
  });
  it.each([
    ["1103", "credentials"],
    ["2204", "credentials"],
    ["1001", "limit"],
    ["9999", "unavailable"],
  ] as const)("sanitizes provider status %s", async (status, code) => {
    const h = harness([
      TIME,
      MARKET,
      `{"code":"${status}","message":"${SECRET}"}`,
    ]);
    await expect(
      readHibtSourceHistory(request(), h.deps),
    ).rejects.toMatchObject({ code: "invalid" });
    const clean = harness([TIME, MARKET, `{"code":"${status}"}`]);
    await expect(
      readHibtSourceHistory(request(), clean.deps),
    ).rejects.toMatchObject({ code });
  });
  it("rejects declared and streamed oversized response bodies", async () => {
    for (const response of [
      new Response("{}", { headers: { "content-length": "1000001" } }),
      new Response(" ".repeat(1_000_001)),
    ])
      await expect(
        readHibtSourceHistory(request(), harness([response]).deps),
      ).rejects.toMatchObject({ code: "size" });
  });
  it("caps aggregate provider bytes even when each response fits its own limit", async () => {
    const padded = (body: string) =>
      body.replace(
        '"code":',
        '"padding":"' + "x".repeat(700_000) + '","code":',
      );
    await expect(
      readHibtSourceHistory(
        request(),
        harness([padded(TIME), padded(MARKET), padded(history())]).deps,
      ),
    ).rejects.toMatchObject({ code: "size" });
  });
  it("bounds response row count independently from first100 truncation", async () => {
    const rows = Array.from(
      { length: 10_001 },
      (_, i) => `{"orderId":"${i}","symbol":"BTC/USDT"}`,
    );
    await expect(
      readHibtSourceHistory(
        request(),
        harness([TIME, MARKET, history(rows)]).deps,
      ),
    ).rejects.toMatchObject({ code: "size" });
  });
  it("rejects excessive raw nesting and invalid UTF8", async () => {
    const deep =
      '{"orderId":"x","symbol":"BTC/USDT","nested":' +
      "[".repeat(14) +
      "null" +
      "]".repeat(14) +
      "}";
    await expect(
      readHibtSourceHistory(
        request(),
        harness([TIME, MARKET, history([deep])]).deps,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      readHibtSourceHistory(
        request(),
        harness([new Response(new Uint8Array([0xff, 0xfe]))]).deps,
      ),
    ).rejects.toBeInstanceOf(HibtSourceHistoryReadError);
  });
  it("aborts before quota when the user cancels", async () => {
    const h = harness(),
      c = new AbortController();
    c.abort();
    await expect(
      readHibtSourceHistory(request(), { ...h.deps, signal: c.signal }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(h.requestBudget).not.toHaveBeenCalled();
  });
  it("bounds a hung fetch and a hung budget without private retries", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.fetch.mockImplementation(() => new Promise(() => {}));
    const attempt = readHibtSourceHistory(request(), h.deps);
    const asserted = expect(attempt).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(8_001);
    await asserted;
    const b = harness();
    b.requestBudget.mockImplementation(() => new Promise(() => {}));
    const attempt2 = readHibtSourceHistory(request(), b.deps);
    const asserted2 = expect(attempt2).rejects.toMatchObject({
      code: "timeout",
    });
    await vi.advanceTimersByTimeAsync(8_001);
    await asserted2;
    expect(b.fetch).not.toHaveBeenCalled();
  });
});

describe("Hibt export scope guards", () => {
  it("matches owner, venue, market and both query dates", async () => {
    const r = await readHibtSourceHistory(request(), harness().deps);
    expect(hibtSourceHistoryMatchesRequest(r, request())).toBe(true);
    for (const q of [
      { ...request(), ownerId: OTHER },
      { ...request(), symbol: "ETH/USDT" },
      { ...request(), startDate: "2026-09-07" },
      { ...request(), endDate: "2026-09-08" },
    ])
      expect(hibtSourceHistoryMatchesRequest(r, q)).toBe(false);
  });
  it("rejects schema tampering in counts, source fields, times and number pointers", async () => {
    const r = await readHibtSourceHistory(request(), harness().deps);
    for (const mutate of [
      (v: typeof r) => v.coverage.recordsReceived++,
      (v: typeof r) => (v.coverage.truncated = true),
      (v: typeof r) => v.source.startTime++,
      (v: typeof r) => (v.records[0].orderSize = "999"),
      (v: typeof r) => (v.records[0].symbol = "ETH/USDT"),
      (v: typeof r) => (v.records[0].jsonNumberPaths = ["/missing"]),
      (v: typeof r) =>
        v.records[0].jsonNumberPaths.push(v.records[0].jsonNumberPaths[0]),
    ]) {
      const changed = structuredClone(r);
      mutate(changed);
      expect(hibtSourceHistoryResultSchema.safeParse(changed).success).toBe(
        false,
      );
      expect(() => hibtSourceHistoryJson(changed)).toThrow();
    }
  });
  it("CSV protects formulas and leading-number identities while disclosing its source semantics", async () => {
    const row =
      '{"orderId":"=SYNTHETIC()","symbol":"BTC/USDT","amount":"000.10"}';
    const r = await readHibtSourceHistory(
        request(),
        harness([TIME, MARKET, history([row])]).deps,
      ),
      csv = hibtSourceHistoryCsv(r);
    expect(csv).toContain('"\'=SYNTHETIC()"');
    expect(csv).toContain('"\'000.10"');
    expect(csv).toContain('"query_time_basis","unverified"');
    expect(csv).toContain('"tax_import","false"');
  });
  it("requires strict credential and query shapes", () => {
    expect(
      hibtSourceHistoryRequestSchema.safeParse({ ...request(), limit: 200 })
        .success,
    ).toBe(false);
  });
});
