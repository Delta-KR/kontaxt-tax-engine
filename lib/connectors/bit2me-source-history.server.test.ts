import { createHash, createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const native = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("./https-source-transport.server", () => ({
  fetchSourceHttps: native.fetch,
  HttpsSourceTransportError: class extends Error {},
}));
import {
  readBit2meSourceHistory,
  Bit2meSourceHistoryReadError,
} from "./bit2me-source-history.server";
import {
  bit2meSourceHistoryRequestSchema,
  bit2meSourceHistoryResultSchema,
  bit2meSourceHistoryTimeRange,
  bit2meSourceTimestamp,
  bit2meSourceHistoryMatchesRequest,
  bit2meSourceHistoryJson,
  bit2meSourceHistoryCsv,
  type Bit2meSourceHistoryRequest,
} from "./bit2me-source-history";
const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const NOW = Date.parse("2026-09-10T09:00:00Z"),
  API_KEY = "synthetic-key+/%=a",
  SECRET = "synthetic-secret&value";
const ID = "4278a86a-53e7-4997-9102-01646ae8954a";
function request(): Bit2meSourceHistoryRequest {
  return {
    ownerId: OWNER,
    exchangeSlug: "bit2me",
    symbol: "BTC/EUR",
    startDate: "2026-09-08",
    endDate: "2026-09-09",
    credentials: { apiKey: API_KEY, secret: SECRET },
    readOnlyConfirmation: true,
  };
}
const ROW =
  '{"id":"4278a86a-53e7-4997-9102-01646ae8954a","orderId":"536ee1dc-528a-419e-9c00-5e04c010658d","symbol":"BTC/EUR","side":"buy","orderType":"limit","price":65000.500000000000000,"priceCurrency":"EUR","amount":"0.35000000000000001","amountCurrency":"BTC","cost":22750.175000000000001,"costEuro":22750.175,"feeAmount":0.075008700000000001,"feeCurrency":"B2M","feePercentage":0.30000,"createdAt":"2026-09-08T08:58:47.727123Z","isMaker":true,"clientOrderId":null,"meta":{"a/b~c":90071992547409939999}}';
const history = (rows = [ROW], count: string | number | null = rows.length) =>
  "{" +
  (count === null ? "" : '"count":' + count + ",") +
  '"data":[' +
  rows.join(",") +
  "]}";
function changed(field: string, value: unknown) {
  const row = JSON.parse(ROW);
  if (value === undefined) delete row[field];
  else row[field] = value;
  return JSON.stringify(row);
}
function harness(body: string | Response | Error = history()) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    calls.push({
      url: new URL(String(url)),
      init: {
        ...init,
        headers: { ...Object.fromEntries(new Headers(init?.headers)) },
      },
    });
    if (body instanceof Error) throw body;
    return typeof body === "string" ? new Response(body) : body;
  });
  const requestBudget = vi.fn(async () => ({ ok: true }));
  return {
    calls,
    fetch,
    requestBudget,
    deps: { authenticatedOwnerId: OWNER, fetch, requestBudget, now: () => NOW },
  };
}
beforeEach(() => native.fetch.mockReset());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
describe("Bit2Me personal executed source history", () => {
  it("signs the exact encoded GET query using the independent Python official-contract vector", async () => {
    const h = harness(),
      r = await readBit2meSourceHistory(request(), h.deps),
      call = h.calls[0],
      headers = new Headers(call.init.headers);
    expect(h.calls).toHaveLength(1);
    expect(h.requestBudget.mock.calls).toEqual([["bit2me"]]);
    expect(call.url.href).toBe(
      "https://gateway.bit2me.com/v1/trading/trade?symbol=BTC%2FEUR&limit=50&offset=0&startTime=2026-09-07T15%3A00%3A00.000Z&endTime=2026-09-09T14%3A59%3A59.999Z",
    );
    expect(headers.get("x-api-key")).toBe(API_KEY);
    expect(headers.get("x-nonce")).toBe(String(NOW));
    // Independent Python hashlib+hmac vector against pinned a9ebe33/b3c6df6 auth sources.
    expect(headers.get("api-signature")).toBe(
      "f7oyvu7gGbzEVQrYU76bJICEhEu/4hVzPycqjDgoPXU1vrvPnH/qsK179+j08NGgaWL71PGoYAed21xVz4uqew==",
    );
    expect(call.init).toMatchObject({
      method: "GET",
      redirect: "error",
      cache: "no-store",
    });
    expect(call.init.body).toBeUndefined();
    expect(call.url.searchParams.has("sort")).toBe(false);
    expect(call.url.searchParams.has("direction")).toBe(false);
    expect(r.source).toMatchObject({
      startTime: 1788793200000,
      endTime: 1788965999999,
      queryTimeUnit: "ISO8601",
      timeBasis: "trade-created-at",
    });
  });
  it("monotonically increments same-clock nonces and signs each exact transmitted value", async () => {
    const a = harness(),
      b = harness();
    await readBit2meSourceHistory(request(), a.deps);
    await readBit2meSourceHistory(request(), b.deps);
    const ah = new Headers(a.calls[0].init.headers),
      bh = new Headers(b.calls[0].init.headers);
    expect(Number(bh.get("x-nonce"))).toBe(Number(ah.get("x-nonce")) + 1);
    for (const h of [a, b]) {
      const c = h.calls[0],
        headers = new Headers(c.init.headers),
        message = `${headers.get("x-nonce")}:${c.url.pathname}${c.url.search}`;
      expect(headers.get("api-signature")).toBe(
        createHmac("sha512", SECRET)
          .update(createHash("sha256").update(message).digest())
          .digest("base64"),
      );
    }
  });
  it("preserves UUIDs, exact numeric lexical tokens and native currencies without deriving monetary values", async () => {
    const r = await readBit2meSourceHistory(request(), harness().deps),
      x = r.records[0];
    expect(x).toMatchObject({
      tradeId: ID,
      price: "65000.500000000000000",
      amount: "0.35000000000000001",
      priceCurrency: "EUR",
      amountCurrency: "BTC",
      cost: "22750.175000000000001",
      costCurrency: "EUR",
      costCurrencyBasis: "documented-quote-currency",
      fee: "0.075008700000000001",
      feeCurrency: "B2M",
      sourceTimeRaw: "2026-09-08T08:58:47.727123Z",
      timestamp: Date.parse("2026-09-08T08:58:47.727Z"),
      isMaker: true,
    });
    expect(JSON.parse(x.rawJson).meta["a/b~c"]).toBe("90071992547409939999");
    expect(x.jsonNumberPaths).toContain("/meta/a~1b~0c");
    expect(x.jsonNumberPaths).toContain("/cost");
    expect(x.jsonNumberPaths).not.toContain("/amount");
    expect(r.status).toBe("unverified");
    expect(r.taxImport).toBe(false);
    expect(r.coverage.complete).toBe(false);
  });
  it("does not supply fields omitted by the provider or replace missing time with now", async () => {
    const r = await readBit2meSourceHistory(
      request(),
      harness(history([JSON.stringify({ id: ID, symbol: "BTC/EUR" })])).deps,
    );
    expect(r.records[0]).toMatchObject({
      orderId: null,
      side: null,
      orderTypeRaw: null,
      clientOrderId: null,
      sourceTimeRaw: null,
      timestamp: null,
      price: null,
      priceCurrency: null,
      amount: null,
      amountCurrency: null,
      cost: null,
      costCurrency: null,
      fee: null,
      feeCurrency: null,
      isMaker: null,
    });
    expect(r.coverage.recordsUnknownTime).toBe(1);
  });
  it("preserves independently supplied amount/price/fee currencies and never guesses missing fee currency", async () => {
    const row = JSON.parse(ROW);
    row.amountCurrency = "EUR";
    row.priceCurrency = "BTC";
    delete row.feeCurrency;
    const r = await readBit2meSourceHistory(
      request(),
      harness(history([JSON.stringify(row)])).deps,
    );
    expect(r.records[0]).toMatchObject({
      amountCurrency: "EUR",
      priceCurrency: "BTC",
      feeCurrency: null,
    });
  });
  it("uses supplied cost only, not price times amount", async () => {
    const r = await readBit2meSourceHistory(
      request(),
      harness(history([changed("cost", undefined)])).deps,
    );
    expect(r.records[0].cost).toBeNull();
    expect(r.records[0].costCurrency).toBeNull();
  });
  it("accepts explicit zero and maker false without replacing their meanings", async () => {
    const row = JSON.parse(ROW);
    Object.assign(row, {
      price: 0,
      amount: 0,
      cost: 0,
      feeAmount: 0,
      isMaker: false,
    });
    const r = await readBit2meSourceHistory(
      request(),
      harness(history([JSON.stringify(row)])).deps,
    );
    expect(r.records[0]).toMatchObject({
      price: "0",
      amount: "0",
      cost: "0",
      fee: "0",
      isMaker: false,
    });
  });
  it("accepts an empty bounded response without claiming complete history", async () => {
    const r = await readBit2meSourceHistory(
      request(),
      harness(history([])).deps,
    );
    expect(r.records).toEqual([]);
    expect(r.coverage).toMatchObject({
      recordsReceived: 0,
      recordsReturned: 0,
      reportedCount: "0",
      hasMore: false,
      truncated: false,
      complete: false,
    });
  });
  it("filters known times locally and reports outside/unknown counts separately", async () => {
    const rows = [
      changed("createdAt", "2026-09-07T14:59:59.999Z"),
      changed("createdAt", "2026-09-09T15:00:00Z"),
      changed("createdAt", undefined),
    ].map((r, i) => r.replace(ID, `4278a86a-53e7-4997-9102-01646ae8954${i}`));
    const r = await readBit2meSourceHistory(
      request(),
      harness(history(rows)).deps,
    );
    expect(r.records).toHaveLength(1);
    expect(r.coverage).toMatchObject({
      recordsReceived: 3,
      recordsReturned: 1,
      recordsOutsideRange: 2,
      recordsUnknownTime: 1,
    });
  });
  it("includes exact lower/upper instants and timezone offsets without changing raw text", async () => {
    const rows = [
      changed("createdAt", "2026-09-08T00:00:00+09:00"),
      changed("createdAt", "2026-09-09T23:59:59.999999+09:00"),
    ].map((r, i) => r.replace(ID, `4278a86a-53e7-4997-9102-01646ae8954${i}`));
    const r = await readBit2meSourceHistory(
      request(),
      harness(history(rows)).deps,
    );
    expect(r.records).toHaveLength(2);
    expect(r.coverage.recordsOutsideRange).toBe(0);
  });
  it("keeps a lossless large count and marks the first page partial", async () => {
    const r = await readBit2meSourceHistory(
      request(),
      harness(history([ROW], "90071992547409939999")).deps,
    );
    expect(r.coverage).toMatchObject({
      reportedCount: "90071992547409939999",
      hasMore: true,
      truncated: true,
      complete: false,
    });
  });
  it("does not paginate a full page when count is absent", async () => {
    const rows = Array.from({ length: 50 }, (_, i) =>
      ROW.replace(ID, `4278a86a-53e7-4997-9102-${String(i).padStart(12, "0")}`),
    );
    const h = harness(history(rows, null));
    const r = await readBit2meSourceHistory(request(), h.deps);
    expect(r.records).toHaveLength(50);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(r.coverage).toMatchObject({
      reportedCount: null,
      hasMore: null,
      truncated: true,
    });
  });
  it("rejects a provider ignoring the limit instead of silently truncating", async () => {
    const rows = Array.from({ length: 51 }, (_, i) =>
      ROW.replace(ID, `4278a86a-53e7-4997-9102-${String(i).padStart(12, "0")}`),
    );
    await expect(
      readBit2meSourceHistory(request(), harness(history(rows)).deps),
    ).rejects.toMatchObject({ code: "size" });
  });
  it.each(["0", "-1", "1.2", "1e5", '"Infinity"'])(
    "rejects malformed or inconsistent response count %s",
    async (count) => {
      await expect(
        readBit2meSourceHistory(request(), harness(history([ROW], count)).deps),
      ).rejects.toMatchObject({ code: "invalid" });
    },
  );
  it.each([
    "2026-02-30T08:00:00Z",
    "2026-09-08T25:00:00Z",
    "2026-09-08T08:00:00",
    "1788825600000",
    "bad",
    "2026-09-08T08:00:00+25:00",
  ])("rejects invalid or ambiguous source time %s", async (time) => {
    expect(bit2meSourceTimestamp(time)).toBeNull();
    await expect(
      readBit2meSourceHistory(
        request(),
        harness(history([changed("createdAt", time)])).deps,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it.each([
    ["id", "not-uuid"],
    ["orderId", "90071992547409939999"],
    ["side", "BUY"],
    ["isMaker", "true"],
    ["amount", "bad"],
    ["price", true],
    ["feeAmount", {}],
  ])("rejects malformed supplied %s", async (field, value) => {
    await expect(
      readBit2meSourceHistory(
        request(),
        harness(history([changed(String(field), value)])).deps,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("rejects foreign-symbol rows even outside the selected dates", async () => {
    const row = JSON.parse(ROW);
    row.symbol = "ETH/EUR";
    row.createdAt = "2020-01-01T00:00:00Z";
    await expect(
      readBit2meSourceHistory(
        request(),
        harness(history([JSON.stringify(row)])).deps,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("rejects duplicated case-insensitive UUID identity even outside selected dates", async () => {
    await expect(
      readBit2meSourceHistory(
        request(),
        harness(
          history([
            ROW,
            changed("createdAt", "2020-01-01T00:00:00Z").replace(
              ID,
              ID.toUpperCase(),
            ),
          ]),
        ).deps,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it.each([undefined, OTHER, "bad"])(
    "binds authenticated owner before any network or budget for %s",
    async (owner) => {
      const h = harness();
      await expect(
        readBit2meSourceHistory(request(), {
          ...h.deps,
          authenticatedOwnerId: owner as string,
        }),
      ).rejects.toMatchObject({ code: "owner" });
      expect(h.fetch).not.toHaveBeenCalled();
      expect(h.requestBudget).not.toHaveBeenCalled();
    },
  );
  it("changes source fingerprint and identity across owners/keys but not query dates", async () => {
    const a = await readBit2meSourceHistory(request(), harness().deps),
      b = await readBit2meSourceHistory(
        { ...request(), ownerId: OTHER },
        { ...harness().deps, authenticatedOwnerId: OTHER },
      ),
      c = await readBit2meSourceHistory(
        {
          ...request(),
          credentials: { apiKey: "another-synthetic-key", secret: SECRET },
        },
        harness().deps,
      ),
      d = await readBit2meSourceHistory(
        { ...request(), startDate: "2026-09-07" },
        harness().deps,
      );
    expect(a.credentialFingerprint).not.toBe(b.credentialFingerprint);
    expect(a.records[0].sourceId).not.toBe(b.records[0].sourceId);
    expect(a.records[0].sourceId).not.toBe(c.records[0].sourceId);
    expect(a.records[0].sourceId).toBe(d.records[0].sourceId);
  });
  it.each([
    ["symbol", "https://evil.test"],
    ["symbol", "BTC/EUR?limit=500"],
    ["symbol", "BTC/BTC"],
    ["symbol", "btc/eur"],
    ["exchangeSlug", "binance"],
    ["startDate", "2026-08-01"],
    ["endDate", "2026-09-10"],
    ["startDate", "2026-09-10"],
    ["startDate", "2026-02-30"],
    ["readOnlyConfirmation", false],
    ["url", "https://evil.test"],
  ])(
    "rejects unsafe/invalid request %s=%s without I/O",
    async (field, value) => {
      const h = harness();
      await expect(
        readBit2meSourceHistory({ ...request(), [field]: value }, h.deps),
      ).rejects.toMatchObject({ code: "input" });
      expect(h.fetch).not.toHaveBeenCalled();
    },
  );
  it("accepts 31 complete KST days and no invented earliest retention cutoff", () => {
    expect(
      bit2meSourceHistoryTimeRange(
        { ...request(), startDate: "2026-08-10", endDate: "2026-09-09" },
        NOW,
      ),
    ).not.toBeNull();
    expect(
      bit2meSourceHistoryTimeRange(
        { ...request(), startDate: "2026-08-09", endDate: "2026-09-09" },
        NOW,
      ),
    ).toBeNull();
    expect(
      bit2meSourceHistoryTimeRange(
        { ...request(), startDate: "2015-01-01", endDate: "2015-01-02" },
        NOW,
      ),
    ).not.toBeNull();
  });
  it.each(["bad\nheader", "x", "has spaces"])(
    "rejects malformed credentials %s",
    async (apiKey) => {
      const h = harness();
      await expect(
        readBit2meSourceHistory(
          { ...request(), credentials: { apiKey, secret: SECRET } },
          h.deps,
        ),
      ).rejects.toMatchObject({ code: "input" });
      expect(h.fetch).not.toHaveBeenCalled();
    },
  );
  it("rejects extra session/private credential fields", () => {
    expect(
      bit2meSourceHistoryRequestSchema.safeParse({
        ...request(),
        credentials: {
          apiKey: API_KEY,
          secret: SECRET,
          sessionToken: "synthetic-session",
        },
      }).success,
    ).toBe(false);
  });
  it("does not fetch when rate budget denies the one private call", async () => {
    const h = harness();
    await expect(
      readBit2meSourceHistory(request(), {
        ...h.deps,
        requestBudget: async () => ({ ok: false, reset: NOW + 1000 }),
      }),
    ).rejects.toMatchObject({ code: "limit", retryAt: NOW + 1000 });
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it.each([
    [401, "credentials"],
    [403, "credentials"],
    [429, "limit"],
    [500, "unavailable"],
    [302, "unavailable"],
  ])(
    "sanitizes HTTP%s without returning provider text",
    async (status, code) => {
      const h = harness(new Response(SECRET, { status: Number(status) }));
      await expect(
        readBit2meSourceHistory(request(), h.deps),
      ).rejects.toMatchObject({ code });
    },
  );
  it("uses native HTTPS instead of global fetch in production", async () => {
    native.fetch.mockResolvedValue(new Response(history()));
    const globalFetch = vi.fn();
    vi.stubGlobal("fetch", globalFetch);
    const h = harness();
    await readBit2meSourceHistory(request(), {
      authenticatedOwnerId: OWNER,
      now: () => NOW,
      requestBudget: h.requestBudget,
    });
    expect(native.fetch).toHaveBeenCalledOnce();
    expect(globalFetch).not.toHaveBeenCalled();
  });
  it("clears retained request header objects after success and failure", async () => {
    for (const throws of [false, true]) {
      let retained: RequestInit | undefined;
      const h = harness();
      const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
        retained = init;
        if (throws) throw Error(SECRET);
        return new Response(history());
      });
      try {
        await readBit2meSourceHistory(request(), { ...h.deps, fetch });
      } catch (error) {
        expect(error).toBeInstanceOf(Bit2meSourceHistoryReadError);
      }
      expect(Object.values(retained!.headers!)).toEqual(["", "", "", ""]);
    }
  });
  it("does not mutate caller-owned request credentials", async () => {
    const q = request();
    await readBit2meSourceHistory(q, harness().deps);
    expect(q.credentials).toEqual({ apiKey: API_KEY, secret: SECRET });
  });
  it.each([SECRET, API_KEY, encodeURIComponent(SECRET)])(
    "rejects reflected synthetic credentials in response",
    async (secret) => {
      await expect(
        readBit2meSourceHistory(
          request(),
          harness(history([changed("clientOrderId", secret)])).deps,
        ),
      ).rejects.toMatchObject({ code: "invalid" });
    },
  );
  it.each([
    "secret",
    "apiKey",
    "api_key",
    "authorization",
    "cookie",
    "access_token",
    "private-key",
    "signature",
  ])("rejects private field %s in nested raw evidence", async (key) => {
    await expect(
      readBit2meSourceHistory(
        request(),
        harness(history([changed("meta", { [key]: "different-token" })])).deps,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("rejects decoded/escaped credential reflection and prototype keys", async () => {
    const escaped = SECRET.replace("s", "\\u0073");
    await expect(
      readBit2meSourceHistory(
        request(),
        harness(
          history([
            ROW.replace('"clientOrderId":null', `"clientOrderId":"${escaped}"`),
          ]),
        ).deps,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      readBit2meSourceHistory(
        request(),
        harness('{"count":0,"data":[],"__proto__":{}}').deps,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it.each([
    "[]",
    '{"data":{}}',
    '{"count":1,"data":[null]}',
    '{"count":0,"data":[],"success":false}',
    '{"count":0,"data":[],"error":"denied"}',
  ])("rejects noncontract envelope %s", async (body) => {
    await expect(
      readBit2meSourceHistory(request(), harness(body).deps),
    ).rejects.toBeInstanceOf(Bit2meSourceHistoryReadError);
  });
  it("sanitizes thrown errors that include request URLs or synthetic keys", async () => {
    let error: unknown;
    try {
      await readBit2meSourceHistory(
        request(),
        harness(
          new Error(
            `https://gateway.bit2me.com/?key=${API_KEY}&secret=${SECRET}`,
          ),
        ).deps,
      );
    } catch (e) {
      error = e;
    }
    expect(error).toMatchObject({ code: "unavailable" });
    expect(String(error)).not.toContain(API_KEY);
    expect(String(error)).not.toContain(SECRET);
    expect((error as Error).cause).toBeUndefined();
  });
  it.each([
    ["content-length", "1000001"],
    ["content-length", "not-number"],
  ])("rejects oversized/malformed declared bytes %s:%s", async (key, value) => {
    await expect(
      readBit2meSourceHistory(
        request(),
        harness(new Response(history(), { headers: { [key]: value } })).deps,
      ),
    ).rejects.toMatchObject({ code: "size" });
  });
  it("rejects actual streaming bytes over the response limit", async () => {
    await expect(
      readBit2meSourceHistory(request(), harness(" ".repeat(1_000_001)).deps),
    ).rejects.toMatchObject({ code: "size" });
  });
  it("rejects oversized individual raw objects", async () => {
    const row = JSON.parse(ROW);
    row.meta = Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => [`field${i}`, "x".repeat(10_000)]),
    );
    await expect(
      readBit2meSourceHistory(
        request(),
        harness(history([JSON.stringify(row)])).deps,
      ),
    ).rejects.toMatchObject({ code: "size" });
  });
  it("rejects oversized final evidence output", async () => {
    const rows = Array.from({ length: 50 }, (_, i) => {
      const r = JSON.parse(ROW);
      r.id = `4278a86a-53e7-4997-9102-${String(i).padStart(12, "0")}`;
      r.meta = { numeric: Array.from({ length: 1900 }, () => 0) };
      return JSON.stringify(r);
    });
    const body = history(rows);
    expect(new TextEncoder().encode(body).byteLength).toBeLessThan(1_000_000);
    const rejected = await readBit2meSourceHistory(
      request(),
      harness(body).deps,
    ).then(
      () => false,
      (error) => error instanceof Bit2meSourceHistoryReadError,
    );
    expect(rejected).toBe(true);
  });
  it("rejects excessive nested evidence depth", async () => {
    let meta: unknown = "leaf";
    for (let i = 0; i < 15; i++) meta = { child: meta };
    await expect(
      readBit2meSourceHistory(
        request(),
        harness(history([changed("meta", meta)])).deps,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("honors cancellation before the budget and transport", async () => {
    const h = harness(),
      c = new AbortController();
    c.abort();
    await expect(
      readBit2meSourceHistory(request(), { ...h.deps, signal: c.signal }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it("bounds hung rate limits and transport calls", async () => {
    vi.useFakeTimers();
    for (const stage of ["budget", "fetch"]) {
      const h = harness(),
        never = () => new Promise<never>(() => {});
      const promise = readBit2meSourceHistory(request(), {
        ...h.deps,
        ...(stage === "budget" ? { requestBudget: never } : { fetch: never }),
      });
      const assertion = expect(promise).rejects.toMatchObject({
        code: "timeout",
      });
      await vi.advanceTimersByTimeAsync(8_001);
      await assertion;
    }
  });
  it("bounds stalled response streams", async () => {
    vi.useFakeTimers();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"data":['));
      },
    });
    const promise = readBit2meSourceHistory(
        request(),
        harness(new Response(stream)).deps,
      ),
      assertion = expect(promise).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(8_001);
    await assertion;
  });
  it("rejects clock jumps across the total operation deadline", async () => {
    const h = harness();
    let time = NOW;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      time = NOW + 30_001;
      return new Response(history());
    });
    await expect(
      readBit2meSourceHistory(request(), { ...h.deps, fetch, now: () => time }),
    ).rejects.toMatchObject({ code: "timeout" });
  });
  it("validates export scope, raw parity, counts, timestamp and monetary fields", async () => {
    const r = await readBit2meSourceHistory(request(), harness().deps);
    expect(bit2meSourceHistoryMatchesRequest(r, request())).toBe(true);
    expect(
      bit2meSourceHistoryMatchesRequest(r, { ...request(), ownerId: OTHER }),
    ).toBe(false);
    expect(
      bit2meSourceHistoryMatchesRequest(r, {
        ...request(),
        startDate: "2026-09-07",
      }),
    ).toBe(false);
    const corruptions = [
      { ...r, scope: { ...r.scope, symbol: "ETH/EUR" } },
      { ...r, source: { ...r.source, startTime: 0 } },
      { ...r, coverage: { ...r.coverage, recordsReceived: 0 } },
      { ...r, coverage: { ...r.coverage, recordsUnknownTime: 1 } },
      { ...r, records: [{ ...r.records[0], fee: "0" }] },
      { ...r, records: [{ ...r.records[0], costCurrency: "USD" }] },
      { ...r, records: [{ ...r.records[0], timestamp: NOW }] },
      { ...r, records: [{ ...r.records[0], tradeId: "bad" }] },
      {
        ...r,
        records: [{ ...r.records[0], jsonNumberPaths: ["/no-such-path"] }],
      },
    ];
    for (const bad of corruptions) {
      expect(bit2meSourceHistoryResultSchema.safeParse(bad).success).toBe(
        false,
      );
      expect(() => bit2meSourceHistoryJson(bad as typeof r)).toThrow();
      expect(() => bit2meSourceHistoryCsv(bad as typeof r)).toThrow();
    }
  });
  it("exports exact source data with formula-safe CSV and no synthetic credentials", async () => {
    const r = await readBit2meSourceHistory(
        request(),
        harness(history([changed("clientOrderId", "=1+1")])).deps,
      ),
      json = bit2meSourceHistoryJson(r),
      csv = bit2meSourceHistoryCsv(r);
    expect(csv).toContain('"\'=1+1"');
    expect(csv).toContain('"\'0.35000000000000001"');
    expect(json).toContain("documented-quote-currency");
    for (const output of [json, csv]) {
      expect(output).not.toContain(API_KEY);
      expect(output).not.toContain(SECRET);
    }
    expect(csv).toContain('"tax_import","false"');
  });
});
