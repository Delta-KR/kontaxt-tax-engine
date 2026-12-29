import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const native = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:https", () => ({ request: native.request }));
import {
  readCoinwSourceHistory,
  CoinwSourceHistoryReadError,
} from "./coinw-source-history.server";
import {
  coinwSourceHistoryRequestSchema,
  coinwSourceHistoryResultSchema,
  coinwSourceHistoryMatchesRequest,
  coinwSourceHistoryJson,
  coinwSourceHistoryCsv,
  type CoinwSourceHistoryRequest,
} from "./coinw-source-history";

const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const NOW = Date.parse("2026-09-10T09:00:00Z");
const API_KEY = "synthetic-key+/%=a",
  SECRET = "synthetic-secret&value";
function request(): CoinwSourceHistoryRequest {
  return {
    ownerId: OWNER,
    exchangeSlug: "coinw",
    symbol: "BTC/USDT",
    credentials: { apiKey: API_KEY, secret: SECRET },
    readOnlyConfirmation: true,
  };
}
const MARKET =
  '{"code":"200","data":[{"currencyPair":"BTC_USDT","currencyBase":"BTC","currencyQuote":"USDT","state":1,"pricePrecision":8}]}';
const ROW =
  '{"orderId":4624385377802383167,"tradeId":900719925474099312345,"size":"0.001200000000000000","price":"82429.080000000000000000","fee":"0E-18","side":"BUY","orderType":"LIMIT","time":1741772251663,"meta":{"a/b~c":1.2300e-19}}';
const history = (rows = [ROW]) =>
  '{"code":"200","success":true,"failed":false,"data":{"list":[' +
  rows.join(",") +
  '],"after":90071992547409939999}}';
