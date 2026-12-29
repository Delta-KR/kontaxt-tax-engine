import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  EXTENDED_SPOT_PROVIDERS,
  extendedSpotHistoryRequestSchema,
  extendedSpotHistoryResultSchema,
  extendedSpotHistoryTimeRange,
  extendedSpotHistoryJson,
  extendedSpotHistoryCsv,
  type ExtendedSpotExchangeId,
  type ExtendedSpotHistoryRequest,
} from "./extended-spot-history";
import {
  readExtendedSpotHistoryRaw,
  ExtendedSpotHistoryReadError,
} from "./extended-spot-history.server";

const NOW = Date.parse("2026-09-09T09:00:00Z");
const TIME = Date.parse("2026-09-08T03:12:34Z");
const ISO = "2026-09-08T03:12:34Z";
const KEY = "fixture-api-key";
const SECRET = "fixture-secret-key";
const NONCE = "0123456789abcdef0123456789abcdef";
const hmac = (s: string) =>
  createHmac("sha256", SECRET).update(s).digest("hex");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
function request(
  exchangeSlug: ExtendedSpotExchangeId = "blofin",
): ExtendedSpotHistoryRequest {
  return {
    ownerId: "11111111-1111-4111-8111-111111111111",
    exchangeSlug,
    credentials: {
      apiKey: KEY,
      secret: SECRET,
      ...(exchangeSlug === "blofin" ? { password: "fixture-passphrase" } : {}),
    },
    symbol: "BTC/USDT",
    startDate: "2026-09-08",
    endDate: "2026-09-08",
    readOnlyConfirmation: true,
  };
}
// Deliberately raw JSON: ordinary JSON.stringify would destroy these source tokens.
const blofinRow = `{"tradeId":9007199254740993123,"orderId":"order-1","instId":"BTC-USDT","side":"buy","ts":${TIME},"fillPrice":60000.1234567890123456789,"fillSize":0.0000000000000000123,"fee":null,"feeCurrency":"base_currency","detail":{"a/b~c":1.2300e-19}}`;
const mgbxRow = `{"execId":9007199254740993123,"orderId":"order-1","symbol":"BTC_USDT","timestamp":${TIME},"orderSide":"SELL","price":"60000.00","quantity":"0.01","fee":"0","feeCoin":"USDT"}`;
const azbitRow = `{"id":"deal-1","orderId":"order-1","currencyPairCode":"BTC_USDT","dealDateUtc":"${ISO}","isBuy":true,"isUserBuyer":true,"price":60000.1234567890123456789,"volume":0.01,"commissionAmount":null,"commissionCurrencyCode":null}`;
const echoRow = `{"tradeId":9007199254740993123,"orderId":9007199254740993124,"symbolId":"BTCUSDT","basicTokenId":"BTC","pricingTokenId":"USDT","time":${TIME},"side":1,"tradePrice":"60000","tradeQuantity":"0.01","tradeAmount":"0.01","cost":"0.005","costCoinId":"USDT"}`;
const orangeRow = `{"trade_id":"trade-1","order_id":"order-1","instrument_name":"BTC-USDT-SPOT","timestamp":${TIME},"direction":"buy","price":60000.1234567890123456789,"amount":"0.01","fee":"0.005","fee_coin_type":"USDT","fee_use_coupon":true}`;
const bitunixOrder =
  '{"orderId":"order-1","symbol":"btcusdt","base":"BTC","quote":"USDT","side":"2","fee":"0.050","ctime":"2026-01-01T00:00:00Z"}';
const bitunixFill = `{"id":9007199254740993123,"ctime":"${ISO}","price":"60000","volume":"0.01","fee":"0.005","feeCoin":"USDT"}`;
const token =
  '{"jsonrpc":"2.0","id":1,"result":{"scope":"trade:read account:none wallet:none","token_type":"bearer","access_token":"fixture-access-token","refresh_token":"fixture-refresh-token"}}';
