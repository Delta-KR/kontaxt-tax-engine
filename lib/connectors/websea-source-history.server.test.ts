import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readWebseaSourceHistory,
  webseaSourceSignature,
} from "./websea-source-history.server";
import {
  webseaSourceHistoryRequestSchema,
  webseaSourceHistoryResultSchema,
  webseaSourceHistoryMatchesRequest,
  webseaSourceHistoryJson,
  webseaSourceHistoryCsv,
} from "./websea-source-history";
import * as transport from "./https-source-transport.server";
const owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  now = Date.parse("2026-09-16T00:00:00Z");
const order = {
  order_id: "900719925474099312345",
  order_sn: "BL900719925474099312345",
  symbol: "BTC-USDT",
  ctime: "2026-09-16 01:02:03",
  type: 1,
  side: "buy",
  price: "0",
  number: "0",
  total_price: "9007199254740993.123456789123456789",
  deal_number: "0.123456789123456789",
  deal_price: "100.123456789123456789",
  status: 2,
};
const fill = {
  id: "900719925474099398765",
  ctime: "2026-09-16 01:02:04",
  price: "100.123456789123456789",
  number: "0.123456789123456789",
  total_price: "12.3456789123456789",
  fee: "-0.000000000000000001",
};
function input(patch: Record<string, unknown> = {}) {
  return {
    ownerId: owner,
    exchangeSlug: "websea",
    symbol: "BTC-USDT",
    credentials: { apiKey: "57ba172a6be125c", secret: "ca2f449826f9980ca" },
    readOnlyConfirmation: true,
    ...patch,
  };
}
function harness(
  options: {
    orders?: unknown;
    fills?: unknown;
    orderBody?: string;
    fillBody?: string;
    detailOrderSn?: string;
    detailStatus?: number;
    detailHeaders?: Record<string, string>;
  } = {},
) {
  const calls: {
      url: string;
      headers: Record<string, string>;
      init: RequestInit;
    }[] = [],
    budget = vi.fn().mockResolvedValue({ ok: true });
  let nonce = 0;
  const fetcher = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        headers: Object.fromEntries(new Headers(init?.headers)),
        init: init!,
      });
      const parsed = new URL(String(url));
      return parsed.pathname.endsWith("/history")
        ? new Response(
            options.orderBody ??
              JSON.stringify({
                errno: 0,
                errmsg: "success",
                result: options.orders ?? [order],
              }),
          )
        : new Response(
            options.fillBody ??
              JSON.stringify({
                errno: 0,
                errmsg: "success",
                result: {
                  order_sn:
                    options.detailOrderSn ??
                    parsed.searchParams.get("order_sn"),
                  trades: options.fills ?? [fill],
                },
              }),
            {
              status: options.detailStatus ?? 200,
              headers: options.detailHeaders,
            },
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
      requestBudget: budget,
      nonceSuffix: () => `sample${nonce++}`,
      fetch: fetcher as typeof fetch,
    },
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
describe("Websea conditional source history", () => {
  it("matches the published signature and rejects competing ASCII preimages", () => {
    expect(
      webseaSourceSignature(
        "57ba172a6be125c",
        "ca2f449826f9980ca",
        "1534927978_ab43c",
        { symbol: "BTC-USDT", type: "1" },
      ),
    ).toBe("731faa3d170bb746a767cea58ae563830594e1fe");
    expect(() =>
      webseaSourceSignature("ZZZZZZZZ", "aaaaaaaa", "1534927978_ab43c", {
        symbol: "BTC-USDT",
        limit: "100",
      }),
    ).toThrow(expect.objectContaining({ code: "signature-conflict" }));
    expect(() => webseaSourceSignature("é", "secret", "nonce", {})).toThrow(
      expect.objectContaining({ code: "input" }),
    );
  });
  it("reads only fixed HTTPS GET account paths with no date, paging or write parameters", async () => {
    const h = harness(),
      q = input(),
      r = await readWebseaSourceHistory(q, h.deps);
    expect(h.calls.map((c) => c.url)).toEqual([
      "https://oapi.websea.com/v1/spot/orders/history?symbol=BTC-USDT&limit=100",
      "https://oapi.websea.com/v1/spot/order/trades?order_sn=BL900719925474099312345",
    ]);
    expect(h.calls[0].headers.token).toBe(q.credentials.apiKey);
    expect(h.calls[0].headers.nonce).toBe("1789516800_sample0");
    expect(h.calls[1].headers.nonce).toBe("1789516800_sample1");
    for (const c of h.calls) {
      expect(c.init).toMatchObject({
        method: "GET",
        redirect: "error",
        cache: "no-store",
        headers: {},
      });
      expect(c.init.body).toBeUndefined();
    }
    expect(h.budget).toHaveBeenCalledTimes(2);
    expect(h.budget).toHaveBeenCalledWith("websea");
    expect(q.credentials.secret).toBe("ca2f449826f9980ca");
    expect(r.source.signatureBasis).toBe("ascii-official-preimages-agree");
    expect(r.taxImport).toBe(false);
    expect(r.records[0].orderAmount).toBe("0");
    expect(r.records[0].fills![0].amount).toBe(fill.number);
    expect(r.records[0].fills![0].feeCurrency).toBeNull();
    expect(r.records[0].timestamp).toBeNull();
  });
  it("rejects ambiguous signatures before budget or network, without trying alternate algorithms", async () => {
    const h = harness();
    await expect(
      readWebseaSourceHistory(
        input({ credentials: { apiKey: "ZZZZZZZZ", secret: "aaaaaaaa" } }),
        h.deps,
      ),
    ).rejects.toMatchObject({ code: "signature-conflict" });
    expect(h.calls).toHaveLength(0);
    expect(h.budget).not.toHaveBeenCalled();
  });
  it("preserves numeric lexemes and order aggregates separately from fills", async () => {
    const orderBody = JSON.stringify({ errno: 0, result: [order] })
      .replace('"900719925474099312345"', "900719925474099312345")
      .replace(
        '"9007199254740993.123456789123456789"',
        "9007199254740993.123456789123456789",
      );
    const fillBody = JSON.stringify({
      errno: 0,
      result: { order_sn: order.order_sn, trades: [fill] },
    })
      .replace('"900719925474099398765"', "900719925474099398765")
      .replace('"0.123456789123456789"', "0.123456789123456789");
    const r = await readWebseaSourceHistory(
        input(),
        harness({ orderBody, fillBody }).deps,
      ),
      o = r.records[0];
    expect(o.orderId).toBe(order.order_id);
    expect(o.orderCost).toBe(order.total_price);
    expect(o.jsonNumberPaths).toContain("/total_price");
    expect(o.fills![0].amount).toBe(fill.number);
    expect(o.fills![0].jsonNumberPaths).toContain("/number");
    expect(o.fills![0].sourceId).toContain(":trade:900719925474099398765");
  });
  it("excludes unrelated personal fields and credential fields from exports", async () => {
    const r = await readWebseaSourceHistory(
      input(),
      harness({
        orders: [
          { ...order, email: "person@example.test", Token: "sensitive-token" },
        ],
        fills: [{ ...fill, counterparty: "private-counterparty" }],
      }).deps,
    );
    for (const output of [
      webseaSourceHistoryJson(r),
      webseaSourceHistoryCsv(r),
    ])
      expect(output).not.toMatch(
        /person@example|sensitive-token|private-counterparty|ca2f449826f9980ca/,
      );
    expect(r.records[0].omittedFieldCount).toBe(2);
    expect(r.records[0].fills![0].omittedFieldCount).toBe(1);
  });
  it("keeps missing amount, fees and timestamps null", async () => {
    const r = await readWebseaSourceHistory(
      input(),
      harness({
        orders: [{ order_id: 1, order_sn: "BL1", symbol: "BTC-USDT" }],
        fills: [{ id: 2 }],
      }).deps,
    );
    expect(r.records[0]).toMatchObject({
      orderAmount: null,
      orderCost: null,
      side: null,
      sourceTimeRaw: null,
    });
    expect(r.records[0].fills![0]).toMatchObject({
      amount: null,
      fee: null,
      sourceTimeRaw: null,
    });
  });
  it.each([
    { ownerId: other },
    { symbol: "BTC/USDT" },
    { symbol: "BTC-BTC" },
    { readOnlyConfirmation: false },
    { startDate: "2026-09-01" },
    { url: "https://elsewhere.test" },
    { credentials: { apiKey: "short", secret: "short" } },
  ])("rejects invalid requests before dispatch %j", async (patch) => {
    const h = harness();
    await expect(
      readWebseaSourceHistory(input(patch), h.deps),
    ).rejects.toMatchObject({ code: patch.ownerId ? "owner" : "input" });
    expect(h.calls).toHaveLength(0);
  });
  it.each([
    { symbol: "ETH-USDT" },
    { order_sn: "../path" },
    { order_id: "bad" },
    { number: "not-number" },
    { side: {} },
    { ctime: "ca2f449826f9980ca" },
  ])("rejects wrong-market or malformed order fields %j", async (patch) => {
    const h = harness({ orders: [{ ...order, ...patch }] });
    await expect(
      readWebseaSourceHistory(input(), h.deps),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(h.calls).toHaveLength(1);
  });
  it.each([
    "{",
    '{"errno":0,"result":{}}',
    '{"errno":401,"errmsg":"private key detail","result":[]}',
    '{"errno":0,"result":[{"__proto__":{}}]}',
  ])("rejects an unexpected order envelope %s", async (orderBody) => {
    await expect(
      readWebseaSourceHistory(input(), harness({ orderBody }).deps),
    ).rejects.toBeInstanceOf(Error);
  });
  it("rejects duplicate parent identifiers before expanding any detail", async () => {
    const h = harness({ orders: [order, order] });
    await expect(
      readWebseaSourceHistory(input(), h.deps),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(h.calls).toHaveLength(1);
  });
  it("limits order pages and details while keeping unqueried fills unknown", async () => {
    const orders = Array.from({ length: 100 }, (_, i) => ({
        ...order,
        order_id: String(i + 1),
        order_sn: `BL${i + 1}`,
      })),
      h = harness({ orders }),
      r = await readWebseaSourceHistory(input(), h.deps);
    expect(h.calls).toHaveLength(6);
    expect(r.coverage).toMatchObject({
      ordersReceived: 100,
      pageLimitReached: true,
      detailsRequested: 5,
      detailsRead: 5,
      detailsNotRequested: 95,
      complete: false,
      providerHasMore: null,
    });
    expect(r.records[5].fills).toBeNull();
    expect(r.records[5].detail.issue).toBe("scope-limit");
    await expect(
      readWebseaSourceHistory(
        input(),
        harness({
          orders: [...orders, { ...order, order_id: "101", order_sn: "BL101" }],
        }).deps,
      ),
    ).rejects.toMatchObject({ code: "size" });
  });
  it("does not infer empty pages or empty detail arrays as complete account history", async () => {
    const h = harness({ orders: [] }),
      r = await readWebseaSourceHistory(input(), h.deps);
    expect(h.calls).toHaveLength(1);
    expect(r.coverage.complete).toBe(false);
    const detail = await readWebseaSourceHistory(
      input(),
      harness({ fills: [] }).deps,
    );
    expect(detail.records[0].fills).toEqual([]);
    expect(detail.coverage.complete).toBe(false);
  });
  it("retains parent orders and marks mismatched or missing detail rows unknown", async () => {
    for (const options of [
      { detailOrderSn: "OTHER" },
      { fills: {} },
      { fills: [{ ...fill, id: null }] },
      { fills: [fill, fill] },
      { fillBody: "{}" },
    ]) {
      const r = await readWebseaSourceHistory(input(), harness(options).deps);
      expect(r.records[0].fills).toBeNull();
      expect(r.records[0].detail).toMatchObject({
        status: "failed",
        issue: "invalid",
        attempted: true,
      });
      expect(r.coverage.detailsRead).toBe(0);
    }
  });
  it("validates truncated rows and discloses counts in downloads", async () => {
    const fills = Array.from({ length: 101 }, (_, i) => ({
        ...fill,
        id: String(i + 1),
      })),
      r = await readWebseaSourceHistory(input(), harness({ fills }).deps);
    expect(r.records[0].fills).toHaveLength(100);
    expect(r.coverage).toMatchObject({
      fillsReceived: 101,
      fillsReturned: 100,
      fillsTruncated: true,
    });
    expect(JSON.parse(webseaSourceHistoryJson(r)).coverage.fillsTruncated).toBe(
      true,
    );
    const bad = await readWebseaSourceHistory(
      input(),
      harness({ fills: [...fills, { ...fill, id: "bad" }] }).deps,
    );
    expect(bad.records[0].fills).toBeNull();
    expect(bad.records[0].detail.issue).toBe("invalid");
  });
  it.each([
    [401, "credentials"],
    [403, "credentials"],
    [429, "rate"],
    [503, "unavailable"],
  ])(
    "retains order evidence and sanitizes detail HTTP %i",
    async (status, issue) => {
      const h = harness({
          detailStatus: status as number,
          fillBody: "private response with ca2f449826f9980ca",
        }),
        r = await readWebseaSourceHistory(input(), h.deps);
      expect(r.records[0].detail.issue).toBe(issue);
      expect(webseaSourceHistoryJson(r)).not.toContain("private response");
      expect(h.calls[1].init.headers).toEqual({});
    },
  );
  it("counts actual network requests when budget stops before details", async () => {
    const h = harness();
    h.budget
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValue({ ok: false });
    const r = await readWebseaSourceHistory(input(), h.deps);
    expect(r.requestsMade).toBe(1);
    expect(r.coverage.detailsRequested).toBe(0);
    expect(r.records[0].detail).toMatchObject({
      status: "failed",
      issue: "rate",
      attempted: false,
    });
  });
  it("does not dispatch a used nonce again", async () => {
    const h = harness(),
      r = await readWebseaSourceHistory(input(), {
        ...h.deps,
        nonceSuffix: () => "repeated",
      });
    expect(h.calls).toHaveLength(1);
    expect(r.records[0].detail).toMatchObject({
      status: "failed",
      issue: "invalid",
      attempted: false,
    });
  });
  it("retains previous detail evidence and last successful response time after failure", async () => {
    const h = harness({
        orders: [
          order,
          { ...order, order_id: "2", order_sn: "BL2" },
          { ...order, order_id: "3", order_sn: "BL3" },
        ],
      }),
      original = h.fetcher.getMockImplementation()!;
    let stamp = now;
    h.fetcher.mockImplementation(async (url, init) => {
      stamp += 1000;
      if (String(url).includes("order_sn=BL2"))
        throw Error("private diagnostic");
      return original(url, init);
    });
    const r = await readWebseaSourceHistory(input(), {
      ...h.deps,
      now: () => stamp,
    });
    expect(r.records[0].fills).toHaveLength(1);
    expect(r.records[1].detail.status).toBe("failed");
    expect(r.records[2].detail.status).toBe("not-requested");
    expect(r.fetchedAt).toBe(new Date(now + 2000).toISOString());
    expect(r.completedAt).toBe(new Date(now + 3000).toISOString());
  });
  it("preserves orders at the total deadline and cancels a late response body", async () => {
    vi.useFakeTimers();
    const h = harness();
    let finish!: (r: Response) => void;
    h.fetcher
      .mockImplementationOnce(
        async () => new Response(JSON.stringify({ errno: 0, result: [order] })),
      )
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            finish = r;
          }),
      );
    const r = readWebseaSourceHistory(input(), h.deps);
    await vi.advanceTimersByTimeAsync(30_001);
    const result = await r;
    expect(result.records[0].detail.issue).toBe("timeout");
    const cancel = vi.fn();
    finish(new Response(new ReadableStream({ cancel })));
    await vi.advanceTimersByTimeAsync(1);
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("discards a deliberately aborted read rather than returning partial data", async () => {
    const h = harness(),
      controller = new AbortController();
    h.fetcher
      .mockImplementationOnce(
        async () => new Response(JSON.stringify({ errno: 0, result: [order] })),
      )
      .mockImplementationOnce(async () => {
        controller.abort();
        return new Response("{}");
      });
    await expect(
      readWebseaSourceHistory(input(), {
        ...h.deps,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "aborted" });
  });
  it.each(["1000001", "bad"])(
    "rejects excessive or invalid detail Content-Length %s with parent data retained",
    async (length) => {
      const r = await readWebseaSourceHistory(
        input(),
        harness({ detailHeaders: { "content-length": length } }).deps,
      );
      expect(r.records[0].detail.issue).toBe("size");
    },
  );
  it("bounds a streamed detail body without a declared length", async () => {
    const r = await readWebseaSourceHistory(
      input(),
      harness({ fillBody: " ".repeat(1_000_001) }).deps,
    );
    expect(r.records[0].detail.issue).toBe("size");
    expect(r.providerBytes).toBeGreaterThan(1_000_000);
  });
  it("stops at the aggregate wire budget while preserving the earlier verified details", async () => {
    const orders = Array.from({ length: 100 }, (_, i) => ({
      ...order,
      order_id: String(i + 1),
      order_sn: "BL" + i,
    }));
    const h = harness({ orders });
    h.fetcher.mockImplementation(async (url) => {
      const u = new URL(String(url));
      const body = u.pathname.endsWith("/history")
        ? JSON.stringify({ errno: 0, result: orders })
        : JSON.stringify({
            errno: 0,
            result: {
              order_sn: u.searchParams.get("order_sn"),
              trades: [fill],
            },
          }).padEnd(950_000, " ");
      return new Response(body);
    });
    const r = await readWebseaSourceHistory(input(), h.deps);
    expect(r.coverage).toMatchObject({
      detailsRequested: 4,
      detailsRead: 3,
      detailsFailed: 1,
      detailsNotRequested: 96,
      fillsReturned: 3,
    });
    expect(r.records[3].detail).toMatchObject({
      status: "failed",
      issue: "size",
      attempted: true,
    });
    expect(r.records[4].detail).toMatchObject({
      status: "not-requested",
      issue: "size",
      attempted: false,
    });
    expect(r.requestsMade).toBe(5);
    expect(r.providerBytes).toBeGreaterThan(3_000_000);
    expect(h.fetcher).toHaveBeenCalledTimes(5);
  });
  it("retains earlier detail pages when the expanded evidence would exceed the export budget", async () => {
    const amount = "1".repeat(256),
      stamp = "T".repeat(256);
    const orders = Array.from({ length: 100 }, (_, i) => ({
      ...order,
      order_id: String(i + 1),
      order_sn: "BL" + i,
      ctime: stamp,
      price: amount,
      number: amount,
      total_price: amount,
      deal_number: amount,
      deal_price: amount,
    }));
    const fills = Array.from({ length: 100 }, (_, i) => ({
      ...fill,
      id: String(i + 1),
      ctime: stamp,
      price: amount,
      number: amount,
      total_price: amount,
      fee: amount,
    }));
    const h = harness({ orders, fills }),
      r = await readWebseaSourceHistory(input(), h.deps);
    expect(r.coverage.detailsRead).toBeGreaterThan(0);
    expect(r.coverage.detailsRead).toBeLessThan(5);
    expect(r.records[r.coverage.detailsRead].detail.issue).toBe("size");
    expect(r.coverage.fillsReturned).toBe(r.coverage.detailsRead * 100);
    expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThanOrEqual(2_000_000);
    expect(r.records[r.coverage.detailsRead].fills).toBeNull();
  });
  it("rejects a first-call budget denial and an already aborted request before dispatch", async () => {
    const h = harness();
    h.budget.mockResolvedValue({ ok: false });
    await expect(
      readWebseaSourceHistory(input(), h.deps),
    ).rejects.toMatchObject({ code: "rate" });
    expect(h.fetcher).not.toHaveBeenCalled();
    h.budget.mockClear();
    const controller = new AbortController();
    controller.abort();
    await expect(
      readWebseaSourceHistory(input(), {
        ...h.deps,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "aborted" });
    expect(h.budget).not.toHaveBeenCalled();
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it("rejects reflected credentials in allowed fill fields without exposing them", async () => {
    const r = await readWebseaSourceHistory(
      input(),
      harness({ fills: [{ ...fill, ctime: input().credentials.secret }] }).deps,
    );
    expect(r.records[0].detail.issue).toBe("invalid");
    expect(r.records[0].fills).toBeNull();
    expect(webseaSourceHistoryJson(r)).not.toContain(
      input().credentials.secret,
    );
  });
  it("binds scopes and detects tampered exports", async () => {
    const q = webseaSourceHistoryRequestSchema.parse(input()),
      r = await readWebseaSourceHistory(q, harness().deps);
    expect(webseaSourceHistoryMatchesRequest(r, q)).toBe(true);
    expect(webseaSourceHistoryMatchesRequest(r, { ...q, ownerId: other })).toBe(
      false,
    );
    expect(
      webseaSourceHistoryMatchesRequest(r, { ...q, symbol: "ETH-USDT" }),
    ).toBe(false);
    expect(
      webseaSourceHistoryResultSchema.safeParse({
        ...r,
        coverage: { ...r.coverage, detailsRequested: 0 },
      }).success,
    ).toBe(false);
    expect(
      webseaSourceHistoryResultSchema.safeParse({
        ...r,
        records: [{ ...r.records[0], orderAmount: "99" }],
      }).success,
    ).toBe(false);
  });
  it("protects formula-like raw times and long IDs in CSV", async () => {
    const r = await readWebseaSourceHistory(
        input(),
        harness({ orders: [{ ...order, ctime: "=FORMULA()" }] }).deps,
      ),
      csv = webseaSourceHistoryCsv(r);
    expect(csv).toContain('"\'=FORMULA()"');
    expect(csv).toContain('"execution"');
    expect(csv).toContain('"\'900719925474099398765"');
  });
  it("uses the native TLS transport rather than Next patched fetch", async () => {
    const h = harness(),
      native = vi
        .spyOn(transport, "fetchSourceHttps")
        .mockImplementation(h.fetcher as typeof fetch),
      global = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(Error("Do not use global fetch"));
    const { fetch: _, ...deps } = h.deps;
    await readWebseaSourceHistory(input(), deps);
    expect(native).toHaveBeenCalledTimes(2);
    expect(global).not.toHaveBeenCalled();
  });
});