function harness(bodies: (string | Response | Error)[] = [MARKET, history()]) {
  const calls: { url: URL; init?: RequestInit }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    calls.push({ url: new URL(String(url)), init });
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
beforeEach(() => {
  native.request.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("CoinW completed-order source contract", () => {
  it("uses official raw MD5 signing, encoded URL transport and only two read commands", async () => {
    const h = harness(),
      input = request(),
      result = await readCoinwSourceHistory(input, h.deps);
    expect(h.requestBudget.mock.calls).toEqual([["coinw"], ["coinw"]]);
    expect(h.calls[0].url.href).toBe(
      "https://api.coinw.com/api/v1/public?command=returnSymbol",
    );
    expect(h.calls[0].init?.method).toBe("GET");
    const { url, init } = h.calls[1];
    expect(url.origin).toBe("https://api.coinw.com");
    expect(url.pathname).toBe("/api/v1/private");
    expect([...url.searchParams.keys()].sort()).toEqual([
      "api_key",
      "command",
      "limit",
      "sign",
      "symbol",
    ]);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      command: "getUserTrades",
      limit: "100",
      symbol: "BTC_USDT",
      api_key: API_KEY,
    });
    // Official Python algorithm: command is not in the raw sorted parameter dictionary.
    const expected = createHash("md5")
      .update(
        `api_key=${API_KEY}&limit=100&symbol=BTC_USDT&secret_key=${SECRET}`,
      )
      .digest("hex")
      .toUpperCase();
    expect(url.searchParams.get("sign")).toBe(expected);
    expect(url.href).toContain("api_key=synthetic-key%2B%2F%25%3Da");
    expect(url.href).not.toContain(SECRET);
    expect(init).toMatchObject({
      method: "POST",
      redirect: "error",
      cache: "no-store",
    });
    expect(init?.body).toBeUndefined();
    expect(new Headers(init?.headers).get("content-type")).toBe(
      "application/json",
    );
    expect(result.source).toEqual({
      origin: "https://api.coinw.com",
      method: "POST",
      path: "/api/v1/private",
      command: "getUserTrades",
      symbolBasis: "request-filter-and-public-market",
      timeUnit: null,
      feeCurrency: null,
      orderTypeReliable: false,
    });
    expect(input.credentials).toEqual({ apiKey: API_KEY, secret: SECRET });
    expect(JSON.stringify(result)).not.toContain(API_KEY);
    expect(JSON.stringify(result)).not.toContain(expected);
  });
  it("preserves large IDs, decimal lexemes, order quantities and unverified source time", async () => {
    const result = await readCoinwSourceHistory(request(), harness().deps),
      row = result.records[0];
    expect(row).toMatchObject({
      sourceUnit: "order",
      orderId: "4624385377802383167",
      tradeId: "900719925474099312345",
      orderSize: "0.001200000000000000",
      orderSizeCurrency: "BTC",
      executedAmount: null,
      executedCost: null,
      orderPrice: "82429.080000000000000000",
      orderPriceCurrency: "USDT",
      sourceTimeRaw: "1741772251663",
      timeUnit: null,
      timestamp: null,
      fee: "0E-18",
      feeCurrency: null,
      side: "buy",
      orderTypeRaw: "LIMIT",
    });
    expect(JSON.parse(row.rawJson).meta["a/b~c"]).toBe("1.2300e-19");
    expect(row.jsonNumberPaths).toEqual([
      "/orderId",
      "/tradeId",
      "/time",
      "/meta/a~1b~0c",
    ]);
    expect(result.page).toEqual({
      rawJson: '{"after":"90071992547409939999"}',
      jsonNumberPaths: ["/after"],
    });
    expect(result).toMatchObject({
      ownerId: OWNER,
      sourceUnit: "order",
      normalization: "source-fields-unverified",
      status: "unverified",
      taxImport: false,
      coverage: {
        complete: false,
        hasMore: null,
        timeFilter: "not-applied",
        timeUnit: "unverified",
        retentionDays: null,
      },
    });
    expect(coinwSourceHistoryMatchesRequest(result, request())).toBe(true);
    expect(
      coinwSourceHistoryMatchesRequest(result, {
        ...request(),
        ownerId: OTHER,
      }),
    ).toBe(false);
  });
  it("retains missing and null fields without replacing them with zeros", async () => {
    const row = (
      await readCoinwSourceHistory(
        request(),
        harness([
          MARKET,
          history(['{"orderId":"source-order","fee":null,"side":"OTHER"}']),
        ]).deps,
      )
    ).records[0];
    expect(row).toMatchObject({
      orderSize: null,
      orderPrice: null,
      executedAmount: null,
      fee: null,
      feeCurrency: null,
      sourceTimeRaw: null,
      tradeId: null,
      orderTypeRaw: null,
      side: null,
      sideRaw: "OTHER",
    });
    expect(JSON.parse(row.rawJson)).toEqual({
      orderId: "source-order",
      fee: null,
      side: "OTHER",
    });
  });
  it("preserves numeric decimal lexemes rather than rounded JSON numbers", async () => {
    const row = ROW.replace(
      '"0.001200000000000000"',
      "0.001200000000000000001",
    ).replace('"0E-18"', "0e-18");
    const result = await readCoinwSourceHistory(
      request(),
      harness([MARKET, history([row])]).deps,
    );
    expect(result.records[0].orderSize).toBe("0.001200000000000000001");
    expect(result.records[0].fee).toBe("0e-18");
    expect(result.records[0].jsonNumberPaths).toContain("/size");
  });
  it("shows an empty first page without claiming complete history", async () => {
    const result = await readCoinwSourceHistory(
      request(),
      harness([MARKET, history([])]).deps,
    );
    expect(result.records).toEqual([]);
    expect(result.coverage).toMatchObject({
      recordsReceived: 0,
      recordsReturned: 0,
      atLimit: false,
      complete: false,
      hasMore: null,
    });
  });
  it("accepts 100 distinct orders without following cursor metadata", async () => {
    const rows = Array.from({ length: 100 }, (_, i) =>
      ROW.replace("4624385377802383167", String(1000 + i)),
    );
    const h = harness([MARKET, history(rows)]),
      result = await readCoinwSourceHistory(request(), h.deps);
    expect(result.records).toHaveLength(100);
    expect(result.coverage.atLimit).toBe(true);
    expect(h.fetch).toHaveBeenCalledTimes(2);
  });
  it("accepts disabled but listed spot markets for historical order lookup", async () => {
    const result = await readCoinwSourceHistory(
      request(),
      harness([MARKET.replace('"state":1', '"state":2'), history()]).deps,
    );
    expect(result.market.state).toBe("2");
  });
  it("binds record identities to the app owner and API scope", async () => {
    const a = await readCoinwSourceHistory(request(), harness().deps);
    const h = harness(),
      b = await readCoinwSourceHistory(
        { ...request(), ownerId: OTHER },
        { ...h.deps, authenticatedOwnerId: OTHER },
      );
    expect(a.credentialFingerprint).not.toBe(b.credentialFingerprint);
    expect(a.records[0].sourceId).not.toBe(b.records[0].sourceId);
    const c = await readCoinwSourceHistory(request(), harness().deps);
    expect(a.records[0].sourceId).toBe(c.records[0].sourceId);
  });
});

describe("CoinW safety and bounded requests", () => {
  it.each([
    { startDate: "2026-09-09" },
    { endDate: "2026-09-09" },
    { limit: 1000 },
    { before: "cursor" },
    { after: "cursor" },
    { url: "https://bad.test" },
    { command: "doTrade" },
    { readOnlyConfirmation: false },
    { symbol: "BTC_BTC" },
    { symbol: "BTC/BTC" },
    { symbol: "BTC/USDT?command=doTrade" },
    { credentials: { apiKey: API_KEY, secret: SECRET, password: "wrong" } },
    { credentials: { apiKey: API_KEY, secret: "newline\nsecret" } },
    { credentials: { apiKey: "short", secret: SECRET } },
  ])("rejects unsupported input before quota or network: %j", async (extra) => {
    const h = harness();
    await expect(
      readCoinwSourceHistory({ ...request(), ...extra }, h.deps),
    ).rejects.toMatchObject({ code: "input" });
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.requestBudget).not.toHaveBeenCalled();
  });
  it.each([undefined, "", OTHER])(
    "requires authenticated owner before quota or network",
    async (owner) => {
      const h = harness();
      await expect(
        readCoinwSourceHistory(request(), {
          ...h.deps,
          authenticatedOwnerId: owner!,
        }),
      ).rejects.toMatchObject({ code: "owner" });
      expect(h.fetch).not.toHaveBeenCalled();
      expect(h.requestBudget).not.toHaveBeenCalled();
    },
  );
  it("rejects missing dependencies and invalid clocks without network", async () => {
    await expect(
      readCoinwSourceHistory(request(), undefined!),
    ).rejects.toMatchObject({ code: "owner" });
    const h = harness();
    await expect(
      readCoinwSourceHistory(request(), { ...h.deps, now: () => NaN }),
    ).rejects.toMatchObject({ code: "input" });
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it.each([
    MARKET.replace("BTC_USDT", "ETH_USDT"),
    MARKET.replace('"currencyBase":"BTC"', '"currencyBase":"ETH"'),
    '{"code":"200","data":[]}',
    '{"code":"200","data":{}}',
    '{"code":"500","data":[]}',
  ])(
    "fails unverified market metadata before private request",
    async (market) => {
      const h = harness([market]);
      await expect(
        readCoinwSourceHistory(request(), h.deps),
      ).rejects.toBeInstanceOf(CoinwSourceHistoryReadError);
      expect(h.fetch).toHaveBeenCalledTimes(1);
      expect(h.calls[0].url.searchParams.has("api_key")).toBe(false);
    },
  );
  it.each([
    history([ROW, ROW]),
    history([ROW.replace('"BUY"', '"BUY","symbol":"ETH_USDT"')]),
    history(['{"size":"1"}']),
    history([ROW.replace('"0E-18"', '"unknown"')]),
    '{"code":"200","data":{"list":{}}}',
    '{"code":"200","failed":true,"data":{"list":[]}}',
    '{"code":"200","data":{"list":[{"orderId":"1","__proto__":{"x":1}}]}}',
  ])("rejects malformed or duplicate source rows", async (body) => {
    await expect(
      readCoinwSourceHistory(request(), harness([MARKET, body]).deps),
    ).rejects.toBeInstanceOf(CoinwSourceHistoryReadError);
  });
  it("rejects excess rows instead of truncating silently", async () => {
    await expect(
      readCoinwSourceHistory(
        request(),
        harness([MARKET, history(Array(101).fill(ROW))]).deps,
      ),
    ).rejects.toMatchObject({ code: "size" });
  });
  it.each([
    API_KEY,
    SECRET,
    encodeURIComponent(API_KEY),
    "https://api.coinw.com/api/v1/private?api_key=" + API_KEY,
  ])("rejects credential echo in raw values", async (secret) => {
    const row = ROW.replace(
      '"meta":',
      '"leak":' + JSON.stringify(secret) + ',"meta":',
    );
    await expect(
      readCoinwSourceHistory(request(), harness([MARKET, history([row])]).deps),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it.each(["api_key", "secret", "signature", "authorization", "access_token"])(
    "rejects sensitive raw keys: %s",
    async (key) => {
      const row = ROW.replace(
        '"meta":',
        JSON.stringify(key) + ':"unexpected","meta":',
      );
      await expect(
        readCoinwSourceHistory(
          request(),
          harness([MARKET, history([row])]).deps,
        ),
      ).rejects.toMatchObject({ code: "invalid" });
    },
  );
  it.each([0, 1])(
    "honors quota before each fixed request: %i",
    async (allowed) => {
      const h = harness();
      let count = 0;
      await expect(
        readCoinwSourceHistory(request(), {
          ...h.deps,
          requestBudget: async () => ({
            ok: count++ < allowed,
            reset: NOW + 1000,
          }),
        }),
      ).rejects.toMatchObject({ code: "limit", retryAt: NOW + 1000 });
      expect(h.fetch).toHaveBeenCalledTimes(allowed);
    },
  );
  it.each([401, 403, 429, 500, 302])(
    "handles HTTP %i without response text or URL disclosure",
    async (status) => {
      const h = harness([MARKET, new Response(SECRET, { status })]);
      const error = await readCoinwSourceHistory(request(), h.deps).catch(
        (e) => e,
      );
      expect(error).toBeInstanceOf(CoinwSourceHistoryReadError);
      expect(String(error)).not.toContain(SECRET);
      expect(error.cause).toBeUndefined();
      expect(h.fetch).toHaveBeenCalledTimes(2);
    },
  );
  it("rejects a redirected or foreign response URL", async () => {
    const response = new Response(MARKET);
    Object.defineProperty(response, "url", { value: "https://bad.test/leak" });
    await expect(
      readCoinwSourceHistory(request(), harness([response]).deps),
    ).rejects.toMatchObject({ code: "unavailable" });
  });
  it("bounds declared and streamed provider bytes", async () => {
    await expect(
      readCoinwSourceHistory(
        request(),
        harness([
          new Response("{}", { headers: { "content-length": "1000001" } }),
        ]).deps,
      ),
    ).rejects.toMatchObject({ code: "size" });
    await expect(
      readCoinwSourceHistory(
        request(),
        harness([MARKET, new Response("x".repeat(1_000_001))]).deps,
      ),
    ).rejects.toMatchObject({ code: "size" });
  });
  it("bounds hanging transport, body and request-budget promises", async () => {
    vi.useFakeTimers();
    for (const mode of ["transport", "body", "budget"]) {
      const h = harness();
      const pending = readCoinwSourceHistory(request(), {
        ...h.deps,
        ...(mode === "transport"
          ? { fetch: vi.fn(() => new Promise<Response>(() => {})) }
          : {}),
        ...(mode === "body"
          ? { fetch: vi.fn(async () => new Response(new ReadableStream())) }
          : {}),
        ...(mode === "budget"
          ? {
              requestBudget: vi.fn(
                () => new Promise<{ ok: boolean }>(() => {}),
              ),
            }
          : {}),
      });
      const check = expect(pending).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(10_001);
      await check;
    }
  });
  it("honors pre-abort and does not echo transport errors containing a signed URL", async () => {
    const h = harness(),
      controller = new AbortController();
    controller.abort();
    await expect(
      readCoinwSourceHistory(request(), {
        ...h.deps,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(h.fetch).not.toHaveBeenCalled();
    const failing = harness();
    failing.fetch.mockImplementation(async (url) => {
      throw new Error(String(url) + SECRET);
    });
    const error = await readCoinwSourceHistory(request(), failing.deps).catch(
      (e) => e,
    );
    expect(String(error)).not.toContain("api.coinw.com");
    expect(String(error)).not.toContain(SECRET);
  });
  it.each(["success", "market-failure", "owner-failure"])(
    "clears owned credential copies on %s",
    async (mode) => {
      const original = coinwSourceHistoryRequestSchema.safeParse.bind(
        coinwSourceHistoryRequestSchema,
      );
      let owned: CoinwSourceHistoryRequest["credentials"] | undefined;
      vi.spyOn(coinwSourceHistoryRequestSchema, "safeParse").mockImplementation(
        (...args) => {
          const parsed = original(...args);
          if (parsed.success) owned = parsed.data.credentials;
          return parsed;
        },
      );
      const input = request(),
        h = harness(
          mode === "market-failure" ? ['{"code":"200","data":[]}'] : undefined,
        );
      await readCoinwSourceHistory(input, {
        ...h.deps,
        authenticatedOwnerId: mode === "owner-failure" ? OTHER : OWNER,
      }).catch(() => undefined);
      expect(owned).toEqual({ apiKey: "", secret: "" });
      expect(input.credentials).toEqual({ apiKey: API_KEY, secret: SECRET });
    },
  );
  it("uses native HTTPS instead of patched global fetch in production", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        throw new Error("Next global fetch must not receive signed URLs");
      }),
    );
    const bodies = [MARKET, history()];
    native.request.mockImplementation((_url, _init, callback) => {
      const response = Object.assign(
        Readable.from([Buffer.from(bodies.shift()!)]),
        { statusCode: 200, headers: { "content-type": "application/json" } },
      );
      queueMicrotask(() => callback(response));
      return { on: vi.fn(), end: vi.fn() };
    });
    const result = await readCoinwSourceHistory(request(), {
      authenticatedOwnerId: OWNER,
      now: () => NOW,
      requestBudget: async () => ({ ok: true }),
    });
    expect(result.records).toHaveLength(1);
    expect(native.request).toHaveBeenCalledTimes(2);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe("CoinW source export boundaries", () => {
  it("exports exact source values as spreadsheet text and preserves unknown units", async () => {
    const result = await readCoinwSourceHistory(request(), harness().deps);
    const csv = coinwSourceHistoryCsv(result);
    expect(csv).toContain("'4624385377802383167");
    expect(csv).toContain("'0E-18");
    expect(coinwSourceHistoryJson(result)).toContain("1.2300e-19");
    expect(csv).toContain("source_time_raw");
    expect(csv).not.toContain(API_KEY);
  });
  it("rejects changed symbols, amounts, timestamps, metadata and completion claims", async () => {
    const result = await readCoinwSourceHistory(request(), harness().deps);
    for (const mutate of [
      (x: typeof result) => {
        x.scope.symbol = "ETH/USDT";
      },
      (x: typeof result) => {
        x.records[0].orderSize = "999";
      },
      (x: typeof result) => {
        x.records[0].sourceTimeRaw = "999";
      },
      (x: typeof result) => {
        x.market.base = "ETH";
      },
      (x: typeof result) => {
        x.coverage.recordsReceived = 2;
      },
      (x: typeof result) => {
        x.records[0].jsonNumberPaths.push("/missing");
      },
      (x: typeof result) => {
        x.records[0].rawJson = x.records[0].rawJson.replace(
          '"1.2300e-19"',
          "1.2300e-19",
        );
      },
    ]) {
      const copy = structuredClone(result);
      mutate(copy);
      expect(coinwSourceHistoryResultSchema.safeParse(copy).success).toBe(
        false,
      );
    }
    expect(
      coinwSourceHistoryResultSchema.safeParse({ ...result, taxImport: true })
        .success,
    ).toBe(false);
    expect(
      coinwSourceHistoryResultSchema.safeParse({
        ...result,
        coverage: { ...result.coverage, complete: true },
      }).success,
    ).toBe(false);
  });
});
