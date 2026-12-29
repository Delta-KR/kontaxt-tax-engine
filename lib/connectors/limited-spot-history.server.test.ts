import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  LIMITED_SPOT_PROVIDERS,
  limitedSpotHistoryRequestSchema,
  limitedSpotHistoryResultSchema,
  limitedSpotHistoryTimeRange,
  limitedSpotHistoryEarliestStartDate,
  limitedSpotHistoryJson,
  limitedSpotHistoryCsv,
  type LimitedSpotExchangeId,
  type LimitedSpotHistoryRequest,
} from "./limited-spot-history";
import {
  readLimitedSpotHistoryRaw,
  LimitedSpotHistoryReadError,
} from "./limited-spot-history.server";

const NOW = Date.parse("2026-09-09T09:00:00Z");
const RECENT = Date.parse("2026-09-09T03:12:34Z");
const YESTERDAY = Date.parse("2026-09-08T03:12:34Z");
const KEY = "fixture-api-key";
const SECRET = "fixture-secret-key";
const hmac = (source: string) =>
  createHmac("sha256", SECRET).update(source).digest("hex");
const sha = (source: string) =>
  createHash("sha256").update(source).digest("hex");
function request(
  exchangeSlug: LimitedSpotExchangeId = "korbit",
): LimitedSpotHistoryRequest {
  return {
    ownerId: "11111111-1111-4111-8111-111111111111",
    exchangeSlug,
    credentials: { apiKey: KEY, secret: SECRET },
    symbol:
      exchangeSlug === "korbit"
        ? "BTC/KRW"
        : exchangeSlug === "indodax"
          ? "BTC/IDR"
          : "ETH/USDT",
    startDate: exchangeSlug === "korbit" ? "2026-09-09" : "2026-09-08",
    endDate: exchangeSlug === "korbit" ? "2026-09-09" : "2026-09-08",
    readOnlyConfirmation: true,
  };
}
const korbitRow = `{"symbol":"btc_krw","tradeId":9007199254740993123,"orderId":9007199254740993124,"side":"buy","price":5000.1234567890123456789,"qty":0.0000000000000000123,"amt":"0.0000000000000615","tradedAt":${RECENT},"isTaker":true,"feeCurrency":"krw","feeQty":"0","meta":{"a/b~c":1.2300e-19}}`;
const indodaxRow = `{"tradeId":9007199254740993123,"orderId":"btcidr-limit-3568","clientOrderId":"client-1","symbol":"btcidr","price":"1564455","qty":"0.1","quoteQty":"156445","commission":468.1234567890123456789,"commissionAsset":"idr","isBuyer":false,"isMaker":false,"time":${YESTERDAY}}`;
const koinbayRow = `{"symbol":"ETHUSDT","side":"BUY","fee":"0.00000000428","isMaker":false,"isBuyer":true,"bidId":1954603951049381893,"bidUserId":10083,"feeCoin":"ETH","price":"2334","qty":"0.00000428","askId":1856176838352995447,"id":9007199254740993123,"time":${YESTERDAY},"isSelf":false,"askUserId":10671}`;
const markets =
  '{"symbols":[{"baseAsset":"ETH","quoteAsset":"USDT","baseAssetName":"ETH","quoteAssetName":"USDT","symbol":"ethusdt","SymbolName":"ETH/USDT"}]}';
const responseFor = (slug: LimitedSpotExchangeId, rows: string[]) =>
  slug === "korbit"
    ? `{"success":true,"data":[${rows.join(",")}]}`
    : slug === "indodax"
      ? `{"data":[${rows.join(",")}]}`
      : `{"list":[${rows.join(",")}]}`;
const fixtures: Record<LimitedSpotExchangeId, string[]> = {
  korbit: [responseFor("korbit", [korbitRow])],
  indodax: [responseFor("indodax", [indodaxRow])],
  koinbay: [markets, responseFor("koinbay", [koinbayRow])],
};
function harness(bodies: (string | Response)[]) {
  const calls: { url: URL; init: RequestInit; headers: Headers }[] = [];
  const liveHeaders: Record<string, string>[] = [];
  const fetchMock = vi.fn(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: new URL(String(url)),
        init: { ...init },
        headers: new Headers(init?.headers),
      });
      liveHeaders.push(init!.headers as Record<string, string>);
      const next = bodies.shift();
      if (!next) throw new Error("Unexpected extra request");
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