const envelope = (row: string) => `{"code":0,"data":[${row}]}`;
const fixtures: Record<ExtendedSpotExchangeId, string[]> = {
  blofin: [envelope(blofinRow)],
  mgbx: [
    `{"code":0,"data":{"page":1,"ps":100,"total":999,"items":[${mgbxRow}]}}`,
  ],
  azbit: [`[${azbitRow}]`],
  echobit: [envelope(echoRow)],
  orangex: [
    token,
    `{"jsonrpc":"2.0","id":2,"result":{"has_more":true,"trades":[${orangeRow}]}}`,
  ],
  bitunix: [
    '{"code":0,"data":[{"base":"BTC","quote":"USDT","symbol":"btcusdt"}]}',
    `{"code":0,"data":{"total":99,"pageNum":1,"pageSize":5,"data":[${bitunixOrder}]}}`,
    envelope(bitunixFill),
  ],
};
function harness(bodies: (string | Response)[]) {
  const calls: {
    url: URL;
    init: RequestInit;
    headers: Headers;
    body?: string;
  }[] = [];
  const liveHeaders: Record<string, string>[] = [];
  const fetchMock = vi.fn(
    async (url: URL | RequestInfo, init?: RequestInit) => {
      calls.push({
        url: new URL(String(url)),
        init: { ...init },
        headers: new Headers(init?.headers),
        body: init?.body as string | undefined,
      });
      liveHeaders.push(init?.headers as Record<string, string>);
      const next = bodies.shift();
      if (!next) throw new Error("Unexpected additional request");
      return typeof next === "string"
        ? new Response(next, {
            headers: { "content-type": "application/json" },
          })
        : next;
    },
  );
  const budget = vi.fn(async () => ({ ok: true }));
  return {
    calls,
    liveHeaders,
    fetchMock,
    budget,
    dependencies: {
      fetch: fetchMock as typeof fetch,
      requestBudget: budget,
      now: () => NOW,
      nonce: () => NONCE,
    },
  };
}

