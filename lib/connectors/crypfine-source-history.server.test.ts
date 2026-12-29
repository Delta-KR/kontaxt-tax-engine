import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readCrypfineSourceHistory,
  crypfineSourceSignature,
} from "./crypfine-source-history.server";
import {
  crypfineSourceHistoryResultSchema,
  crypfineSourceHistoryRequestSchema,
  crypfineSourceHistoryMatchesRequest,
  crypfineSourceHistoryJson,
  crypfineSourceHistoryCsv,
} from "./crypfine-source-history";
import * as transport from "./https-source-transport.server";
const owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  now = Date.parse("2026-09-16T00:00:00.123Z");
const order = {
  order_id: "900719925474099312345",
  base_asset: "BTC",
  quote_asset: "USDT",
  direction: "buy",
  quantity: "0",
  filled_quantity: "0.123456789123456789",
  amount: "12.3456789123456789",
  filled_amount: "12.3456789123456789",
  average_price: "",
  status: "Cancelled",
  order_time: 1789516800123,
  fee: "-0.000000000000000001",
  taker_fee_rate: "0.001",
  maker_fee_rate: "0.001",
  trade_pair_name: "BTC/USDT",
  price: "0",
  order_type: "market",
};
function input(patch: Record<string, unknown> = {}) {
  return {
    ownerId: owner,
    exchangeSlug: "crypfine",
    symbol: "BTC/USDT",
    nextOrderId: null,
    credentials: {
      apiKey: "synthetic-crypfine-key",
      secret: "synthetic-crypfine-secret",
    },
    readOnlyConfirmation: true,
    ...patch,
  };
}
function harness(
  opts: {
    data?: unknown;
    body?: string;
    status?: number;
    headers?: Record<string, string>;
  } = {},
) {
  const calls: {
      url: string;
      headers: Record<string, string>;
      init: RequestInit;
    }[] = [],
    budget = vi.fn().mockResolvedValue({ ok: true });
  const fetcher = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        headers: Object.fromEntries(new Headers(init?.headers)),
        init: init!,
      });
      return new Response(
        opts.body ?? JSON.stringify({ code: 200, data: opts.data ?? [order] }),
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
describe("Crypfine source order history", () => {
  it("uses the official request interface path with an independent Python HMAC vector", () => {
    expect(
      crypfineSourceSignature(
        "1789516800.123",
        "instrument_id=BTC%2FUSDT&next_order_id=900719925474099312344",
        "synthetic-crypfine-secret",
      ),
    ).toBe("7c6ae1f052ac49efe25957fbf9f7c507ae50ad00825d0453d88b1dfbd60c3e16");
  });
  it("reads the official cancelled-order example without inventing fills or fees", async () => {
    // Official closed_order_list example retrieved 2026-09-16, not a live account.
    const data = [
      {
        ...order,
        order_id: "2257617165786660864",
        quantity: "0.2",
        filled_quantity: "0",
        amount: "778.826",
        filled_amount: "0",
        price: "3894.13",
        order_time: 1642766677000,
        fee: "0",
        order_type: "limit",
      },
      {
        ...order,
        order_id: "2257617165715357696",
        quantity: "0.1",
        filled_quantity: "0",
        amount: "399.413",
        filled_amount: "0",
        price: "3994.13",
        order_time: 1642766677000,
        fee: "0",
        order_type: "limit",
      },
    ];
    const r = await readCrypfineSourceHistory(input(), harness({ data }).deps);
    expect(
      r.records.map((x) => [
        x.orderId,
        x.orderAmount,
        x.filledAmount,
        x.averagePrice,
        x.fee,
        x.feeCurrency,
      ]),
    ).toEqual([
      ["2257617165786660864", "0.2", "0", "", "0", null],
      ["2257617165715357696", "0.1", "0", "", "0", null],
    ]);
    expect(r.source).toMatchObject({
      origin: "https://openapi.crypfine.com",
      path: "/backend/exchange/spot/api/v1/spot/closed_order_list",
      signedPath: "/api/v1/spot/closed_order_list",
      signatureBasis: "official-request-interface-path",
    });
    expect(r.records[0].sourceTimeRaw).toBe("1642766677000");
    expect(r.nextOrderId).toBeNull();
    expect(r.providerHasMore).toBeNull();
    expect(r.connectorValidation).toBe("synthetic-only");
  });
  it("sends one fixed GET and clears temporary headers while preserving caller input", async () => {
    const h = harness(),
      q = input(),
      r = await readCrypfineSourceHistory(q, h.deps);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].url).toBe(
      "https://openapi.crypfine.com/backend/exchange/spot/api/v1/spot/closed_order_list?instrument_id=BTC%2FUSDT",
    );
    expect(h.calls[0].headers).toMatchObject({
      "access-key": q.credentials.apiKey,
      "access-timestamp": "1789516800.123",
      "access-sign": crypfineSourceSignature(
        "1789516800.123",
        "instrument_id=BTC%2FUSDT",
        q.credentials.secret,
      ),
    });
    expect(h.calls[0].init).toMatchObject({
      method: "GET",
      cache: "no-store",
      redirect: "error",
      headers: {},
    });
    expect(h.calls[0].init.body).toBeUndefined();
    expect(h.budget).toHaveBeenCalledWith("crypfine");
    expect(q.credentials.secret).toBe("synthetic-crypfine-secret");
    expect(r.source.signedPath).toBe("/api/v1/spot/closed_order_list");
    expect(r.taxImport).toBe(false);
    expect(r.records[0].orderAmount).toBe("0");
    expect(r.records[0].filledAmount).toBe(order.filled_quantity);
    expect(r.records[0].averagePrice).toBe("");
    expect(r.records[0].feeCurrency).toBeNull();
    expect(r.records[0].timestamp).toBeNull();
  });
  it("preserves long numeric lexemes, empty strings and fee rates separately from fee", async () => {
    const body = JSON.stringify({ code: 200, data: [order] })
        .replace('"900719925474099312345"', "900719925474099312345")
        .replace('"0.123456789123456789"', "0.123456789123456789"),
      r = await readCrypfineSourceHistory(input(), harness({ body }).deps);
    expect(r.records[0].orderId).toBe(order.order_id);
    expect(r.records[0].filledAmount).toBe(order.filled_quantity);
    expect(r.records[0].jsonNumberPaths).toEqual([
      "/order_id",
      "/filled_quantity",
      "/order_time",
    ]);
    expect(r.records[0].fee).toBe(order.fee);
    expect(r.records[0].makerFeeRate).toBe("0.001");
    expect(r.records[0].averagePrice).toBe("");
  });
  it("excludes personal fields and preserves missing quantities as null", async () => {
    const { quantity, order_time, fee, ...missing } = order,
      r = await readCrypfineSourceHistory(
        input(),
        harness({
          data: [
            {
              ...missing,
              email: "private@example.test",
              user_id: "private-account",
              token: "provider-token",
            },
          ],
        }).deps,
      );
    expect(r.records[0]).toMatchObject({
      orderAmount: null,
      fee: null,
      sourceTimeRaw: null,
      omittedFieldCount: 3,
    });
    expect(r.records[0].missingFields).toEqual([
      "quantity",
      "order_time",
      "fee",
    ]);
    expect(crypfineSourceHistoryJson(r)).not.toMatch(
      /private@example|private-account|provider-token/,
    );
  });
  it("preserves exact cursor arithmetic and binds subsequent page IDs", async () => {
    const data = Array.from({ length: 20 }, (_, i) => ({
        ...order,
        order_id: String(BigInt(order.order_id) - BigInt(i)),
      })),
      r = await readCrypfineSourceHistory(input(), harness({ data }).deps);
    expect(r.nextOrderId).toBe("900719925474099312325");
    expect(r.pageLimitReached).toBe(true);
    expect(r.coverage).toBe("incomplete");
    const q = input({ nextOrderId: r.nextOrderId }),
      h = harness({ data: [{ ...order, order_id: r.nextOrderId }] });
    const page = await readCrypfineSourceHistory(q, h.deps);
    expect(h.calls[0].url).toContain("&next_order_id=900719925474099312325");
    expect(page.scope.nextOrderId).toBe(r.nextOrderId);
    expect(page.nextOrderId).toBeNull();
    expect(page.providerHasMore).toBeNull();
  });
  it.each([{ data: [] }, { data: [{ ...order, order_id: "0" }] }])(
    "never claims complete history for empty/terminal-looking pages",
    async ({ data }) => {
      const r = await readCrypfineSourceHistory(
        input(),
        harness({ data }).deps,
      );
      expect(r.coverage).toBe("incomplete");
      expect(r.providerHasMore).toBeNull();
      expect(r.nextOrderId).toBeNull();
    },
  );
  it.each([
    { symbol: "BTC-USDT" },
    { symbol: "BTC/BTC" },
    { nextOrderId: "1e5" },
    { nextOrderId: "-1" },
    { nextOrderId: "01" },
    { startDate: "2026-09-01" },
    { readOnlyConfirmation: false },
    { credentials: { apiKey: "key", secret: "secret" } },
    {
      credentials: {
        apiKey: "synthetic-crypfine-key",
        secret: "synthetic-crypfine-secret",
        passphrase: "unsupported",
      },
    },
  ])("rejects invalid scope before budget/network %j", async (patch) => {
    const h = harness();
    await expect(
      readCrypfineSourceHistory(input(patch), h.deps),
    ).rejects.toMatchObject({ code: "input" });
    expect(h.budget).not.toHaveBeenCalled();
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it("rejects owner and budget failures before private dispatch", async () => {
    const h = harness();
    await expect(
      readCrypfineSourceHistory(input({ ownerId: other }), h.deps),
    ).rejects.toMatchObject({ code: "owner" });
    expect(h.budget).not.toHaveBeenCalled();
    h.budget.mockResolvedValue({ ok: false });
    await expect(
      readCrypfineSourceHistory(input(), h.deps),
    ).rejects.toMatchObject({ code: "rate" });
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it.each([
    { order_id: "bad" },
    { base_asset: "ETH" },
    { trade_pair_name: "ETH/USDT" },
    { order_id: null },
    { quantity: "NaN" },
    { order_time: "synthetic-crypfine-secret" },
    { fee: { value: 1 } },
  ])(
    "rejects malformed, different-pair or reflected private fields %j",
    async (patch) => {
      await expect(
        readCrypfineSourceHistory(
          input(),
          harness({ data: [{ ...order, ...patch }] }).deps,
        ),
      ).rejects.toMatchObject({ code: "invalid" });
    },
  );
  it.each([
    { data: [order, order] },
    { data: [{ ...order, order_id: "1" }, order] },
  ])("rejects duplicate or ascending order IDs", async ({ data }) => {
    await expect(
      readCrypfineSourceHistory(input(), harness({ data }).deps),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("rejects a response beyond the requested cursor", async () => {
    await expect(
      readCrypfineSourceHistory(input({ nextOrderId: "1" }), harness().deps),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it.each([
    "{}",
    '{"code":200,"data":{}}',
    '{"code":"200","data":[]}',
    '{"code":200,"data":[{"__proto__":{}}]}',
    "bad json",
  ])(
    "rejects invalid envelopes without leaking provider content",
    async (body) => {
      await expect(
        readCrypfineSourceHistory(input(), harness({ body }).deps),
      ).rejects.toMatchObject({ code: "invalid" });
    },
  );
  it("does not accept provider error bodies as data", async () => {
    await expect(
      readCrypfineSourceHistory(
        input(),
        harness({ body: '{"code":10001,"msg":"synthetic-crypfine-secret"}' })
          .deps,
      ),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: expect.not.stringContaining("synthetic-crypfine-secret"),
    });
  });
  it.each([
    [401, "credentials"],
    [403, "credentials"],
    [429, "rate"],
    [503, "unavailable"],
  ] as const)("classifies HTTP %s and clears headers", async (status, code) => {
    const h = harness({ status });
    await expect(
      readCrypfineSourceHistory(input(), h.deps),
    ).rejects.toMatchObject({ code });
    expect(h.calls[0].init.headers).toEqual({});
  });
  it("rejects redirects or mismatching response URLs", async () => {
    const h = harness();
    h.fetcher.mockImplementation(async () => {
      const r = new Response("{}");
      Object.defineProperty(r, "url", {
        value: "https://other.example/private",
      });
      return r;
    });
    await expect(
      readCrypfineSourceHistory(input(), h.deps),
    ).rejects.toMatchObject({ code: "unavailable" });
  });
  it.each(["1000001", "bad"])(
    "rejects invalid or excessive declared length %s",
    async (length) => {
      await expect(
        readCrypfineSourceHistory(
          input(),
          harness({ headers: { "content-length": length } }).deps,
        ),
      ).rejects.toMatchObject({ code: "size" });
    },
  );
  it("bounds streamed bytes and excessive row count", async () => {
    await expect(
      readCrypfineSourceHistory(
        input(),
        harness({ body: " ".repeat(1_000_001) }).deps,
      ),
    ).rejects.toMatchObject({ code: "size" });
    await expect(
      readCrypfineSourceHistory(
        input(),
        harness({ data: Array(21).fill(order) }).deps,
      ),
    ).rejects.toMatchObject({ code: "size" });
  });
  it("times out a hanging budget without network or unhandled late work", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.budget.mockImplementation(() => new Promise(() => {}));
    const p = readCrypfineSourceHistory(input(), h.deps),
      check = expect(p).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(30_001);
    await check;
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it("cancels a late response after deadline and clears captured headers", async () => {
    vi.useFakeTimers();
    const h = harness();
    let finish!: (r: Response) => void, init: RequestInit | undefined;
    h.fetcher.mockImplementation((_u, i) => {
      init = i;
      return new Promise((r) => {
        finish = r;
      });
    });
    const p = readCrypfineSourceHistory(input(), h.deps),
      check = expect(p).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(30_001);
    await check;
    expect(init?.headers).toEqual({});
    const cancel = vi.fn();
    finish(new Response(new ReadableStream({ cancel })));
    await vi.advanceTimersByTimeAsync(1);
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("rejects pre-aborted reads without budget or network", async () => {
    const h = harness(),
      c = new AbortController();
    c.abort();
    await expect(
      readCrypfineSourceHistory(input(), { ...h.deps, signal: c.signal }),
    ).rejects.toMatchObject({ code: "aborted" });
    expect(h.budget).not.toHaveBeenCalled();
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it("discards an externally aborted request", async () => {
    const h = harness(),
      c = new AbortController();
    h.fetcher.mockImplementation(async () => {
      c.abort();
      return new Response("{}");
    });
    await expect(
      readCrypfineSourceHistory(input(), { ...h.deps, signal: c.signal }),
    ).rejects.toMatchObject({ code: "aborted" });
  });
  it("binds owner/symbol/cursor and rejects tampered results without throwing BigInt", async () => {
    const q = crypfineSourceHistoryRequestSchema.parse(input()),
      r = await readCrypfineSourceHistory(q, harness().deps);
    expect(crypfineSourceHistoryMatchesRequest(r, q)).toBe(true);
    for (const patch of [
      { ownerId: other },
      { symbol: "ETH/USDT" },
      { nextOrderId: "1" },
    ])
      expect(crypfineSourceHistoryMatchesRequest(r, { ...q, ...patch })).toBe(
        false,
      );
    for (const patch of [
      { scope: { ...r.scope, nextOrderId: "not-an-id" } },
      { records: [{ ...r.records[0], orderId: "not-an-id" }] },
      { nextOrderId: "123" },
      { pageLimitReached: true },
      { records: [{ ...r.records[0], filledAmount: "99" }] },
    ])
      expect(
        crypfineSourceHistoryResultSchema.safeParse({ ...r, ...patch }).success,
      ).toBe(false);
  });
  it("exports unknowns and protected original values without credentials", async () => {
    const r = await readCrypfineSourceHistory(
        input(),
        harness({ data: [{ ...order, order_time: "=FORMULA()" }] }).deps,
      ),
      csv = crypfineSourceHistoryCsv(r);
    expect(csv).toContain('"\'=FORMULA()"');
    expect(csv).toContain('"\'900719925474099312345"');
    expect(csv).toContain('"tax_import","false"');
    expect(csv).toContain('"coverage","incomplete"');
    for (const s of [csv, crypfineSourceHistoryJson(r)])
      expect(s).not.toMatch(/synthetic-crypfine-key|synthetic-crypfine-secret/);
  });
  it("uses native HTTPS instead of Next patched fetch", async () => {
    const h = harness(),
      native = vi
        .spyOn(transport, "fetchSourceHttps")
        .mockImplementation(h.fetcher as typeof fetch),
      global = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(Error("No global fetch"));
    const { fetch: _, ...deps } = h.deps;
    await readCrypfineSourceHistory(input(), deps);
    expect(native).toHaveBeenCalledOnce();
    expect(global).not.toHaveBeenCalled();
  });
});
