import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import {
  readSpotHistoryRaw,
  type SpotHistoryAdapter,
  type SpotHistoryDependencies,
} from "./spot-history.server";
import {
  spotHistoryCsv,
  spotHistoryJson,
  type SpotHistoryRequest,
} from "./spot-history";

const input: SpotHistoryRequest = {
  ownerId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  exchangeSlug: "phemex",
  symbol: "BTC/USDT",
  startDate: "2026-09-08",
  endDate: "2026-09-08",
  credentials: {
    apiKey: "synthetic-only-api-key",
    secret: "synthetic-only-secret",
  },
  readOnlyConfirmation: true,
};
const now = () => Date.parse("2026-09-09T00:00:00Z");
const tradeTime = Date.parse("2026-09-08T00:00:00Z");
const wire = `[{"id":9007199254740993,"price":1.2300000000000000001,"fee":-0.000000000000000001,"size":"2.0","timestamp":${tradeTime}}]`;
function fake(
  options: {
    market?: Record<string, unknown>;
    url?: string;
    method?: string;
    trades?: (rows: Record<string, unknown>[]) => unknown;
    loops?: number;
    body?: string;
  } = {},
) {
  let adapter: SpotHistoryAdapter;
  const fetchMyTrades = vi.fn(
    async (
      _symbol: string,
      _since: number | undefined,
      _limit: number,
      _params: Record<string, unknown>,
    ) => {
      let data: unknown;
      for (let i = 0; i < (options.loops ?? 1); i++)
        data = await adapter.fetch(
          options.url ?? "https://api.phemex.com/exchange/spot/order/trades",
          options.method ?? "GET",
        );
      const rows = data as Record<string, unknown>[];
      return options.trades
        ? options.trades(rows)
        : rows.map((row) => ({
            id: "source-trade-1",
            order: "order-1",
            symbol: "BTC/USDT",
            timestamp: tradeTime,
            side: "buy",
            price: "1.23",
            amount: "2",
            cost: "2.46",
            fees: [{ currency: "BTC", cost: "-0.000000000000000001" }],
            info: row,
          }));
    },
  );
  adapter = {
    has: { spot: true, fetchMyTrades: true, fetchCurrencies: true },
    requiredCredentials: { apiKey: true, secret: true },
    options: {},
    apiKey: input.credentials.apiKey,
    secret: input.credentials.secret,
    parseJson: JSON.parse,
    handleRestResponse: async (response) =>
      adapter.parseJson(await response.text()),
    fetch: async () => {
      throw new Error("transport was not installed");
    },
    loadMarkets: vi.fn(async () => undefined),
    market: vi.fn(
      () =>
        options.market ?? { symbol: "BTC/USDT", spot: true, contract: false },
    ),
    fetchMyTrades,
  };
  const fetchMock = vi.fn(async (_url?: string) => new Response(options.body ?? wire));
  const dependencies: SpotHistoryDependencies = {
    createAdapter: async () => adapter,
    fetch: fetchMock as unknown as typeof fetch,
    now,
    requestBudget: async () => ({ ok: true }),
  };
  return { adapter, fetchMock, fetchMyTrades, dependencies };
}