describe("official extended spot read-only contracts", () => {
  it.each(Object.keys(EXTENDED_SPOT_PROVIDERS) as ExtendedSpotExchangeId[])(
    "%s is bounded, source preserving and explicitly unverified",
    async (slug) => {
      const input = request(slug);
      const h = harness([...fixtures[slug]]);
      const result = await readExtendedSpotHistoryRaw(input, h.dependencies);
      expect(result).toMatchObject({
        adapterId: `extended:${slug}`,
        adapterVersion: "2026-09-09.1",
        ownerId: input.ownerId,
        status: "single-page",
        coverage: "unverified",
        taxImport: false,
        permissionVerification: "not-verified",
        economicValidation: "unverified",
        connectorValidation: "synthetic-only",
        recordsReceived: 1,
        requestsMade: fixtures[slug].length,
        recordsOutsideRange: 0,
      });
      expect(result.records[0]).toMatchObject({
        timestamp: TIME,
        symbol: "BTC/USDT",
        cost: null,
        normalization: "source-fields-unverified",
      });
      expect(result.records[0].rawJson).not.toContain(SECRET);
      expect(result.records[0].rawJson).not.toContain("fixture-access-token");
      expect(result.credentialFingerprint).toBe(
        sha(
          JSON.stringify({ owner: input.ownerId, exchange: slug, apiKey: KEY }),
        ),
      );
      expect(h.fetchMock).toHaveBeenCalledTimes(fixtures[slug].length);
      expect(h.budget).toHaveBeenCalledTimes(fixtures[slug].length);
      expect(h.budget).toHaveBeenCalledWith(`extended:${slug}`);
      expect(
        h.calls.every(
          (call) =>
            call.url.protocol === "https:" &&
            call.init.redirect === "error" &&
            call.init.cache === "no-store",
        ),
      ).toBe(true);
      expect(
        h.liveHeaders.every((headers) =>
          Object.values(headers).every((v) => v === ""),
        ),
      ).toBe(true);
      expect(input.credentials.apiKey).toBe(KEY); // Owned parsed copy cleared; caller data is preserved.
    },
  );

  it("BloFin signs Base64 of the hexadecimal digest and keeps unsafe integers, decimal tokens and JSON pointers", async () => {
    const h = harness([...fixtures.blofin]);
    const result = await readExtendedSpotHistoryRaw(request(), h.dependencies);
    const call = h.calls[0];
    expect(call.url.origin).toBe("https://openapi.blofin.com");
    expect(call.url.pathname).toBe("/api/v1/spot/trade/fills-history");
    expect(call.url.searchParams.get("instType")).toBe("SPOT");
    expect(call.url.searchParams.get("limit")).toBe("100");
    expect(call.headers.get("ACCESS-SIGN")).toBe(
      Buffer.from(
        hmac(call.url.pathname + call.url.search + "GET" + NOW + NONCE),
      ).toString("base64"),
    );
    expect(call.headers.get("ACCESS-PASSPHRASE")).toBe("fixture-passphrase");
    expect(call.body).toBeUndefined();
    expect(result.records[0]).toMatchObject({
      id: "9007199254740993123",
      price: "60000.1234567890123456789",
      amount: "0.0000000000000000123",
      fees: [{ cost: null, currency: null }],
    });
    expect(JSON.parse(result.records[0].rawJson).detail["a/b~c"]).toBe(
      "1.2300e-19",
    );
    expect(result.records[0].jsonNumberPaths).toEqual([
      "/tradeId",
      "/ts",
      "/fillPrice",
      "/fillSize",
      "/detail/a~1b~0c",
    ]);
  });

  it("MGBX uses its alphabetically sorted parameters plus the header timestamp, with one page only", async () => {
    const h = harness([...fixtures.mgbx]);
    const result = await readExtendedSpotHistoryRaw(
      request("mgbx"),
      h.dependencies,
    );
    expect(h.calls[0].url.toString()).toBe(
      "https://open.mgbx.com/spot/v1/u/trade/order/deal?page=1&size=100&symbol=BTC_USDT",
    );
    expect(h.calls[0].headers.get("X-Signature")).toBe(
      hmac(`page=1&size=100&symbol=BTC_USDT&timestamp=${NOW}`),
    );
    expect(h.calls[0].headers.get("X-Request-Nonce")).toBe(NONCE);
    expect(result.records[0]).toMatchObject({
      side: "sell",
      fees: [{ cost: "0", currency: "USDT" }],
    });
  });

  it("Azbit signs the exact encoded full URL with an empty GET body and retains unsettled commission", async () => {
    const h = harness([...fixtures.azbit]);
    const result = await readExtendedSpotHistoryRaw(
      request("azbit"),
      h.dependencies,
    );
    const call = h.calls[0];
    expect(call.url.origin + call.url.pathname).toBe(
      "https://data.azbit.com/api/user/deals",
    );
    expect(call.url.searchParams.get("sinceDate")).toBe(
      "2026-09-07T15:00:00.000Z",
    );
    expect(call.url.searchParams.get("endDate")).toBe(
      "2026-09-08T14:59:59.999Z",
    );
    expect(call.headers.get("API-Signature")).toBe(
      hmac(KEY + call.url.toString()),
    );
    expect(call.headers.get("User-Agent")).toBeTruthy();
    expect(result.records[0].fees).toEqual([{ cost: null, currency: null }]);
    expect(result.records[0].price).toBe("60000.1234567890123456789");
  });

  it("Echobit signs the exact timestamp query and preserves ambiguous quote/fee fields without inventing cost", async () => {
    const h = harness([...fixtures.echobit]);
    const result = await readExtendedSpotHistoryRaw(
      request("echobit"),
      h.dependencies,
    );
    const call = h.calls[0];
    expect(call.url.origin + call.url.pathname).toBe(
      "https://uapi.echobit.com/uapi/spot/v1/order/history/trades",
    );
    const actualQuery = call.url.search.slice(1);
    expect(actualQuery).toMatch(new RegExp(`&timestamp=${NOW}&signature=`));
    expect(call.url.searchParams.get("signature")).toBe(
      hmac(actualQuery.split("&signature=")[0]),
    );
    expect(call.headers.get("X-EC-APIKEY")).toBe(KEY);
    expect(result.records[0]).toMatchObject({
      id: "9007199254740993123",
      orderId: "9007199254740993124",
      side: "buy",
      cost: null,
    });
    expect(JSON.parse(result.records[0].rawJson).tradeAmount).toBe("0.01");
    expect(result.records[0].fees).toEqual([
      { cost: "0.005", currency: "USDT" },
    ]);
  });

  it("OrangeX signs its client_signature grant and uses only a read-scoped bearer for one SPOT history page", async () => {
    const h = harness([...fixtures.orangex]);
    const result = await readExtendedSpotHistoryRaw(
      request("orangex"),
      h.dependencies,
    );
    expect(h.calls.map((call) => call.url.toString())).toEqual([
      "https://api.orangex.com/api/v1",
      "https://api.orangex.com/api/v1",
    ]);
    const auth = JSON.parse(h.calls[0].body!);
    expect(auth.method).toBe("/public/auth");
    expect(auth.params).toMatchObject({
      grant_type: "client_signature",
      client_id: KEY,
      timestamp: String(NOW),
      nonce: NONCE,
      signature: hmac(`${KEY}\n${NOW}\n${NONCE}\n`),
      scope: "trade:read account:none wallet:none",
    });
    expect(auth.params.client_secret).toBeUndefined();
    expect(h.calls[1].headers.get("Authorization")).toBe(
      "Bearer fixture-access-token",
    );
    expect(JSON.parse(h.calls[1].body!)).toMatchObject({
      method: "/private/get_user_trades_by_instrument",
      params: { instrument_name: "BTC-USDT-SPOT", count: 100, sorting: "desc" },
    });
    expect(JSON.parse(result.records[0].rawJson).fee_use_coupon).toBe(true);
    expect(extendedSpotHistoryJson(result)).not.toContain(
      "fixture-refresh-token",
    );
  });

  it("Bitunix resolves the native spot symbol, signs compact read-only POSTs and keeps older parent orders as context", async () => {
    const h = harness([...fixtures.bitunix]);
    const result = await readExtendedSpotHistoryRaw(
      request("bitunix"),
      h.dependencies,
    );
    expect(h.calls.map((call) => call.url.pathname)).toEqual([
      "/api/spot/v1/common/coin_pair/list",
      "/api/spot/v1/order/history/page",
      "/api/spot/v1/order/deal/list",
    ]);
    expect(
      h.calls.every(
        (call) => call.url.origin === "https://openapi.bitunix.com",
      ),
    ).toBe(true);
    expect(h.calls[0].headers.get("api-key")).toBeNull();
    expect(h.calls[1].body).toBe('{"symbol":"btcusdt","page":1,"pageSize":5}');
    expect(h.calls[2].body).toBe('{"orderId":"order-1","symbol":"btcusdt"}');
    for (const call of h.calls.slice(1)) {
      expect(call.init.method).toBe("POST");
      expect(call.headers.get("sign")).toBe(
        sha(sha(NONCE + NOW + KEY + call.body) + SECRET),
      );
    }
    expect(result.records[0]).toMatchObject({
      side: "buy",
      orderId: "order-1",
      id: "9007199254740993123",
      fees: [{ cost: "0.005", currency: "USDT" }],
    });
    const raw = JSON.parse(result.records[0].rawJson);
    expect(raw.order.ctime).toBe("2026-01-01T00:00:00Z");
    expect(raw.order.fee).toBe("0.050");
    expect(result.records[0].jsonNumberPaths).toEqual(["/fill/id"]);
  });
});

