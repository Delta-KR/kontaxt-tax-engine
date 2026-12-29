import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readDextradeSourceHistory,
  dextradeSourceSignature,
  dextradeSourceRequestId,
} from "./dextrade-source-history.server";
import {
  dextradeSourceHistoryRequestSchema,
  dextradeSourceHistoryResultSchema,
  dextradeSourceHistoryMatchesRequest,
  dextradeSourceHistoryJson,
  dextradeSourceHistoryCsv,
} from "./dextrade-source-history";
import * as transport from "./https-source-transport.server";
const owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  now = 1790000000123;
const order = {
  id: "900719925474099312345",
  type: 0,
  status: 3,
  currency_pair_id: 1,
  type_trade: 0,
  pair: "BTCUSDT",
  volume: "5.00",
  volume_done: "0.123456789123456789",
  rate: "2.00",
  price: "10.00",
  price_done: "0.246913578246913578",
  time_create: 1553263975,
  time_done: 1553263999,
  commission: "0.48",
  pair_name: "BTCUSDT",
  currency_main_iso3: "BTC",
  currency_second_iso3: "USDT",
};
function input(patch: Record<string, unknown> = {}) {
  return {
    ownerId: owner,
    exchangeSlug: "dex-trade",
    symbol: "BTCUSDT",
    page: 1,
    credentials: {
      apiKey: "synthetic-dextrade-key",
      secret: "synthetic-dextrade-secret",
    },
    readOnlyConfirmation: true,
    ...patch,
  };
}
function harness(
  opts: {
    data?: unknown;
    body?: string;
    pagination?: unknown;
    status?: number;
    headers?: Record<string, string>;
  } = {},
) {
  const calls: {
      url: string;
      headers: Record<string, string>;
      body: string;
      init: RequestInit;
    }[] = [],
    budget = vi.fn().mockResolvedValue({ ok: true });
  const fetcher = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        headers: Object.fromEntries(new Headers(init?.headers)),
        body: String(init?.body),
        init: init!,
      });
      return new Response(
        opts.body ??
          JSON.stringify({
            status: true,
            data: {
              list: opts.data ?? [order],
              ...(Object.hasOwn(opts, "pagination")
                ? { pagination: opts.pagination }
                : {}),
            },
            token: "synthetic-dextrade-key",
          }),
        { status: opts.status ?? 200, headers: opts.headers },
      );
    },
  );
  return {
    calls,
    budget,
    fetcher,
    deps: {
      authenticatedOwnerId: owner,
      now: () => now,
      fetch: fetcher as typeof fetch,
      requestBudget: budget,
    },
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
describe("Dex-Trade source order history", () => {
  it("signs alphabetically sorted scalar values with a Python SHA256 vector, not HMAC", () => {
    expect(
      dextradeSourceSignature(
        {
          pair: "BTCUSDT",
          request_id: "1790000000123000",
          page: 3,
          limit: 100,
          format_number: 1,
        },
        "synthetic-dextrade-secret",
      ),
    ).toBe("f0403a904c9f0f98178ba68c1fea51ee7c34e5f1d6ce8799685272cc17ebeb72");
  });
  it("keeps request IDs increasing for same time and a backward clock", () => {
    const a = dextradeSourceRequestId(now),
      b = dextradeSourceRequestId(now),
      c = dextradeSourceRequestId(now - 1);
    expect(BigInt(b)).toBe(BigInt(a) + 1n);
    expect(BigInt(c)).toBe(BigInt(b) + 1n);
  });
  it("sends exactly one fixed POST with API-management token and documented headers only", async () => {
    const h = harness(),
      q = input({ page: 3 }),
      r = await readDextradeSourceHistory(q, h.deps),
      sent = JSON.parse(h.calls[0].body);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].url).toBe("https://api.dex-trade.com/v1/private/history");
    expect(sent).toEqual({
      format_number: 1,
      limit: 100,
      page: 3,
      pair: "BTCUSDT",
      request_id: expect.stringMatching(/^\d+$/),
    });
    expect(h.calls[0].headers).toMatchObject({
      "login-token": q.credentials.apiKey,
      "x-auth-sign": dextradeSourceSignature(sent, q.credentials.secret),
      "content-type": "application/json",
    });
    expect(h.calls[0].headers["x-auth-token"]).toBeUndefined();
    expect(h.calls[0].init).toMatchObject({
      method: "POST",
      cache: "no-store",
      redirect: "error",
      headers: {},
    });
    expect(h.budget).toHaveBeenCalledWith("dex-trade");
    expect(q.credentials.secret).toBe("synthetic-dextrade-secret");
    expect(r).toMatchObject({
      taxImport: false,
      coverage: "incomplete",
      connectorValidation: "synthetic-only",
      pagination: null,
      providerHasMore: null,
      nextPage: null,
      recordsTruncated: false,
    });
    expect(r.records[0]).toMatchObject({
      filledCost: order.price_done,
      commissionRatePercent: "0.48",
      fee: null,
      feeCurrency: null,
      timestamp: null,
      conversionBasis: "provider-format-number-unverified",
    });
  });
  it("reads the official formatted-number example with decimals exactly preserved", async () => {
    const body =
      '{"status":true,"data":{"list":[{"id":344026165,"type":0,"status":2,"currency_pair_id":1,"type_trade":0,"pair":"BTCUSDT","volume":5.00,"volume_done":1.00,"rate":2.00,"price":10.00,"price_done":2.00,"time_create":1553263975,"time_done":1553263999,"commission":0.48,"pair_name":"BTCUSDT","currency_main_iso3":"BTC","currency_second_iso3":"USDT"}]},"token":"XXXXXX"}';
    const r = await readDextradeSourceHistory(input(), harness({ body }).deps);
    expect(r.records[0]).toMatchObject({
      orderId: "344026165",
      orderAmount: "5.00",
      filledAmount: "1.00",
      orderPrice: "2.00",
      orderCost: "10.00",
      filledCost: "2.00",
      commissionRatePercent: "0.48",
      sourceTimeRaw: "1553263975",
      completedTimeRaw: "1553263999",
    });
    expect(r.pagination).toBeNull();
    expect(JSON.stringify(r)).not.toContain("XXXXXX");
    expect(r.records[0].jsonNumberPaths).toContain("/volume");
  });
  it("preserves long integer IDs, fractional lexemes, exponents and negative zero", async () => {
    const body = JSON.stringify({ status: true, data: { list: [order] } })
      .replace('"900719925474099312345"', "900719925474099312345")
      .replace('"0.123456789123456789"', "0.123456789123456789")
      .replace('"2.00"', "2.000e+0")
      .replace('"0.48"', "-0");
    const r = await readDextradeSourceHistory(input(), harness({ body }).deps);
    expect(r.records[0]).toMatchObject({
      orderId: order.id,
      filledAmount: order.volume_done,
      orderPrice: "2.000e+0",
      commissionRatePercent: "-0",
    });
    expect(r.records[0].jsonNumberPaths).toContain("/id");
  });
  it("preserves absent/empty fields and drops unapproved personal/provider token fields", async () => {
    const { volume, time_done, ...missing } = order;
    const r = await readDextradeSourceHistory(
      input(),
      harness({
        data: [
          {
            ...missing,
            commission: "",
            email: "private@example.test",
            token: "provider-auth-token",
          },
        ],
      }).deps,
    );
    expect(r.records[0]).toMatchObject({
      orderAmount: null,
      completedTimeRaw: null,
      commissionRatePercent: "",
      omittedFieldCount: 2,
    });
    expect(r.records[0].missingFields).toEqual(["volume", "time_done"]);
    expect(JSON.stringify(r)).not.toMatch(
      /private@example|provider-auth-token/,
    );
  });
  it.each([
    { page: 3, totalCountPage: 8 },
    { page: 3, totalCountPage: 3 },
  ])("retains actual optional pagination %j", async (pagination) => {
    const r = await readDextradeSourceHistory(
      input({ page: 3 }),
      harness({ pagination }).deps,
    );
    expect(r.pagination).toEqual(pagination);
    expect(r.providerHasMore).toBe(pagination.totalCountPage > 3);
    expect(r.nextPage).toBe(pagination.totalCountPage > 3 ? 4 : null);
    expect(r.coverage).toBe("incomplete");
  });
  it("accepts empty first page with zero provider pages without claiming full history", async () => {
    const r = await readDextradeSourceHistory(
      input(),
      harness({ data: [], pagination: { page: 1, totalCountPage: 0 } }).deps,
    );
    expect(r.records).toEqual([]);
    expect(r.providerHasMore).toBe(false);
    expect(r.coverage).toBe("incomplete");
  });
  it("does not infer next pages or ordering from a full list without pagination", async () => {
    const data = Array.from({ length: 100 }, (_, i) => ({
        ...order,
        id: String(i + 1),
      })),
      r = await readDextradeSourceHistory(input(), harness({ data }).deps);
    expect(r.recordsReceived).toBe(100);
    expect(r.pageLimitReached).toBe(true);
    expect(r.providerHasMore).toBeNull();
    expect(r.nextPage).toBeNull();
  });
  it.each([
    null,
    {},
    { page: 2, totalCountPage: 3 },
    { page: 1, totalCountPage: 0 },
    { page: "1", totalCountPage: 2 },
    { page: 1, totalCountPage: -1 },
    { page: 1, totalCountPage: 1.5 },
  ])(
    "rejects supplied malformed/mismatched pagination %j",
    async (pagination) => {
      await expect(
        readDextradeSourceHistory(input(), harness({ pagination }).deps),
      ).rejects.toMatchObject({ code: "invalid" });
    },
  );
  it.each([
    { page: 0 },
    { page: 1000001 },
    { page: 1.1 },
    { page: "1" },
    { symbol: "BTC/USDT" },
    { symbol: "btcUSDT" },
    { startDate: "2026-09-01" },
    { readOnlyConfirmation: false },
    { credentials: { apiKey: "short", secret: "secret" } },
    {
      credentials: {
        apiKey: "synthetic-dextrade-key",
        secret: "synthetic-dextrade-secret",
        passphrase: "extra",
      },
    },
  ])("rejects invalid scope before budget/network %j", async (patch) => {
    const h = harness();
    await expect(
      readDextradeSourceHistory(input(patch), h.deps),
    ).rejects.toMatchObject({ code: "input" });
    expect(h.budget).not.toHaveBeenCalled();
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it("rejects cross-owner and denied budgets before private dispatch", async () => {
    const h = harness();
    await expect(
      readDextradeSourceHistory(input({ ownerId: other }), h.deps),
    ).rejects.toMatchObject({ code: "owner" });
    expect(h.budget).not.toHaveBeenCalled();
    h.budget.mockResolvedValue({ ok: false });
    await expect(
      readDextradeSourceHistory(input(), h.deps),
    ).rejects.toMatchObject({ code: "rate" });
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it.each([
    { id: "bad" },
    { id: null },
    { pair: "ETHUSDT" },
    { currency_main_iso3: "ETH" },
    { volume: "NaN" },
    { commission: {} },
    { time_create: "synthetic-dextrade-secret" },
    { pair_name: "synthetic-dextrade-key" },
  ])("rejects bad rows or credential echoes %j", async (patch) => {
    await expect(
      readDextradeSourceHistory(
        input(),
        harness({ data: [{ ...order, ...patch }] }).deps,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("rejects duplicate orders without assuming sort order", async () => {
    await expect(
      readDextradeSourceHistory(
        input(),
        harness({ data: [order, order] }).deps,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it.each([
    "{}",
    '{"status":"true","data":{"list":[]}}',
    '{"status":true,"data":{"list":{}}}',
    '{"status":true,"data":{"list":[{"__proto__":{}}]}}',
    "bad json",
  ])("rejects invalid envelope %s", async (body) => {
    await expect(
      readDextradeSourceHistory(input(), harness({ body }).deps),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("sanitizes provider errors instead of retaining private content", async () => {
    await expect(
      readDextradeSourceHistory(
        input(),
        harness({
          body: '{"status":false,"error":"synthetic-dextrade-secret"}',
        }).deps,
      ),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: expect.not.stringContaining("synthetic-dextrade-secret"),
    });
  });
  it.each([
    [401, "credentials"],
    [403, "credentials"],
    [429, "rate"],
    [503, "unavailable"],
  ] as const)(
    "classifies HTTP %s without alternative header retries",
    async (status, code) => {
      const h = harness({ status });
      await expect(
        readDextradeSourceHistory(input(), h.deps),
      ).rejects.toMatchObject({ code });
      expect(h.calls).toHaveLength(1);
      expect(h.calls[0].init.headers).toEqual({});
    },
  );
  it("rejects redirects or mismatching response origins", async () => {
    const h = harness();
    h.fetcher.mockImplementation(async () => {
      const r = new Response("{}");
      Object.defineProperty(r, "url", {
        value: "https://other.example/private",
      });
      return r;
    });
    await expect(
      readDextradeSourceHistory(input(), h.deps),
    ).rejects.toMatchObject({ code: "unavailable" });
  });
  it.each(["1000001", "bad"])("bounds declared length %s", async (length) => {
    await expect(
      readDextradeSourceHistory(
        input(),
        harness({ headers: { "content-length": length } }).deps,
      ),
    ).rejects.toMatchObject({ code: "size" });
  });
  it("bounds streamed bytes and row counts", async () => {
    await expect(
      readDextradeSourceHistory(
        input(),
        harness({ body: " ".repeat(1000001) }).deps,
      ),
    ).rejects.toMatchObject({ code: "size" });
    await expect(
      readDextradeSourceHistory(
        input(),
        harness({ data: Array(101).fill(order) }).deps,
      ),
    ).rejects.toMatchObject({ code: "size" });
  });
  it("times out a stalled budget before the private call", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.budget.mockImplementation(() => new Promise(() => {}));
    const p = readDextradeSourceHistory(input(), h.deps),
      check = expect(p).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(30001);
    await check;
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it("cancels a late response after timeout and erases request headers", async () => {
    vi.useFakeTimers();
    const h = harness();
    let finish!: (r: Response) => void, init: RequestInit | undefined;
    h.fetcher.mockImplementation((_u, i) => {
      init = i;
      return new Promise((r) => {
        finish = r;
      });
    });
    const p = readDextradeSourceHistory(input(), h.deps),
      check = expect(p).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(30001);
    await check;
    expect(init?.headers).toEqual({});
    const cancel = vi.fn();
    finish(new Response(new ReadableStream({ cancel })));
    await vi.advanceTimersByTimeAsync(1);
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("aborts before dispatch and during a read", async () => {
    const h = harness(),
      c = new AbortController();
    c.abort();
    await expect(
      readDextradeSourceHistory(input(), { ...h.deps, signal: c.signal }),
    ).rejects.toMatchObject({ code: "aborted" });
    expect(h.fetcher).not.toHaveBeenCalled();
    const active = new AbortController();
    h.fetcher.mockImplementation(async () => {
      active.abort();
      return new Response("{}");
    });
    await expect(
      readDextradeSourceHistory(input(), { ...h.deps, signal: active.signal }),
    ).rejects.toMatchObject({ code: "aborted" });
  });
  it("binds result to owner, pair and requested page and catches tampering", async () => {
    const q = dextradeSourceHistoryRequestSchema.parse(input()),
      r = await readDextradeSourceHistory(q, harness().deps);
    expect(dextradeSourceHistoryMatchesRequest(r, q)).toBe(true);
    for (const patch of [
      { ownerId: other },
      { symbol: "ETHUSDT" },
      { page: 2 },
    ])
      expect(dextradeSourceHistoryMatchesRequest(r, { ...q, ...patch })).toBe(
        false,
      );
    for (const patch of [
      { recordsReceived: 3 },
      { pageLimitReached: true },
      { providerHasMore: true },
      { nextPage: 2 },
      { recordsTruncated: true },
      { records: [{ ...r.records[0], filledAmount: "99" }] },
      { records: [{ ...r.records[0], fee: "0" }] },
    ])
      expect(
        dextradeSourceHistoryResultSchema.safeParse({ ...r, ...patch }).success,
      ).toBe(false);
  });
  it("exports every row with explicit unknowns and formula-safe exact source values", async () => {
    const r = await readDextradeSourceHistory(
        input(),
        harness({ data: [{ ...order, time_create: "=FORMULA()" }] }).deps,
      ),
      csv = dextradeSourceHistoryCsv(r);
    expect(csv).toContain('"\'=FORMULA()"');
    expect(csv).toContain('"\'900719925474099312345"');
    expect(csv).toContain('"tax_import","false"');
    for (const x of [csv, dextradeSourceHistoryJson(r)])
      expect(x).not.toMatch(/synthetic-dextrade-key|synthetic-dextrade-secret/);
  });
  it("uses native HTTPS and does not pass credentials into Next fetch tracing", async () => {
    const h = harness(),
      native = vi
        .spyOn(transport, "fetchSourceHttps")
        .mockImplementation(h.fetcher as typeof fetch),
      global = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(Error("Forbidden global fetch"));
    const { fetch: _, ...deps } = h.deps;
    await readDextradeSourceHistory(input(), deps);
    expect(native).toHaveBeenCalledOnce();
    expect(global).not.toHaveBeenCalled();
  });
});