describe("bounded spot evidence reads", () => {
  it.each(['bitstamp', 'lbank', 'poloniex'])('rejects the superseded generic %s reader before adapter or network access', async exchangeSlug => {
    const f = fake();
    const createAdapter = vi.spyOn(f.dependencies, 'createAdapter');
    await expect(readSpotHistoryRaw({ ...input, exchangeSlug }, f.dependencies)).rejects.toBeDefined();
    expect(createAdapter).not.toHaveBeenCalled();
    expect(f.fetchMock).not.toHaveBeenCalled();
  });
  it.each(['mexc', 'toobit'])('does not leak an unsupported pagination flag into %s signed requests', async slug => {
    const f = fake({ url: `https://api.${slug}.com/api/v3/myTrades` });
    await readSpotHistoryRaw({ ...input, exchangeSlug: slug }, f.dependencies);
    expect(f.fetchMyTrades).toHaveBeenCalledWith(input.symbol, Date.parse('2026-09-07T15:00:00Z'), 100, { type: 'spot' });
  });
  it.each([
    ['coinex', 'https://api.coinex.com/v2/spot/user-deals'],
    ['bitrue', 'https://www.bitrue.com/api/v2/myTrades'],
  ])('does not forward generic type/paginate parameters to %s', async (slug, url) => {
    const f = fake({ url });
    await readSpotHistoryRaw({ ...input, exchangeSlug: slug }, f.dependencies);
    expect(f.fetchMyTrades).toHaveBeenCalledWith(input.symbol, Date.parse('2026-09-07T15:00:00Z'), 100, {});
  });
  const whitebitMarket = () => ({ symbol: 'BTC/USDT', spot: true, contract: false,
    id: 'BTC_USDT', baseId: 'BTC', quoteId: 'USDT',
    info: { name: 'BTC_USDT', stock: 'BTC', money: 'USDT', type: 'spot', isCollateral: true, isTradFiFutures: false } });
  it('binds WhiteBIT spot fills to the original market while allowing collateral-enabled cash pairs', async () => {
    const f = fake({ market: whitebitMarket(), url: 'https://whitebit.com/api/v4/trade-account/executed-history', method: 'POST', body: `[{"time":${tradeTime / 1000}}]` });
    await readSpotHistoryRaw({ ...input, exchangeSlug: 'whitebit' }, f.dependencies);
    expect(f.fetchMyTrades).toHaveBeenCalledWith(input.symbol, undefined, 100, {
      startDate: Date.parse('2026-09-07T15:00:00Z') / 1000,
      endDate: Date.parse('2026-09-08T15:00:00Z') / 1000,
      offset: 0, limit: 100,
    });
  });
  it('sends only Gemini native timestamp while retaining local date-filter accounting', async () => {
    const f = fake({ market: { id: 'btcusdt', symbol: input.symbol, spot: true, contract: false }, url: 'https://api.gemini.com/v1/mytrades', method: 'POST' });
    f.fetchMock.mockImplementation(async url => new Response(url?.includes('/symbols/details/')
      ? JSON.stringify({ symbol: 'BTCUSDT', base_currency: 'BTC', quote_currency: 'USDT', product_type: 'spot', contract_type: 'vanilla', contract_price_currency: 'USDT' })
      : `[{"timestampms":${tradeTime}}]`));
    await readSpotHistoryRaw({ ...input, exchangeSlug: 'gemini' }, f.dependencies);
    expect(f.fetchMyTrades).toHaveBeenCalledWith(input.symbol, undefined, 100, { timestamp: Date.parse('2026-09-07T15:00:00Z') / 1000 });
  });
  it.each([
    { type: undefined }, { type: 'unknown' }, { type: 'futures' }, { type: 'tradfiFutures' },
    { name: 'ETH_USDT' }, { stock: 'ETH' }, { money: 'USD' }, { isTradFiFutures: true },
  ])('rejects ambiguous WhiteBIT native markets before requesting fills: %j', async patch => {
    const market = whitebitMarket(); Object.assign(market.info, patch);
    const f = fake({ market });
    await expect(readSpotHistoryRaw({ ...input, exchangeSlug: 'whitebit' }, f.dependencies)).rejects.toMatchObject({ code: 'market' });
    expect(f.fetchMyTrades).not.toHaveBeenCalled();
    expect(f.fetchMock).not.toHaveBeenCalled();
  });
  it("omits Bitso's unsupported since argument and records that dates are filtered locally", async () => {
    const f = fake({ url: "https://bitso.com/v3/user_trades" });
    const result = await readSpotHistoryRaw({ ...input, exchangeSlug: "bitso" }, f.dependencies);
    expect(f.fetchMyTrades).toHaveBeenCalledWith(input.symbol, undefined, 100, { type: "spot", paginate: false });
    expect(result.providerTimeFilter).toBe("none-local-filter-only");
    expect(spotHistoryCsv(result)).toContain("none-local-filter-only");
  });
  it("uses Deribit's fixed spot-only market discovery filter under the existing byte cap", async () => {
    const f = fake({ url: "https://www.deribit.com/api/v2/private/get_user_trades_by_instrument_and_time" });
    const result = await readSpotHistoryRaw({ ...input, exchangeSlug: "deribit" }, f.dependencies);
    expect(f.adapter.loadMarkets).toHaveBeenCalledWith(false, { kind: "spot" });
    expect(result.providerTimeFilter).toBe("since-requested-unverified");
  });
  it("fingerprints secret-only credentials without exposing the token or confusing owners", async () => {
    async function read(secret: string, ownerId = input.ownerId) {
      const f = fake({ url: "https://api.blockchain.com/v3/exchange/fills" });
      f.adapter.requiredCredentials = { secret: true };
      f.adapter.apiKey = undefined; f.adapter.secret = secret;
      return readSpotHistoryRaw({ ...input, ownerId, exchangeSlug: "blockchain-com-exchange", credentials: { secret } }, f.dependencies);
    }
    const first = await read("synthetic-token-one");
    expect((await read("synthetic-token-one")).credentialFingerprint).toBe(first.credentialFingerprint);
    expect((await read("synthetic-token-two")).credentialFingerprint).not.toBe(first.credentialFingerprint);
    expect((await read("synthetic-token-one", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")).credentialFingerprint).not.toBe(first.credentialFingerprint);
    expect(JSON.stringify(first)).not.toContain("synthetic-token-one");
  });
  it("collects an API-key-only reader without creating a phantom secret credential", async () => {
    const f = fake({ url: "https://api.onetrading.com/fast/v1/account/trades" });
    f.adapter.requiredCredentials = { apiKey: true }; f.adapter.secret = undefined;
    const result = await readSpotHistoryRaw({ ...input, exchangeSlug: "one-trading", credentials: { apiKey: "synthetic-key-only" } }, f.dependencies);
    expect(result.exchangeSlug).toBe("one-trading");
    expect(JSON.stringify(result)).not.toContain("synthetic-key-only");
  });
  it("rejects a Coinbase API key using a non-P256 curve before creating an adapter or requesting data", async () => {
    const secret = generateKeyPairSync("ec", { namedCurve: "secp384r1",
      publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "sec1", format: "pem" } }).privateKey;
    const createAdapter = vi.fn(); const fetch = vi.fn();
    await expect(readSpotHistoryRaw({ ...input, exchangeSlug: "coinbase-advanced",
      credentials: { apiKey: "organizations/synthetic/apiKeys/synthetic", secret } }, { createAdapter, fetch, now })).rejects.toMatchObject({ code: "input" });
    expect(createAdapter).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  });
  it("retains exact original JSON digits despite rounded display values and never claims completeness", async () => {
    const f = fake();
    const result = await readSpotHistoryRaw(input, f.dependencies);
    expect(result).toMatchObject({
      status: "single-page",
      coverage: "unverified",
      permissionVerification: "not-verified",
      taxImport: false,
      connectorValidation: "synthetic-only",
      economicValidation: "unverified",
      recordsReceived: 1,
    });
    expect(result.records[0]).toMatchObject({
      price: "1.23",
      rawStatus: "source-row",
      jsonNumberPaths: ["/id", "/price", "/fee", "/timestamp"],
    });
    expect(JSON.parse(result.records[0].rawJson!)).toEqual({
      id: "9007199254740993",
      price: "1.2300000000000000001",
      fee: "-0.000000000000000001",
      size: "2.0",
      timestamp: String(tradeTime),
    });
    expect(f.fetchMyTrades).toHaveBeenCalledTimes(1);
    expect(f.fetchMyTrades).toHaveBeenCalledWith(
      "BTC/USDT",
      Date.parse("2026-09-07T15:00:00Z"),
      100,
      { type: "spot", paginate: false },
    );
    expect(f.fetchMock).toHaveBeenCalledWith(
      "https://api.phemex.com/exchange/spot/order/trades",
      expect.objectContaining({ redirect: "error", cache: "no-store" }),
    );
    expect(f.adapter.apiKey).toBe("");
    expect(f.adapter.secret).toBe("");
    expect(input.credentials.apiKey).toBe("synthetic-only-api-key");
    expect(result).not.toHaveProperty("accountId");
    expect(result).not.toHaveProperty("nextCursor");
    expect(spotHistoryJson(result)).toContain("single-page");
    expect(spotHistoryCsv(result)).toContain("One returned page only");
  });
  it("retains duplicate rows and counts page rows outside selected KST dates", async () => {
    const f = fake({
      trades: (rows) =>
        [tradeTime, tradeTime, Date.parse("2026-09-07T14:59:59Z")].map(
          (timestamp) => ({
            id: "same-id",
            timestamp,
            symbol: "BTC/USDT",
            side: "buy",
            price: "1",
            amount: "1",
            cost: "1",
            info: rows[0],
          }),
        ),
    });
    const result = await readSpotHistoryRaw(input, f.dependencies);
    expect(result.records).toHaveLength(2);
    expect(result.records.map((r) => r.row)).toEqual([0, 1]);
    expect(result.recordsReceived).toBe(3);
    expect(result.recordsOutsideRange).toBe(1);
  });
  it("keeps an empty page unverified and never loops to infer full coverage", async () => {
    const f = fake();
    f.fetchMock.mockResolvedValue(new Response("[]"));
    expect(await readSpotHistoryRaw(input, f.dependencies)).toMatchObject({
      records: [],
      coverage: "unverified",
    });
    expect(f.fetchMyTrades).toHaveBeenCalledTimes(1);
  });
  it("omits raw source rows containing credential or token fields; rejects normalized credential echoes", async () => {
    const f = fake();
    f.fetchMock.mockResolvedValue(
      new Response('[{"token":"private-auth-value","id":"1"}]'),
    );
    const result = await readSpotHistoryRaw(input, f.dependencies);
    expect(result.records[0]).toMatchObject({
      rawJson: null,
      jsonNumberPaths: [],
      rawStatus: "unavailable",
    });
    expect(spotHistoryJson(result)).not.toContain("private-auth-value");
    const echo = fake({
      trades: () => [
        {
          id: input.credentials.secret,
          symbol: "BTC/USDT",
          timestamp: tradeTime,
        },
      ],
    });
    await expect(
      readSpotHistoryRaw(input, echo.dependencies),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it.each([
    ["http://api.phemex.com/exchange/spot/order/trades", "GET"],
    ["https://api.phemex.com.evil.example/trades", "GET"],
    ["https://127.0.0.1/trades", "GET"],
    ["https://api.phemex.com:8443/trades", "GET"],
    ["https://key@api.phemex.com/trades", "GET"],
    ["https://api.phemex.com/trades#fragment", "GET"],
    ["https://api.phemex.com/trades", "DELETE"],
  ])(
    "blocks unsafe request boundary %s %s before credentials leave the server",
    async (url, method) => {
      const f = fake({ url, method });
      await expect(
        readSpotHistoryRaw(input, f.dependencies),
      ).rejects.toMatchObject({ code: "transport" });
      expect(f.fetchMock).not.toHaveBeenCalled();
    },
  );
  it("rejects derivative/ambiguous markets before private history reads", async () => {
    for (const market of [
      { symbol: "BTC/USDT", spot: false },
      { symbol: "BTC/USDT", spot: true, contract: true },
      { symbol: "BTC/USDT", spot: true, swap: true },
      { symbol: "BTC/USD", spot: true },
    ]) {
      const f = fake({ market });
      await expect(
        readSpotHistoryRaw(input, f.dependencies),
      ).rejects.toMatchObject({ code: "market" });
      expect(f.fetchMyTrades).not.toHaveBeenCalled();
    }
  });
  it("fails closed for excess responses, rates, redirection and missing safe number source context", async () => {
    const full = fake({ loops: 13 });
    await expect(
      readSpotHistoryRaw(input, full.dependencies),
    ).rejects.toMatchObject({ code: "size" });
    expect(full.fetchMock).toHaveBeenCalledTimes(12);
    const limited = fake();
    limited.dependencies.requestBudget = async () => ({
      ok: false,
      reset: 123,
    });
    await expect(
      readSpotHistoryRaw(input, limited.dependencies),
    ).rejects.toMatchObject({ code: "limit", retryAt: 123 });
    expect(limited.fetchMock).not.toHaveBeenCalled();
    for (const [response, code] of [
      [
        new Response("", {
          status: 302,
          headers: { location: "https://evil.example" },
        }),
        "transport",
      ],
      [new Response("", { status: 429 }), "limit"],
      [new Response("", { status: 401 }), "credentials"],
      [
        new Response("[]", { headers: { "content-length": "99999999" } }),
        "size",
      ],
    ] as const) {
      const f = fake();
      f.fetchMock.mockResolvedValue(response);
      await expect(
        readSpotHistoryRaw(input, f.dependencies),
      ).rejects.toMatchObject({ code });
    }
  });
  it("aborts outstanding work and suppresses raw library exception contents", async () => {
    const f = fake();
    const controller = new AbortController();
    controller.abort();
    await expect(
      readSpotHistoryRaw(input, {
        ...f.dependencies,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "timeout" });
    const broken = fake();
    broken.adapter.loadMarkets = async () => {
      throw new Error(input.credentials.secret);
    };
    await expect(
      readSpotHistoryRaw(input, broken.dependencies),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(broken.adapter.secret).toBe("");
  });
  it("rejects malformed source JSON and too many returned rows", async () => {
    for (const body of ["not JSON", '[{"__proto__":{"polluted":true}}]']) {
      const f = fake();
      f.fetchMock.mockResolvedValue(new Response(body));
      await expect(readSpotHistoryRaw(input, f.dependencies)).rejects.toThrow();
    }
    const f = fake({ trades: () => Array.from({ length: 101 }, () => ({})) });
    await expect(
      readSpotHistoryRaw(input, f.dependencies),
    ).rejects.toMatchObject({ code: "size" });
  });
});

describe("real CCXT adapter with deterministic official-shape responses", () => {
  it("reads Coinbase Exchange products and one private fills page through the guarded transport", async () => {
    const request: SpotHistoryRequest = {
      ...input,
      exchangeSlug: "coinbase-exchange",
      credentials: {
        apiKey: "synthetic-key-only",
        secret: "c3ludGhldGlj",
        password: "synthetic-passphrase",
      },
    };
    const paths: string[] = [];
    const fetchMock = vi.fn(async (resource: string | URL | Request) => {
      const url = new URL(String(resource));
      paths.push(url.pathname);
      if (url.pathname === "/products")
        return new Response(
          JSON.stringify([
            {
              id: "BTC-USDT",
              base_currency: "BTC",
              quote_currency: "USDT",
              base_increment: "0.00000001",
              quote_increment: "0.01",
              status: "online",
              type: "spot",
              trading_disabled: false,
            },
          ]),
        );
      if (url.pathname === "/fills")
        return new Response(
          `[{"trade_id":9007199254740993,"product_id":"BTC-USDT","price":"1.2300000000000000001","size":"2","fee":"0.00001","side":"buy","created_at":"2026-09-08T00:00:00.000Z","order_id":"order-1"}]`,
        );
      throw new Error("Unexpected network endpoint");
    });
    const result = await readSpotHistoryRaw(request, {
      now,
      fetch: fetchMock as typeof fetch,
      requestBudget: async () => ({ ok: true }),
    });
    expect(paths).toEqual(["/products", "/fills"]);
    expect(result.records[0]).toMatchObject({
      id: "9007199254740993",
      price: "1.2300000000000000001",
      rawStatus: "source-row",
    });
    expect(JSON.parse(result.records[0].rawJson!)).toMatchObject({
      trade_id: "9007199254740993",
    });
    expect(result.records[0].jsonNumberPaths).toContain("/trade_id");
  });
});