describe("bounded failure and credential protection", () => {
  it("rejects an unexpected OrangeX token type before history", async () => {
    const h = harness([
      token.replace('"token_type":"bearer"', '"token_type":"mac"'),
    ]);
    await expect(
      readExtendedSpotHistoryRaw(request("orangex"), h.dependencies),
    ).rejects.toMatchObject({ code: "credentials" });
    expect(h.calls).toHaveLength(1);
  });
  it.each([
    "trade:read_write",
    "trade:read wallet:read_write",
    "wallet:read",
    "trade:read account:write",
  ])("rejects OrangeX token scope %s before history", async (scope) => {
    const h = harness([
      token.replace("trade:read account:none wallet:none", scope),
    ]);
    await expect(
      readExtendedSpotHistoryRaw(request("orangex"), h.dependencies),
    ).rejects.toMatchObject({ code: "credentials" });
    expect(h.calls).toHaveLength(1);
  });
  it.each([
    "secret",
    "accessToken",
    "refresh_token",
    "apiKey",
    "nested_privateKey",
  ])("does not export credential-like field %s", async (key) => {
    const row = blofinRow.replace(
      '"detail":',
      `"${key}":"redacted-by-rejection","detail":`,
    );
    const h = harness([envelope(row)]);
    await expect(
      readExtendedSpotHistoryRaw(request(), h.dependencies),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("rejects echoed credentials even under unrelated nested keys", async () => {
    const h = harness([
      envelope(blofinRow.replace('"detail":', `"memo":"${KEY}","detail":`)),
    ]);
    await expect(
      readExtendedSpotHistoryRaw(request(), h.dependencies),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("sanitizes upstream exception text and releases headers on failures", async () => {
    let captured: Record<string, string> = {};
    const h = harness([]);
    h.dependencies.fetch = vi.fn(async (_url, init) => {
      captured = init!.headers as Record<string, string>;
      throw new Error(`${KEY} ${SECRET} fixture upstream account data`);
    }) as typeof fetch;
    const error = await readExtendedSpotHistoryRaw(
      request(),
      h.dependencies,
    ).catch((e) => e);
    expect(error).toBeInstanceOf(ExtendedSpotHistoryReadError);
    expect(error.message).not.toContain(KEY);
    expect(error.message).not.toContain("account data");
    expect(Object.values(captured).every((value) => value === "")).toBe(true);
  });
  it.each([
    [302, "transport"],
    [401, "credentials"],
    [403, "credentials"],
    [429, "limit"],
    [500, "unavailable"],
  ] as const)("sanitizes HTTP %s with no retry", async (status, code) => {
    const h = harness([
      new Response(SECRET, {
        status,
        headers: { location: "https://untrusted.invalid/" },
      }),
    ]);
    await expect(
      readExtendedSpotHistoryRaw(request(), h.dependencies),
    ).rejects.toMatchObject({ code });
    expect(h.calls).toHaveLength(1);
  });
  it("checks shared provider budget before making a request", async () => {
    const h = harness([...fixtures.blofin]);
    await expect(
      readExtendedSpotHistoryRaw(request(), {
        ...h.dependencies,
        requestBudget: async () => ({ ok: false, reset: NOW + 1000 }),
      }),
    ).rejects.toMatchObject({ code: "limit", retryAt: NOW + 1000 });
    expect(h.fetchMock).not.toHaveBeenCalled();
  });
  it.each([
    new Response("[]", {
      headers: { "content-length": String(2 * 1024 * 1024 + 1) },
    }),
    new Response(" ".repeat(2 * 1024 * 1024 + 1)),
  ])("enforces announced and streamed byte limits", async (response) => {
    const h = harness([response]);
    await expect(
      readExtendedSpotHistoryRaw(request(), h.dependencies),
    ).rejects.toMatchObject({ code: "size" });
  });
  it("aborts an unresponsive transport without accepting partial data", async () => {
    const controller = new AbortController();
    const h = harness([]);
    h.dependencies.fetch = vi.fn(async () => {
      queueMicrotask(() => controller.abort());
      return await new Promise<Response>(() => {});
    }) as typeof fetch;
    await expect(
      readExtendedSpotHistoryRaw(request(), {
        ...h.dependencies,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "timeout" });
  });
  it("refuses oversized pages rather than silently truncating them", async () => {
    const h = harness([
      `{"code":0,"data":[${Array(101).fill(blofinRow).join(",")}]}`,
    ]);
    await expect(
      readExtendedSpotHistoryRaw(request(), h.dependencies),
    ).rejects.toMatchObject({ code: "size" });
  });
  it("rejects wrong-market rows and conflicting Echobit fee currencies", async () => {
    const badMarket = harness([
      envelope(blofinRow.replace("BTC-USDT", "ETH-USDT")),
    ]);
    await expect(
      readExtendedSpotHistoryRaw(request(), badMarket.dependencies),
    ).rejects.toMatchObject({ code: "invalid" });
    const badFee = harness([
      envelope(
        echoRow.replace(
          '"costCoinId":"USDT"',
          '"costCoinId":"USDT","costTokenId":"BTC"',
        ),
      ),
    ]);
    await expect(
      readExtendedSpotHistoryRaw(request("echobit"), badFee.dependencies),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("counts rows outside the KST interval without claiming complete history", async () => {
    const h = harness([
      `{"code":0,"data":[${blofinRow},${blofinRow.replace(String(TIME), String(Date.parse("2026-09-07T14:59:59Z")))}]}`,
    ]);
    const result = await readExtendedSpotHistoryRaw(request(), h.dependencies);
    expect(result).toMatchObject({
      recordsReceived: 2,
      recordsOutsideRange: 1,
      coverage: "unverified",
    });
    expect(result.records).toHaveLength(1);
  });
  it("preserves absent fee as absent and does not fabricate side", async () => {
    const row = mgbxRow
      .replace(',"orderSide":"SELL"', "")
      .replace(',"fee":"0","feeCoin":"USDT"', "");
    const h = harness([`{"code":0,"data":{"items":[${row}]}}`]);
    const result = await readExtendedSpotHistoryRaw(
      request("mgbx"),
      h.dependencies,
    );
    expect(result.records[0]).toMatchObject({ fees: [], side: null });
  });
  it("supports the documented Bitunix singleton fill object without losing source context", async () => {
    const h = harness([
      ...fixtures.bitunix.slice(0, 2),
      `{"code":0,"data":${bitunixFill}}`,
    ]);
    const result = await readExtendedSpotHistoryRaw(
      request("bitunix"),
      h.dependencies,
    );
    expect(result.records).toHaveLength(1);
  });
  it("rejects Bitunix ambiguous markets and more than five orders before expansion", async () => {
    const ambiguous = harness([
      '{"code":0,"data":[{"base":"BTC","quote":"USDT","symbol":"btcusdt"},{"base":"BTC","quote":"USDT","symbol":"BTCUSDT"}]}',
    ]);
    await expect(
      readExtendedSpotHistoryRaw(request("bitunix"), ambiguous.dependencies),
    ).rejects.toMatchObject({ code: "invalid" });
    const tooMany = harness([
      fixtures.bitunix[0],
      `{"code":0,"data":{"data":[${Array(6).fill(bitunixOrder).join(",")}]}}`,
    ]);
    await expect(
      readExtendedSpotHistoryRaw(request("bitunix"), tooMany.dependencies),
    ).rejects.toMatchObject({ code: "size" });
    expect(tooMany.calls).toHaveLength(2);
  });
  it("rejects mismatched Bitunix order/fill IDs instead of relabelling the source", async () => {
    const h = harness([
      ...fixtures.bitunix.slice(0, 2),
      envelope(bitunixFill.replace('"id":', '"orderId":"other-order","id":')),
    ]);
    await expect(
      readExtendedSpotHistoryRaw(request("bitunix"), h.dependencies),
    ).rejects.toMatchObject({ code: "invalid" });
  });
});

describe("client schema and evidence exports", () => {
  it("permits only exact credential fields, read confirmation, owner UUID and safe spot scopes", async () => {
    const input = request("mgbx");
    for (const invalid of [
      { ...input, url: "https://untrusted.invalid" },
      { ...input, symbol: "BTC/USDT?url=foo" },
      { ...input, symbol: "BTC/BTC" },
      { ...input, symbol: "BTC/USDT:USDT" },
      { ...input, ownerId: "anonymous" },
      { ...input, readOnlyConfirmation: false },
      {
        ...input,
        credentials: { ...input.credentials, password: "not-applicable" },
      },
      {
        ...input,
        credentials: { ...input.credentials, apiKey: " key padded " },
      },
      { ...request(), credentials: { apiKey: KEY, secret: SECRET } },
    ])
      expect(extendedSpotHistoryRequestSchema.safeParse(invalid).success).toBe(
        false,
      );
    const h = harness([]);
    await expect(
      readExtendedSpotHistoryRaw(
        { ...input, endDate: "2026-09-09" },
        h.dependencies,
      ),
    ).rejects.toMatchObject({ code: "input" });
    expect(h.fetchMock).not.toHaveBeenCalled();
  });
  it("bounds KST dates to past full days and at most 31 days", () => {
    const scope = request("azbit");
    expect(extendedSpotHistoryTimeRange(scope, NOW)).toEqual({
      startTime: Date.parse("2026-09-07T15:00:00Z"),
      endTime: Date.parse("2026-09-08T14:59:59.999Z"),
    });
    expect(
      extendedSpotHistoryTimeRange({ ...scope, startDate: "2026-08-09" }, NOW),
    ).not.toBeNull();
    expect(
      extendedSpotHistoryTimeRange({ ...scope, startDate: "2026-08-08" }, NOW),
    ).toBeNull();
    expect(
      extendedSpotHistoryTimeRange({ ...scope, endDate: "2026-09-09" }, NOW),
    ).toBeNull();
    expect(
      extendedSpotHistoryTimeRange({ ...scope, endDate: "2026-09-07" }, NOW),
    ).toBeNull();
    expect(
      extendedSpotHistoryTimeRange({ ...scope, startDate: "2026-02-30" }, NOW),
    ).toBeNull();
  });
  it("binds fingerprints to authenticated owners and provider scope", async () => {
    const a = await readExtendedSpotHistoryRaw(
      request(),
      harness([...fixtures.blofin]).dependencies,
    );
    const b = await readExtendedSpotHistoryRaw(
      { ...request(), ownerId: "22222222-2222-4222-8222-222222222222" },
      harness([...fixtures.blofin]).dependencies,
    );
    expect(a.credentialFingerprint).not.toBe(b.credentialFingerprint);
    expect(
      extendedSpotHistoryResultSchema.safeParse({
        ...a,
        scope: { ...a.scope, exchangeSlug: "azbit" },
      }).success,
    ).toBe(false);
    expect(
      extendedSpotHistoryResultSchema.safeParse({ ...a, recordsReceived: 99 })
        .success,
    ).toBe(false);
    expect(
      extendedSpotHistoryResultSchema.safeParse({ ...a, constraints: [] })
        .success,
    ).toBe(false);
    expect(
      extendedSpotHistoryResultSchema.safeParse({ ...a, taxImport: true })
        .success,
    ).toBe(false);
  });
  it("exports source evidence with safe spreadsheet cells and explicit unverified coverage", async () => {
    const row = blofinRow.replace('"order-1"', '"=HYPERLINK(1)"');
    const result = await readExtendedSpotHistoryRaw(
      request(),
      harness([envelope(row)]).dependencies,
    );
    const json = extendedSpotHistoryJson(result);
    expect(JSON.parse(json).records[0].id).toBe("9007199254740993123");
    const csv = extendedSpotHistoryCsv(result);
    expect(csv).toContain('"\'9007199254740993123"');
    expect(csv).toContain('"\'=HYPERLINK(1)"');
    expect(csv).toContain('"coverage","unverified"');
    expect(csv).toContain('"tax_import","false"');
    expect(csv).not.toContain(KEY);
    expect(csv).not.toContain(SECRET);
  });
});
