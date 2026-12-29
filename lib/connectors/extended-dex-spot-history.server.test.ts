import { describe, expect, it, vi } from "vitest";
import {
  extendedDexSpotHistoryRequestSchema,
  extendedDexSpotHistoryResultSchema,
  extendedDexSpotHistoryTimeRange,
  extendedDexSpotHistoryJson,
  extendedDexSpotHistoryCsv,
  type ExtendedDexSpotHistoryRequest,
} from "./extended-dex-spot-history";
import {
  readExtendedDexSpotHistoryRaw,
  ExtendedDexSpotHistoryReadError,
} from "./extended-dex-spot-history.server";
const NOW = Date.parse("2026-09-10T09:00:00Z"),
  TIME = Date.parse("2026-09-09T03:12:34Z");
const MARKET = `{"status":"OK","data":[{"name":"BTCSPOT-USD","type":"SPOT","assetName":"BTCSPOT","collateralAssetName":"USD","active":true,"status":"ACTIVE","assetPrecision":8}]}`;
let sequence = 0;
function request(): ExtendedDexSpotHistoryRequest {
  return {
    ownerId: "11111111-1111-4111-8111-111111111111",
    exchangeSlug: "extended",
    symbol: "BTCSPOT/USD",
    startDate: "2026-09-09",
    endDate: "2026-09-09",
    readOnlyConfirmation: true,
    nativeMarket: "BTCSPOT-USD",
    credentials: { apiKey: `fixture-api-key-${++sequence}` },
  };
}
const ROW = `{"id":9007199254740993123,"orderId":"9007199254740993124","accountId":9007199254740993999,"createdTime":${TIME},"market":"BTCSPOT-USD","side":"BUY","tradeType":"TRADE","price":5000.1234567890123456789,"qty":0.0000000000000000123,"value":"0.0000000000000615","fee":"0.2","isTaker":true,"meta":{"a/b~c":1.2300e-19}}`;
const envelope = (rows: string[], cursor: string | null | undefined = null) =>
  `{"status":"OK","data":[${rows.join(",")}],"pagination":{${cursor === undefined ? "" : `"cursor":${JSON.stringify(cursor)}`}}}`;
function harness(bodies: (string | Response)[]) {
  const calls: { url: URL; init: RequestInit; headers: Headers }[] = [],
    liveHeaders: Record<string, string>[] = [];
  const fetchMock = vi.fn(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: new URL(String(url)),
        init: { ...init },
        headers: new Headers(init?.headers),
      });
      liveHeaders.push(init!.headers as Record<string, string>);
      const next = bodies.shift();
      if (next === undefined) throw new Error("Unexpected request");
      return typeof next === "string" ? new Response(next) : next;
    },
  );
  const requestBudget = vi.fn(async () => ({ ok: true }));
  return {
    calls,
    liveHeaders,
    fetchMock,
    requestBudget,
    dependencies: {
      fetch: fetchMock as typeof fetch,
      requestBudget,
      now: () => NOW,
    },
  };
}
function historyHarness(body: string | Response = envelope([ROW])) {
  return harness([MARKET, body]);
}
const read = readExtendedDexSpotHistoryRaw;
const idReplace = (raw: string, id: string) =>
  raw.replace("9007199254740993123", id);
const timeReplace = (raw: string, time: number) =>
  raw.replace(/"createdTime":\d+/, `"createdTime":${time}`);