describe("documented private fills and signing", () => {
  it.each(["korbit", "indodax", "koinbay"] as const)(
    "%s produces one unverified history page with exact source values",
    async (slug) => {
      const input = request(slug);
      const h = harness([...fixtures[slug]]);
      const result = await readLimitedSpotHistoryRaw(input, h.dependencies);
      expect(result).toMatchObject({
        adapterId: `native:${slug}`,
        adapterVersion: "2026-09-09.1",
        ownerId: input.ownerId,
        status: "single-page",
        coverage: "unverified",
        taxImport: false,
        connectorValidation: "synthetic-only",
        economicValidation: "unverified",
        permissionVerification: "not-verified",
        recordsReceived: 1,
        recordsOutsideRange: 0,
        requestsMade: slug === "koinbay" ? 2 : 1,
        rangeStatus:
          slug === "korbit" ? "current-kst-day-partial" : "full-kst-days",
      });
      expect(result.records[0]).toMatchObject({
        id: "9007199254740993123",
        symbol: input.symbol,
        normalization: "source-fields-unverified",
      });
      expect(result.credentialFingerprint).toBe(
        sha(
          JSON.stringify({
            owner: input.ownerId,
            exchange: slug,
            apiKey: KEY,
            ...(slug === "korbit" ? { accountSeq: "1" } : {}),
          }),
        ),
      );
      expect(h.calls).toHaveLength(slug === "koinbay" ? 2 : 1);
      expect(
        h.calls.every(
          (call) =>
            call.url.protocol === "https:" &&
            call.init.method === "GET" &&
            call.init.redirect === "error" &&
            call.init.cache === "no-store" &&
            call.init.body === undefined,
        ),
      ).toBe(true);
      expect(h.requestBudget).toHaveBeenCalledTimes(h.calls.length);
      expect(h.requestBudget).toHaveBeenCalledWith(`native:${slug}`);
      expect(
        h.liveHeaders.every((headers) =>
          Object.values(headers).every((v) => v === ""),
        ),
      ).toBe(true);
      expect(input.credentials).toEqual({ apiKey: KEY, secret: SECRET });
      expect(JSON.stringify(result)).not.toContain(KEY);
      expect(JSON.stringify(result)).not.toContain(SECRET);
    },
  );

  it("Korbit signs the exact encoded query including accountSeq and an exclusive endTime", async () => {
    const h = harness([...fixtures.korbit]);
    const result = await readLimitedSpotHistoryRaw(
      { ...request(), accountSeq: "2" },
      h.dependencies,
    );
    const call = h.calls[0];
    expect(call.url.origin + call.url.pathname).toBe(
      "https://api.digitalx.miraeasset.com/v2/myTrades",
    );
    const query = `symbol=btc_krw&accountSeq=2&startTime=${Date.parse("2026-09-08T15:00:00Z")}&endTime=${NOW}&limit=100&recvWindow=5000&timestamp=${NOW}`;
    expect(call.url.search).toBe(`?${query}&signature=${hmac(query)}`);
    expect(call.headers.get("X-KAPI-KEY")).toBe(KEY);
    expect(result.scope.accountSeq).toBe("2");
    expect(result.requestedRange.endTime).toBe(NOW - 1);
    expect(result.records[0]).toMatchObject({
      orderId: "9007199254740993124",
      side: "buy",
      price: "5000.1234567890123456789",
      amount: "0.0000000000000000123",
      cost: "0.0000000000000615",
      fees: [{ cost: "0", currency: "krw" }],
    });
    expect(JSON.parse(result.records[0].rawJson).meta["a/b~c"]).toBe(
      "1.2300e-19",
    );
    expect(result.records[0].jsonNumberPaths).toEqual([
      "/tradeId",
      "/orderId",
      "/price",
      "/qty",
      "/tradedAt",
      "/meta/a~1b~0c",
    ]);
  });

  it("Korbit does not synthesize optional fee fields", async () => {
    const row = korbitRow.replace(',"feeCurrency":"krw","feeQty":"0"', "");
    const result = await readLimitedSpotHistoryRaw(
      request(),
      harness([responseFor("korbit", [row])]).dependencies,
    );
    expect(result.records[0].fees).toEqual([]);
  });

  it("Indodax signs only the current TAPIv2 GET query using HMAC-SHA256", async () => {
    const h = harness([...fixtures.indodax]);
    const result = await readLimitedSpotHistoryRaw(
      request("indodax"),
      h.dependencies,
    );
    const call = h.calls[0];
    expect(call.url.origin + call.url.pathname).toBe(
      "https://api.indodax.com/api/v2/myTrades",
    );
    const query = `symbol=btcidr&startTime=1788793200000&endTime=1788879599999&limit=100&sort=desc&recvWindow=5000&timestamp=${NOW}`;
    expect(call.url.search).toBe(`?${query}`);
    expect(call.headers.get("X-APIKEY")).toBe(KEY);
    expect(call.headers.get("Sign")).toBe(hmac(query));
    expect(call.headers.get("Sign")).toHaveLength(64);
    expect(call.url.searchParams.has("from_id")).toBe(false);
    expect(call.url.searchParams.has("end_id")).toBe(false);
    expect(call.url.searchParams.has("method")).toBe(false);
    expect(result.records[0]).toMatchObject({
      side: "sell",
      cost: "156445",
      fees: [],
    });
    const raw = JSON.parse(result.records[0].rawJson);
    expect(raw.commission).toBe("468.1234567890123456789");
    expect(raw.commissionAsset).toBe("idr");
    expect(result.constraints.join(" ")).toContain(
      "Commission combines fees and taxes",
    );
  });

  it("Koinbay resolves a native market without credentials then signs only symbol and limit", async () => {
    const h = harness([...fixtures.koinbay]);
    const result = await readLimitedSpotHistoryRaw(
      request("koinbay"),
      h.dependencies,
    );
    expect(h.calls.map((c) => c.url.pathname)).toEqual([
      "/sapi/v1/symbols",
      "/sapi/v1/myTrades",
    ]);
    expect(
      h.calls.every((c) => c.url.origin === "https://openapi.koinbay.com"),
    ).toBe(true);
    expect(h.calls[0].headers.get("X-CH-APIKEY")).toBeNull();
    expect(h.calls[0].url.search).toBe("");
    expect(h.calls[1].url.search).toBe("?symbol=ethusdt&limit=100");
    expect(h.calls[1].headers.get("X-CH-SIGN")).toBe(
      hmac(`${NOW}GET/sapi/v1/myTrades?symbol=ethusdt&limit=100`),
    );
    expect(h.calls[1].headers.get("X-CH-TS")).toBe(String(NOW));
    expect(h.calls[1].headers.get("X-CH-APIKEY")).toBe(KEY);
    expect(h.calls[1].headers.get("Content-Type")).toBe("application/json");
    expect(result.records[0]).toMatchObject({
      orderId: null,
      side: "buy",
      cost: null,
      fees: [{ cost: "0.00000000428", currency: "ETH" }],
    });
    const raw = JSON.parse(result.records[0].rawJson);
    expect(raw.bidId).toBe("1954603951049381893");
    expect(raw.askId).toBe("1856176838352995447");
  });

  it("Koinbay uses exact asset IDs and does not guess from display names", async () => {
    const metadata =
      '{"symbols":[{"baseAsset":"USDCPOL","quoteAsset":"USDT","baseAssetName":"USDC","quoteAssetName":"USDT","symbol":"usdcpolusdt","SymbolName":"USDC/USDT"}]}';
    const invalid = harness([metadata]);
    await expect(
      readLimitedSpotHistoryRaw(
        { ...request("koinbay"), symbol: "USDC/USDT" },
        invalid.dependencies,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(invalid.calls).toHaveLength(1);
    const h = harness([
      metadata,
      responseFor("koinbay", [koinbayRow.replace("ETHUSDT", "USDCPOLUSDT")]),
    ]);
    const result = await readLimitedSpotHistoryRaw(
      { ...request("koinbay"), symbol: "USDCPOL/USDT" },
      h.dependencies,
    );
    expect(h.calls[1].url.searchParams.get("symbol")).toBe("usdcpolusdt");
    expect(result.records[0].symbol).toBe("USDCPOL/USDT");
  });

  it("Koinbay self-trades keep both source order IDs without a normalized side", async () => {
    const row = koinbayRow.replace('"isSelf":false', '"isSelf":true');
    const result = await readLimitedSpotHistoryRaw(
      request("koinbay"),
      harness([markets, responseFor("koinbay", [row])]).dependencies,
    );
    expect(result.records[0]).toMatchObject({ side: null, orderId: null });
    expect(JSON.parse(result.records[0].rawJson)).toMatchObject({
      isSelf: true,
      side: "BUY",
      isBuyer: true,
      bidId: "1954603951049381893",
      askId: "1856176838352995447",
    });
  });
});

describe("recent windows, account selectors and local filtering", () => {
  it("provides explicit auth eligibility and provider-specific limits", () => {
    expect(LIMITED_SPOT_PROVIDERS.korbit).toMatchObject({
      maxDays: 2,
      retentionHours: 36,
      allowCurrentDay: true,
    });
    expect(LIMITED_SPOT_PROVIDERS.korbit.authEligibility).toContain(
      "HMAC-SHA256",
    );
    expect(LIMITED_SPOT_PROVIDERS.indodax).toMatchObject({
      maxDays: 7,
      retentionHours: null,
    });
    expect(LIMITED_SPOT_PROVIDERS.indodax.authEligibility).toContain("TAPIv2");
    expect(LIMITED_SPOT_PROVIDERS.koinbay.constraints.join(" ")).toContain(
      "no time or ID cursor",
    );
  });
  it("Korbit accepts the current partial KST day and rejects starts beyond 36 hours", async () => {
    expect(limitedSpotHistoryTimeRange(request(), NOW)).toEqual({
      startTime: Date.parse("2026-09-08T15:00:00Z"),
      endTime: NOW - 1,
    });
    expect(limitedSpotHistoryEarliestStartDate("korbit", NOW)).toBe(
      "2026-09-09",
    );
    expect(limitedSpotHistoryEarliestStartDate("indodax", NOW)).toBeNull();
    expect(
      limitedSpotHistoryTimeRange(
        { ...request(), startDate: "2026-09-08", endDate: "2026-09-08" },
        NOW,
      ),
    ).toBeNull();
    const h = harness([]);
    await expect(
      readLimitedSpotHistoryRaw(
        { ...request(), startDate: "2026-09-08" },
        h.dependencies,
      ),
    ).rejects.toMatchObject({ code: "input" });
    expect(h.fetchMock).not.toHaveBeenCalled();
  });
  it("Korbit permits yesterday plus a partial today while that start is still inside 36 hours", () => {
    const beforeNoon = Date.parse("2026-09-09T02:00:00Z");
    expect(limitedSpotHistoryEarliestStartDate("korbit", beforeNoon)).toBe(
      "2026-09-08",
    );
    expect(
      limitedSpotHistoryTimeRange(
        { ...request(), startDate: "2026-09-08" },
        beforeNoon,
      ),
    ).toEqual({
      startTime: Date.parse("2026-09-07T15:00:00Z"),
      endTime: beforeNoon - 1,
    });
    const atBoundary = Date.parse("2026-09-09T03:00:00Z");
    expect(
      limitedSpotHistoryTimeRange(
        { ...request(), startDate: "2026-09-08" },
        atBoundary,
      ),
    ).not.toBeNull();
    expect(
      limitedSpotHistoryTimeRange(
        { ...request(), startDate: "2026-09-08" },
        atBoundary + 1,
      ),
    ).toBeNull();
  });
  it("rejects future, reversed and non-calendar dates, and invalid clock values", () => {
    for (const input of [
      { ...request(), endDate: "2026-09-10" },
      { ...request(), endDate: "2026-09-08" },
      { ...request(), startDate: "2026-02-30" },
    ])
      expect(limitedSpotHistoryTimeRange(input, NOW)).toBeNull();
    expect(limitedSpotHistoryTimeRange(request(), Number.NaN)).toBeNull();
    expect(
      limitedSpotHistoryEarliestStartDate("korbit", Number.MAX_SAFE_INTEGER),
    ).toBeNull();
    expect(
      limitedSpotHistoryTimeRange(
        {
          ...request("indodax"),
          startDate: "2026-09-09",
          endDate: "2026-09-09",
        },
        NOW,
      ),
    ).toBeNull();
  });
  it("Indodax allows seven days without inventing historical retention or old cursors", () => {
    const input = request("indodax");
    expect(
      limitedSpotHistoryTimeRange({ ...input, startDate: "2026-09-02" }, NOW),
    ).not.toBeNull();
    expect(
      limitedSpotHistoryTimeRange({ ...input, startDate: "2026-09-01" }, NOW),
    ).toBeNull();
    expect(
      limitedSpotHistoryTimeRange(
        { ...input, startDate: "2020-01-01", endDate: "2020-01-07" },
        NOW,
      ),
    ).not.toBeNull();
  });
  it("Korbit excludes its exact exclusive end boundary and records the omitted row", async () => {
    const h = harness([
      responseFor("korbit", [
        korbitRow,
        korbitRow.replace(String(RECENT), String(NOW)),
      ]),
    ]);
    const result = await readLimitedSpotHistoryRaw(request(), h.dependencies);
    expect(result).toMatchObject({
      recordsReceived: 2,
      recordsOutsideRange: 1,
      rangeStatus: "current-kst-day-partial",
    });
    expect(result.records).toHaveLength(1);
  });
  it("Koinbay applies selected dates locally without adding undocumented query parameters", async () => {
    const h = harness([
      markets,
      responseFor("koinbay", [
        koinbayRow.replace(String(YESTERDAY), String(RECENT)),
      ]),
    ]);
    const result = await readLimitedSpotHistoryRaw(
      request("koinbay"),
      h.dependencies,
    );
    expect(result).toMatchObject({
      recordsReceived: 1,
      recordsOutsideRange: 1,
      coverage: "unverified",
    });
    expect(result.records).toEqual([]);
    expect([...h.calls[1].url.searchParams.keys()]).toEqual([
      "symbol",
      "limit",
    ]);
  });
  it("binds accountSeq to the scope and fingerprint, with default main account 1", async () => {
    const a = await readLimitedSpotHistoryRaw(
      request(),
      harness([...fixtures.korbit]).dependencies,
    );
    const b = await readLimitedSpotHistoryRaw(
      { ...request(), accountSeq: "1" },
      harness([...fixtures.korbit]).dependencies,
    );
    const c = await readLimitedSpotHistoryRaw(
      { ...request(), accountSeq: "2" },
      harness([...fixtures.korbit]).dependencies,
    );
    expect(a.scope.accountSeq).toBe("1");
    expect(a.credentialFingerprint).toBe(b.credentialFingerprint);
    expect(a.credentialFingerprint).not.toBe(c.credentialFingerprint);
    const mismatch = korbitRow.replace('"side":', '"accountSeq":3,"side":');
    await expect(
      readLimitedSpotHistoryRaw(
        { ...request(), accountSeq: "2" },
        harness([responseFor("korbit", [mismatch])]).dependencies,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
    for (const accountSeq of ["0", "-1", "01", "1&signature=bad", "2147483648"])
      expect(
        limitedSpotHistoryRequestSchema.safeParse({ ...request(), accountSeq })
          .success,
      ).toBe(false);
    expect(
      limitedSpotHistoryRequestSchema.safeParse({
        ...request("indodax"),
        accountSeq: "1",
      }).success,
    ).toBe(false);
  });
});

describe("transport, source and credential safeguards", () => {
  it("rejects unsafe scopes, Ed25519 PEM, credential extras and missing read confirmation", async () => {
    const input = request();
    for (const invalid of [
      { ...input, url: "https://untrusted.invalid" },
      { ...input, symbol: "BTC/KRW:KRW" },
      { ...input, symbol: "BTC/BTC" },
      { ...input, ownerId: "anonymous" },
      { ...input, readOnlyConfirmation: false },
      {
        ...input,
        credentials: { ...input.credentials, password: "extra-value" },
      },
      {
        ...input,
        credentials: {
          ...input.credentials,
          // Deliberately malformed payload, assembled without a stored key block.
          secret: [
            ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
            "private",
            ["-----END", "PRIVATE KEY-----"].join(" "),
          ].join("\n"),
        },
      },
    ])
      expect(limitedSpotHistoryRequestSchema.safeParse(invalid).success).toBe(
        false,
      );
    const h = harness([]);
    await expect(
      readLimitedSpotHistoryRaw(
        { ...input, ownerId: "anonymous" },
        h.dependencies,
      ),
    ).rejects.toMatchObject({ code: "input" });
    expect(h.fetchMock).not.toHaveBeenCalled();
  });
  it.each([
    "secret",
    "apiKey",
    "accessToken",
    "refresh_token",
    "nested_privateKey",
  ])("rejects credential-shaped source field %s", async (key) => {
    const row = korbitRow.replace(
      '"meta":',
      `"${key}":"sensitive field rejected","meta":`,
    );
    await expect(
      readLimitedSpotHistoryRaw(
        request(),
        harness([responseFor("korbit", [row])]).dependencies,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("rejects nested credential echo and prototype-shaped source keys", async () => {
    for (const row of [
      korbitRow.replace('"meta":', `"memo":"${KEY}","meta":`),
      korbitRow.replace('"meta":', '"__proto__":{},"meta":'),
    ]) {
      await expect(
        readLimitedSpotHistoryRaw(
          request(),
          harness([responseFor("korbit", [row])]).dependencies,
        ),
      ).rejects.toMatchObject({ code: "invalid" });
    }
  });
  it("never forwards malformed source market identity or conflicting Koinbay direction", async () => {
    await expect(
      readLimitedSpotHistoryRaw(
        request(),
        harness([
          responseFor("korbit", [korbitRow.replace("btc_krw", "eth_krw")]),
        ]).dependencies,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      readLimitedSpotHistoryRaw(
        request("koinbay"),
        harness([
          markets,
          responseFor("koinbay", [
            koinbayRow.replace('"isBuyer":true', '"isBuyer":false'),
          ]),
        ]).dependencies,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      readLimitedSpotHistoryRaw(
        request("indodax"),
        harness([
          responseFor("indodax", [
            indodaxRow.replace('"isBuyer":false', '"isBuyer":"false"'),
          ]),
        ]).dependencies,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("rejects ambiguous or unsafe native market IDs before the signed call", async () => {
    for (const metadata of [
      markets.replace(
        '"symbols":[',
        '"symbols":[{"baseAsset":"ETH","quoteAsset":"USDT","symbol":"ETHUSDT"},',
      ),
      markets.replace("ethusdt", "ethusdt?url=untrusted"),
    ]) {
      const h = harness([metadata]);
      await expect(
        readLimitedSpotHistoryRaw(request("koinbay"), h.dependencies),
      ).rejects.toMatchObject({ code: "invalid" });
      expect(h.calls).toHaveLength(1);
    }
  });
  it.each([
    [302, "transport"],
    [401, "credentials"],
    [403, "credentials"],
    [429, "limit"],
    [500, "unavailable"],
  ] as const)(
    "sanitizes HTTP %s without following redirects or retrying",
    async (status, code) => {
      const h = harness([
        new Response(SECRET, {
          status,
          headers: { location: "https://untrusted.invalid" },
        }),
      ]);
      await expect(
        readLimitedSpotHistoryRaw(request(), h.dependencies),
      ).rejects.toMatchObject({ code });
      expect(h.calls).toHaveLength(1);
    },
  );
  it("handles documented provider error envelopes without manufacturing an empty success", async () => {
    await expect(
      readLimitedSpotHistoryRaw(
        request(),
        harness([
          '{"success":false,"error":{"code":403,"message":"API_KEY_NOT_VALID"}}',
        ]).dependencies,
      ),
    ).rejects.toMatchObject({ code: "credentials" });
    await expect(
      readLimitedSpotHistoryRaw(
        request(),
        harness(['{"success":true}']).dependencies,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      readLimitedSpotHistoryRaw(
        request("indodax"),
        harness(['{"code":-2015,"msg":"invalid TAPI version key"}'])
          .dependencies,
      ),
    ).rejects.toMatchObject({ code: "credentials" });
    await expect(
      readLimitedSpotHistoryRaw(
        request("indodax"),
        harness(['{"code":-1003,"msg":"limit"}']).dependencies,
      ),
    ).rejects.toMatchObject({ code: "limit" });
    await expect(
      readLimitedSpotHistoryRaw(
        request("koinbay"),
        harness(['{"status":404,"error":"Not Found","path":"/wrong"}'])
          .dependencies,
      ),
    ).rejects.toMatchObject({ code: "unavailable" });
  });
  it("sanitizes thrown URL/key details and releases owned request headers", async () => {
    const h = harness([]);
    let heldHeaders: Record<string, string> = {};
    h.dependencies.fetch = vi.fn(async (url, init) => {
      heldHeaders = init!.headers as Record<string, string>;
      throw new Error(`${url} ${KEY} ${SECRET}`);
    }) as typeof fetch;
    const error = await readLimitedSpotHistoryRaw(
      request(),
      h.dependencies,
    ).catch((e) => e);
    expect(error).toBeInstanceOf(LimitedSpotHistoryReadError);
    expect(error.message).not.toContain(KEY);
    expect(error.message).not.toContain(SECRET);
    expect(error.message).not.toContain("https:");
    expect(Object.values(heldHeaders).every((v) => v === "")).toBe(true);
  });
  it("checks provider budget before each request, including native market lookup", async () => {
    const h = harness([...fixtures.koinbay]);
    let budgetCalls = 0;
    await expect(
      readLimitedSpotHistoryRaw(request("koinbay"), {
        ...h.dependencies,
        requestBudget: async () =>
          ++budgetCalls === 1 ? { ok: true } : { ok: false, reset: NOW + 1000 },
      }),
    ).rejects.toMatchObject({ code: "limit", retryAt: NOW + 1000 });
    expect(h.calls).toHaveLength(1);
  });
  it("aborts a stalled request without accepting partial output", async () => {
    const controller = new AbortController();
    const h = harness([]);
    h.dependencies.fetch = vi.fn(async () => {
      queueMicrotask(() => controller.abort());
      return await new Promise<Response>(() => {});
    }) as typeof fetch;
    await expect(
      readLimitedSpotHistoryRaw(request(), {
        ...h.dependencies,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "timeout" });
  });
  it("enforces announced and streamed response byte limits", async () => {
    for (const response of [
      new Response("{}", {
        headers: { "content-length": String(2 * 1024 * 1024 + 1) },
      }),
      new Response(" ".repeat(2 * 1024 * 1024 + 1)),
    ]) {
      await expect(
        readLimitedSpotHistoryRaw(request(), harness([response]).dependencies),
      ).rejects.toMatchObject({ code: "size" });
    }
  });
  it("rejects more than 100 records without truncating or trying speculative cursors", async () => {
    const h = harness([responseFor("korbit", Array(101).fill(korbitRow))]);
    await expect(
      readLimitedSpotHistoryRaw(request(), h.dependencies),
    ).rejects.toMatchObject({ code: "size" });
    expect(h.calls).toHaveLength(1);
  });
  it("enforces the serialized output cap separately from the input cap", async () => {
    const row = korbitRow.replace(
      '"meta":',
      `"memo":${JSON.stringify('"'.repeat(12_000))},"meta":`,
    );
    const body = responseFor("korbit", Array(80).fill(row));
    expect(Buffer.byteLength(body)).toBeLessThan(2 * 1024 * 1024);
    await expect(
      readLimitedSpotHistoryRaw(request(), harness([body]).dependencies),
    ).rejects.toMatchObject({ code: "size" });
  });
});

describe("result scope and source exports", () => {
  it("binds owner, account, request accounting and partial-day status", async () => {
    const result = await readLimitedSpotHistoryRaw(
      request(),
      harness([...fixtures.korbit]).dependencies,
    );
    const other = await readLimitedSpotHistoryRaw(
      { ...request(), ownerId: "22222222-2222-4222-8222-222222222222" },
      harness([...fixtures.korbit]).dependencies,
    );
    expect(result.credentialFingerprint).not.toBe(other.credentialFingerprint);
    for (const invalid of [
      { ...result, scope: { ...result.scope, accountSeq: undefined } },
      { ...result, rangeStatus: "full-kst-days" },
      { ...result, adapterId: "native:other" },
      { ...result, requestsMade: 2 },
      { ...result, recordsReceived: 99 },
      { ...result, constraints: [] },
      { ...result, taxImport: true },
      { ...result, status: "complete" },
    ])
      expect(limitedSpotHistoryResultSchema.safeParse(invalid).success).toBe(
        false,
      );
  });
  it("exports exact numeric IDs, protected spreadsheet cells and explicit query boundary metadata", async () => {
    const row = korbitRow.replace(
      '"orderId":9007199254740993124',
      '"orderId":"=HYPERLINK(1)"',
    );
    const result = await readLimitedSpotHistoryRaw(
      request(),
      harness([responseFor("korbit", [row])]).dependencies,
    );
    expect(JSON.parse(limitedSpotHistoryJson(result)).records[0].id).toBe(
      "9007199254740993123",
    );
    const csv = limitedSpotHistoryCsv(result);
    expect(csv).toContain('"\'9007199254740993123"');
    expect(csv).toContain('"\'=HYPERLINK(1)"');
    expect(csv).toContain('"account_seq","\'1"');
    expect(csv).toContain('"range_status","current-kst-day-partial"');
    expect(csv).toContain(
      '"query_end_utc_inclusive","2026-09-09T08:59:59.999Z"',
    );
    expect(csv).toContain('"coverage","unverified"');
    expect(csv).toContain('"tax_import","false"');
    expect(csv).not.toContain(KEY);
    expect(csv).not.toContain(SECRET);
  });
});
