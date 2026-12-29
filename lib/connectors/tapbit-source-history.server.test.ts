import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readTapbitSourceHistory,
  tapbitSourceSignature,
} from "./tapbit-source-history.server";
import {
  tapbitSourceHistoryResultSchema,
  tapbitSourceHistoryRequestSchema,
  tapbitSourceHistoryMatchesRequest,
  tapbitSourceHistoryJson,
  tapbitSourceHistoryCsv,
} from "./tapbit-source-history";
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
    exchangeSlug: "tapbit",
    symbol: "BTC/USDT",
    nextOrderId: null,
    credentials: {
      apiKey: "synthetic-tapbit-key",
      secret: "synthetic-tapbit-secret",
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
describe("Tapbit source order history", () => {
  it("uses the official logical signing path corroborated by pinned independent client source", () => {
    expect(
      tapbitSourceSignature(
        "1789516800.123",
        "instrument_id=BTC%2FUSDT&next_order_id=900719925474099312344",
        "synthetic-tapbit-secret",
      ),
    ).toBe("089b48770617e472256d32acc060d48f6d3855f038b4b3f16d5cd47c4ff213ba");
  });
  it("sends one fixed GET and clears temporary headers while preserving caller input", async () => {
    const h = harness(),
      q = input(),
      r = await readTapbitSourceHistory(q, h.deps);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].url).toBe(
      "https://openapi.tapbit.com/spot-v2/api/v1/spot/closed_order_list?instrument_id=BTC%2FUSDT",
    );
    expect(h.calls[0].headers).toMatchObject({
      "access-key": q.credentials.apiKey,
      "access-timestamp": "1789516800.123",
      "access-sign": tapbitSourceSignature(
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
    expect(h.budget).toHaveBeenCalledWith("tapbit");
    expect(q.credentials.secret).toBe("synthetic-tapbit-secret");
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
      r = await readTapbitSourceHistory(input(), harness({ body }).deps);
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
      r = await readTapbitSourceHistory(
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
    expect(tapbitSourceHistoryJson(r)).not.toMatch(
      /private@example|private-account|provider-token/,
    );
  });
  it("preserves exact cursor arithmetic and binds subsequent page IDs", async () => {
    const data = Array.from({ length: 20 }, (_, i) => ({
        ...order,
        order_id: String(BigInt(order.order_id) - BigInt(i)),
      })),
      r = await readTapbitSourceHistory(input(), harness({ data }).deps);
    expect(r.nextOrderId).toBe("900719925474099312325");
    expect(r.pageLimitReached).toBe(true);
    expect(r.coverage).toBe("incomplete");
    const q = input({ nextOrderId: r.nextOrderId }),
      h = harness({ data: [{ ...order, order_id: r.nextOrderId }] });
    const page = await readTapbitSourceHistory(q, h.deps);
    expect(h.calls[0].url).toContain("&next_order_id=900719925474099312325");
    expect(page.scope.nextOrderId).toBe(r.nextOrderId);
    expect(page.nextOrderId).toBeNull();
    expect(page.providerHasMore).toBeNull();
  });
  it.each([{ data: [] }, { data: [{ ...order, order_id: "0" }] }])(
    "never claims complete history for empty/terminal-looking pages",
    async ({ data }) => {
      const r = await readTapbitSourceHistory(input(), harness({ data }).deps);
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
        apiKey: "synthetic-tapbit-key",
        secret: "synthetic-tapbit-secret",
        passphrase: "unsupported",
      },
    },
  ])("rejects invalid scope before budget/network %j", async (patch) => {
    const h = harness();
    await expect(
      readTapbitSourceHistory(input(patch), h.deps),
    ).rejects.toMatchObject({ code: "input" });
    expect(h.budget).not.toHaveBeenCalled();
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it("rejects owner and budget failures before private dispatch", async () => {
    const h = harness();
    await expect(
      readTapbitSourceHistory(input({ ownerId: other }), h.deps),
    ).rejects.toMatchObject({ code: "owner" });
    expect(h.budget).not.toHaveBeenCalled();
    h.budget.mockResolvedValue({ ok: false });
    await expect(
      readTapbitSourceHistory(input(), h.deps),
    ).rejects.toMatchObject({ code: "rate" });
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it.each([
    { order_id: "bad" },
    { base_asset: "ETH" },
    { trade_pair_name: "ETH/USDT" },
    { order_id: null },
    { quantity: "NaN" },
    { order_time: "synthetic-tapbit-secret" },
    { fee: { value: 1 } },
  ])(
    "rejects malformed, different-pair or reflected private fields %j",
    async (patch) => {
      await expect(
        readTapbitSourceHistory(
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
      readTapbitSourceHistory(input(), harness({ data }).deps),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("rejects a response beyond the requested cursor", async () => {
    await expect(
      readTapbitSourceHistory(input({ nextOrderId: "1" }), harness().deps),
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
        readTapbitSourceHistory(input(), harness({ body }).deps),
      ).rejects.toMatchObject({ code: "invalid" });
    },
  );
  it("does not accept provider error bodies as data", async () => {
    await expect(
      readTapbitSourceHistory(
        input(),
        harness({ body: '{"code":10001,"msg":"synthetic-tapbit-secret"}' })
          .deps,
      ),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: expect.not.stringContaining("synthetic-tapbit-secret"),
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
      readTapbitSourceHistory(input(), h.deps),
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
      readTapbitSourceHistory(input(), h.deps),
    ).rejects.toMatchObject({ code: "unavailable" });
  });
  it.each(["1000001", "bad"])(
    "rejects invalid or excessive declared length %s",
    async (length) => {
      await expect(
        readTapbitSourceHistory(
          input(),
          harness({ headers: { "content-length": length } }).deps,
        ),
      ).rejects.toMatchObject({ code: "size" });
    },
  );
  it("bounds streamed bytes and excessive row count", async () => {
    await expect(
      readTapbitSourceHistory(
        input(),
        harness({ body: " ".repeat(1_000_001) }).deps,
      ),
    ).rejects.toMatchObject({ code: "size" });
    await expect(
      readTapbitSourceHistory(
        input(),
        harness({ data: Array(21).fill(order) }).deps,
      ),
    ).rejects.toMatchObject({ code: "size" });
  });
  it("times out a hanging budget without network or unhandled late work", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.budget.mockImplementation(() => new Promise(() => {}));
    const p = readTapbitSourceHistory(input(), h.deps),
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
    const p = readTapbitSourceHistory(input(), h.deps),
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
      readTapbitSourceHistory(input(), { ...h.deps, signal: c.signal }),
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
      readTapbitSourceHistory(input(), { ...h.deps, signal: c.signal }),
    ).rejects.toMatchObject({ code: "aborted" });
  });
  it("binds owner/symbol/cursor and rejects tampered results without throwing BigInt", async () => {
    const q = tapbitSourceHistoryRequestSchema.parse(input()),
      r = await readTapbitSourceHistory(q, harness().deps);
    expect(tapbitSourceHistoryMatchesRequest(r, q)).toBe(true);
    for (const patch of [
      { ownerId: other },
      { symbol: "ETH/USDT" },
      { nextOrderId: "1" },
    ])
      expect(tapbitSourceHistoryMatchesRequest(r, { ...q, ...patch })).toBe(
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
        tapbitSourceHistoryResultSchema.safeParse({ ...r, ...patch }).success,
      ).toBe(false);
  });
  it("exports unknowns and protected original values without credentials", async () => {
    const r = await readTapbitSourceHistory(
        input(),
        harness({ data: [{ ...order, order_time: "=FORMULA()" }] }).deps,
      ),
      csv = tapbitSourceHistoryCsv(r);
    expect(csv).toContain('"\'=FORMULA()"');
    expect(csv).toContain('"\'900719925474099312345"');
    expect(csv).toContain('"tax_import","false"');
    expect(csv).toContain('"coverage","incomplete"');
    for (const s of [csv, tapbitSourceHistoryJson(r)])
      expect(s).not.toMatch(/synthetic-tapbit-key|synthetic-tapbit-secret/);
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
    await readTapbitSourceHistory(input(), deps);
    expect(native).toHaveBeenCalledOnce();
    expect(global).not.toHaveBeenCalled();
  });
});