describe("Extended source evidence", () => {
  it("preserves source numeric tokens, IDs and raw pointers without tax readiness", async () => {
    const input = request(),
      h = historyHarness(),
      result = await read(input, h.dependencies);
    expect(extendedDexSpotHistoryResultSchema.safeParse(result).success).toBe(
      true,
    );
    expect(result).toMatchObject({
      ownerId: input.ownerId,
      adapterId: "native:extended",
      adapterVersion: "2026-09-09.1",
      sourceUnit: "execution",
      timeBasis: "trade-executed",
      coverage: "unverified",
      taxImport: false,
      recordsReceived: 1,
      recordsOutsideRange: 0,
      status: "single-page",
      permissionVerification: "not-verified",
      connectorValidation: "synthetic-only",
      economicValidation: "unverified",
    });
    expect(result.records[0]).toMatchObject({
      id: "9007199254740993123",
      orderId: "9007199254740993124",
      timestamp: TIME,
      price: "5000.1234567890123456789",
      amount: "0.0000000000000000123",
      cost: "0.0000000000000615",
      fees: [{ currency: null, cost: "0.2" }],
    });
    expect(result.records[0].jsonNumberPaths).toContain("/id");
    expect(result.records[0].jsonNumberPaths).toContain("/meta/a~1b~0c");
    expect(JSON.parse(result.records[0].rawJson).meta["a/b~c"]).toBe(
      "1.2300e-19",
    );
    expect(JSON.stringify(result)).not.toContain(input.credentials.apiKey);
    expect(
      h.liveHeaders.every((headers) =>
        Object.values(headers).every((value) => value === ""),
      ),
    ).toBe(true);
    expect(
      h.calls.every(
        (call) =>
          call.init.method === "GET" &&
          call.init.body === undefined &&
          call.init.cache === "no-store" &&
          call.init.redirect === "error" &&
          call.url.origin === "https://api.starknet.extended.exchange",
      ),
    ).toBe(true);
    expect(h.requestBudget).toHaveBeenCalledWith("native:extended");
    expect(result.providerHasMore).toBe(false);
    expect(result.providerCursor).toBeNull();
  });
  it("returns an empty page as incomplete source evidence", async () => {
    const result = await read(
      request(),
      historyHarness(envelope([])).dependencies,
    );
    expect(result.records).toEqual([]);
    expect(result.recordsReceived).toBe(0);
    expect(result.coverage).toBe("unverified");
  });
  it("filters the received records against inclusive full KST days", async () => {
    const start = Date.parse("2026-09-09T00:00:00+09:00"),
      end = start + 86_400_000 - 1;
    const rows = [start - 1, start, end, end + 1].map((time, index) =>
      idReplace(timeReplace(ROW, time), String(index + 1)),
    );
    const result = await read(
      request(),
      historyHarness(envelope(rows)).dependencies,
    );
    expect(result.recordsReceived).toBe(4);
    expect(result.recordsOutsideRange).toBe(2);
    expect(result.records.map((r) => r.timestamp)).toEqual([start, end]);
  });
  it.each([
    { ownerId: "not-user" },
    { exchangeSlug: "other" },
    { symbol: "BTC/USDT?url=https://example.org" },
    { symbol: "BTC/BTC" },
    { readOnlyConfirmation: false },
    { apiUrl: "https://example.org" },
    { startDate: "2026-02-30" },
    { startDate: "2026-09-10", endDate: "2026-09-10" },
    { startDate: "2026-09-10", endDate: "2026-09-09" },
    { startDate: "2026-08-01", endDate: "2026-09-09" },
    { credentials: { apiKey: "bad" } },
  ])("rejects unsafe input before budget or network: %j", async (patch) => {
    const h = historyHarness();
    await expect(
      read({ ...request(), ...patch }, h.dependencies),
    ).rejects.toMatchObject({ code: "input" });
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.requestBudget).not.toHaveBeenCalled();
  });
  it("binds authenticated owner before network and fingerprint to owner/key", async () => {
    const h = historyHarness();
    await expect(
      read(request(), {
        ...h.dependencies,
        authenticatedOwnerId: "22222222-2222-4222-8222-222222222222",
      }),
    ).rejects.toMatchObject({ code: "input" });
    expect(h.calls).toHaveLength(0);
    const input = request(),
      first = await read(input, historyHarness().dependencies),
      other = await read(
        { ...input, ownerId: "22222222-2222-4222-8222-222222222222" },
        historyHarness().dependencies,
      ),
      newKey = await read(request(), historyHarness().dependencies);
    expect(first.credentialFingerprint).not.toBe(other.credentialFingerprint);
    expect(first.credentialFingerprint).not.toBe(newKey.credentialFingerprint);
  });
  it("rejects duplicate identities even outside selected dates", async () => {
    await expect(
      read(request(), historyHarness(envelope([ROW, ROW])).dependencies),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it.each([
    "future",
    "prototype",
    "secret-field",
    "secret-value",
    "deep",
    "unsafe-time",
  ])("rejects %s source data", async (mode) => {
    const input = request();
    let row = ROW;
    if (mode === "future") row = timeReplace(row, NOW + 1);
    if (mode === "prototype") row = row.replace("{", '{"__proto__":{},');
    if (mode === "secret-field") row = row.replace("{", '{"api_key":"echo",');
    if (mode === "secret-value")
      row = row.replace("{", `{"echo":"${input.credentials.apiKey}",`);
    if (mode === "deep")
      row = row.replace(
        "{",
        '{"nested":' + "[".repeat(20) + "0" + "]".repeat(20) + ",",
      );
    if (mode === "unsafe-time")
      row = row.replace(
        /"createdTime":\d+/,
        '"createdTime":9007199254740993123',
      );
    await expect(
      read(input, historyHarness(envelope([row])).dependencies),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("retains cursor evidence but makes no continuation request", async () => {
    const h = historyHarness(envelope([ROW], "nextopaque123")),
      result = await read(request(), h.dependencies);
    expect(result.providerCursor).toBe("nextopaque123");
    expect(result.providerHasMore).toBe(true);
    expect(h.calls).toHaveLength(2);
    const missing = await read(
      request(),
      historyHarness(
        envelope([ROW])
          .replace(',"cursor":null', "")
          .replace('"cursor":null', ""),
      ).dependencies,
    );
    expect(missing.providerHasMore).toBeNull();
  });
  it("validates exported scope, counts, source unit and tax flag", async () => {
    const result = await read(request(), historyHarness().dependencies);
    for (const wrong of [
      { ...result, scope: { ...result.scope, symbol: "ETH/USD" } },
      { ...result, taxImport: true },
      { ...result, sourceUnit: "matched-order" },
      { ...result, recordsReceived: 0 },
      { ...result, providerHasMore: true, providerCursor: null },
    ])
      expect(extendedDexSpotHistoryResultSchema.safeParse(wrong).success).toBe(
        false,
      );
    const wrong = { ...result, scope: { ...result.scope, symbol: "ETH/USD" } };
    expect(() => extendedDexSpotHistoryJson(wrong)).toThrow();
    expect(() => extendedDexSpotHistoryCsv(wrong)).toThrow();
  });
  it("exports IDs as text and protects formula cells", async () => {
    const result = await read(
      request(),
      historyHarness(
        envelope([ROW.replace('"9007199254740993124"', '"=HYPERLINK(1)"')]),
      ).dependencies,
    );
    expect(extendedDexSpotHistoryJson(result)).toContain("9007199254740993123");
    expect(extendedDexSpotHistoryCsv(result)).toContain("'9007199254740993123");
    expect(extendedDexSpotHistoryCsv(result)).toContain("'=HYPERLINK(1)");
  });
});
describe("Extended bounded read-only transport", () => {
  it("reserves budget before the network", async () => {
    const h = historyHarness();
    await expect(
      read(request(), {
        ...h.dependencies,
        requestBudget: async () => ({ ok: false, reset: NOW + 1000 }),
      }),
    ).rejects.toMatchObject({ code: "limit", retryAt: NOW + 1000 });
    expect(h.calls).toHaveLength(0);
  });
  it.each([
    [401, "credentials"],
    [403, "credentials"],
    [429, "limit"],
    [302, "transport"],
    [503, "unavailable"],
    [451, "unavailable"],
    [409, "clock"],
  ])("sanitizes HTTP %i and does not retry", async (status, code) => {
    const h = historyHarness(
      new Response("private provider payload", { status: status as number }),
    );
    await expect(read(request(), h.dependencies)).rejects.toMatchObject({
      code,
    });
    expect(h.calls).toHaveLength(2);
  });
  it.each(["redirected", "url"])(
    "rejects response %s outside the fixed transport",
    async (mode) => {
      const response = new Response("{}");
      Object.defineProperty(response, mode, {
        value: mode === "redirected" ? true : "https://example.org/history",
      });
      await expect(
        read(request(), historyHarness(response).dependencies),
      ).rejects.toMatchObject({ code: "transport" });
    },
  );
  it("bounds declared and streamed body size", async () => {
    for (const response of [
      new Response("{}", { headers: { "content-length": "2097153" } }),
      new Response("x".repeat(2097153)),
    ])
      await expect(
        read(request(), historyHarness(response).dependencies),
      ).rejects.toMatchObject({ code: "size" });
  });
  it("rejects overlong pages and discloses the full 100-row page", async () => {
    const rows = Array.from({ length: 101 }, (_, i) =>
      idReplace(ROW, String(i + 1)),
    );
    await expect(
      read(request(), historyHarness(envelope(rows)).dependencies),
    ).rejects.toMatchObject({ code: "size" });
    const result = await read(
      request(),
      historyHarness(envelope(rows.slice(0, 100))).dependencies,
    );
    expect(result.pageLimitReached).toBe(true);
    expect(result.records).toHaveLength(100);
  });
  it("rejects malformed JSON and UTF8 without leaking payload", async () => {
    for (const response of [
      new Response("private payload"),
      new Response(Uint8Array.of(0xc3, 0x28)),
    ]) {
      try {
        await read(request(), historyHarness(response).dependencies);
        expect.fail("Expected failure");
      } catch (error) {
        expect(error).toBeInstanceOf(ExtendedDexSpotHistoryReadError);
        expect(String(error)).not.toContain("private payload");
      }
    }
  });
  it("honors pre-abort before a budget or fetch", async () => {
    const cancellation = new AbortController();
    cancellation.abort();
    const h = historyHarness();
    await expect(
      read(request(), { ...h.dependencies, signal: cancellation.signal }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(h.calls).toHaveLength(0);
    expect(h.requestBudget).not.toHaveBeenCalled();
  });
  it("interrupts hanging body reads", async () => {
    const cancellation = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start() {
        setTimeout(() => cancellation.abort(), 300);
      },
    });
    await expect(
      read(request(), {
        ...historyHarness(new Response(body)).dependencies,
        signal: cancellation.signal,
      }),
    ).rejects.toMatchObject({ code: "timeout" });
  });
  it("enforces total clock deadline", async () => {
    const h = historyHarness();
    let clock = NOW;
    const fetch = vi.fn(
      async (...args: Parameters<typeof globalThis.fetch>) => {
        const response = await h.fetchMock(...args);
        clock = NOW + 30_001;
        return response;
      },
    );
    await expect(
      read(request(), { ...h.dependencies, fetch, now: () => clock }),
    ).rejects.toMatchObject({ code: "timeout" });
  });
  it("bounds KST date ranges and rejects invalid clocks", () => {
    const input = {
      ...request(),
      startDate: "2026-08-10",
      endDate: "2026-09-09",
    };
    expect(extendedDexSpotHistoryTimeRange(input, NOW)).not.toBeNull();
    expect(
      extendedDexSpotHistoryTimeRange(
        { ...input, startDate: "2026-08-09" },
        NOW,
      ),
    ).toBeNull();
    for (const now of [NaN, Infinity, -1, 1.5])
      expect(extendedDexSpotHistoryTimeRange(input, now)).toBeNull();
    expect(
      extendedDexSpotHistoryRequestSchema.safeParse({
        ...request(),
        unknown: true,
      }).success,
    ).toBe(false);
  });
  it("enforces the exported size limit after lossless JSON expansion", async () => {
    const rows = Array.from({ length: 60 }, (_, i) =>
      idReplace(ROW, String(1000 + i)).replace(
        "{",
        '{"padding":' + JSON.stringify('"'.repeat(14000)) + ",",
      ),
    );
    await expect(
      read(request(), historyHarness(envelope(rows)).dependencies),
    ).rejects.toMatchObject({ code: "size" });
  });
});

describe("Extended read-only spot market boundary", () => {
  it("uses only X-Api-Key on its private GET and preserves native market identity", async () => {
    const input = request(),
      h = historyHarness(),
      result = await read(input, h.dependencies);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[0].url.href).toBe(
      "https://api.starknet.extended.exchange/api/v1/info/markets?market=BTCSPOT-USD",
    );
    expect(h.calls[0].headers.has("X-Api-Key")).toBe(false);
    expect(h.calls[1].url.href).toBe(
      "https://api.starknet.extended.exchange/api/v1/user/trades?market=BTCSPOT-USD&type=trade&limit=100",
    );
    expect(h.calls[1].headers.get("X-Api-Key")).toBe(input.credentials.apiKey);
    expect(h.calls[1].headers.has("User-Agent")).toBe(true);
    expect(h.calls[1].headers.has("Authorization")).toBe(false);
    expect(result.category).toBe("self-custodial-dex");
    expect(result.marketIdentity).toMatchObject({
      nativeMarket: "BTCSPOT-USD",
      baseAsset: "BTCSPOT",
      quoteAsset: "USD",
      type: "SPOT",
    });
    expect(result.sourceAccountId).toBe("9007199254740993999");
    expect(result.records[0].sourceAccountId).toBe(result.sourceAccountId);
  });
  it.each([
    ['"SPOT"', '"PERPETUAL"'],
    ['"BTCSPOT-USD"', '"BTC-USD"'],
    ['"assetName":"BTCSPOT"', '"assetName":"BTC"'],
    ['"collateralAssetName":"USD"', '"collateralAssetName":"USDC"'],
  ])(
    "rejects unverified or aliased markets before any private request",
    async (from, to) => {
      const h = harness([MARKET.replace(from, to)]);
      await expect(read(request(), h.dependencies)).rejects.toMatchObject({
        code: "market",
      });
      expect(h.calls).toHaveLength(1);
      expect(h.calls[0].headers.has("X-Api-Key")).toBe(false);
    },
  );
  it("rejects extra market rows without selecting or guessing", async () => {
    const market = JSON.parse(MARKET);
    market.data.push({ ...market.data[0] });
    await expect(
      read(request(), harness([JSON.stringify(market)]).dependencies),
    ).rejects.toMatchObject({ code: "market" });
  });
  it("rejects unsafe native market input and any wallet/private-key fields", async () => {
    for (const patch of [
      { nativeMarket: "BTCSPOT-USD?url=else" },
      { nativeMarket: "https://example.org" },
      { credentials: { apiKey: "valid-api-key", privateKey: "unwanted" } },
      { credentials: { apiKey: "valid-api-key", secret: "unwanted" } },
    ]) {
      const h = historyHarness();
      await expect(
        read({ ...request(), ...patch }, h.dependencies),
      ).rejects.toMatchObject({ code: "input" });
      expect(h.calls).toHaveLength(0);
    }
  });
  it.each([
    ['"market":"BTCSPOT-USD"', '"market":"BTC-USD"'],
    ['"tradeType":"TRADE"', '"tradeType":"LIQUIDATION"'],
  ])(
    "rejects non-spot execution rows despite requested filter",
    async (from, to) => {
      await expect(
        read(
          request(),
          historyHarness(envelope([ROW.replace(from, to)])).dependencies,
        ),
      ).rejects.toMatchObject({ code: "invalid" });
    },
  );
  it("rejects mixed subaccounts", async () => {
    const second = idReplace(ROW, "7").replace("9007199254740993999", "8");
    await expect(
      read(request(), historyHarness(envelope([ROW, second])).dependencies),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("keeps documented field variants traceable and rejects conflicting values", async () => {
    const table = ROW.replace('"price":', '"averagePrice":').replace(
      '"qty":',
      '"filledQty":',
    );
    const result = await read(
      request(),
      historyHarness(envelope([table])).dependencies,
    );
    expect(result.records[0]).toMatchObject({
      priceSourceField: "averagePrice",
      amountSourceField: "filledQty",
      price: "5000.1234567890123456789",
      amount: "0.0000000000000000123",
    });
    await expect(
      read(
        request(),
        historyHarness(envelope([ROW.replace("{", '{"averagePrice":"1",')]))
          .dependencies,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("does not derive fee currency, price, quantity or cost when source fields are absent", async () => {
    const row = ROW.replace(/,"price":[0-9.]+/, "")
      .replace(/,"qty":[0-9.]+/, "")
      .replace(',"value":"0.0000000000000615"', "");
    const result = await read(
      request(),
      historyHarness(envelope([row])).dependencies,
    );
    expect(result.records[0]).toMatchObject({
      price: null,
      amount: null,
      cost: null,
      priceSourceField: null,
      amountSourceField: null,
      fees: [{ cost: "0.2", currency: null }],
    });
  });
  it("preserves unsafe integer continuation tokens without following them", async () => {
    const body = envelope([ROW]).replace(
      '"cursor":null',
      '"cursor":9007199254740993888',
    );
    const h = historyHarness(body),
      result = await read(request(), h.dependencies);
    expect(result.providerCursor).toBe("9007199254740993888");
    expect(h.calls).toHaveLength(2);
  });
});
