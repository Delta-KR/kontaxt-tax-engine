import { afterEach, describe, expect, it, vi } from "vitest";
import { readNdaxSourceHistory } from "./ndax-source-history.server";
import {
  ndaxSourceHistoryRequestSchema,
  ndaxSourceHistoryResultSchema,
  ndaxSourceHistoryMatchesRequest,
  ndaxSourceHistoryJson,
  ndaxSourceHistoryCsv,
} from "./ndax-source-history";
import * as transport from "./https-source-transport.server";

const owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  now = Date.parse("2026-09-15T00:00:00Z");
const market = {
  OMSId: 1,
  InstrumentId: 1,
  Symbol: "BTCCAD",
  Product1: 1,
  Product1Symbol: "BTC",
  Product2: 7,
  Product2Symbol: "CAD",
  InstrumentType: "Standard",
};
const row = {
  OMSId: 1,
  AccountId: 123,
  ExecutionId: "900719925474099312345",
  TradeId: "900719925474099312346",
  OrderId: "900719925474099312347",
  InstrumentId: 1,
  Side: "Buy",
  Quantity: "9007199254740993.123456789123456789",
  RemainingQuantity: "0.000000000000000001",
  Price: "0.123456789123456789",
  Value: "1111.999999999999999999",
  Fee: "-0.000000000000000001",
  FeeProductId: 7,
  TradeTime: "638900000001234567",
  TradeTimeMS: 1789430000123,
  OrderTradeRevision: 1,
  Direction: "NoChange",
  IsBlockTrade: false,
};
let sequence = 0;
function input(patch: Record<string, unknown> = {}) {
  return {
    ownerId: owner,
    exchangeSlug: "ndax",
    accountId: "123",
    startIndex: 0,
    credentials: {
      apiKey: `synthetic-ndax-key-${sequence++}`,
      secret: "synthetic-ndax-secret",
      userId: "42",
    },
    readOnlyConfirmation: true,
    ...patch,
  };
}
function harness(
  options: {
    markets?: unknown;
    rows?: unknown;
    tradeBody?: string;
    privateStatus?: number;
    privateHeaders?: Record<string, string>;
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
      if (new URL(String(url)).pathname === "/AP/GetInstruments")
        return new Response(JSON.stringify(options.markets ?? [market]));
      return new Response(
        options.tradeBody ?? JSON.stringify(options.rows ?? [row]),
        {
          status: options.privateStatus ?? 200,
          headers: options.privateHeaders,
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
      fetch: fetcher as typeof fetch,
    },
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
describe("NDAX AccountReadOnly source reader", () => {
  it("uses the published per-request HMAC path without login, password, TOTP or trading endpoints", async () => {
    const h = harness(),
      q = input({
        startIndex: 200,
        credentials: {
          apiKey: "synthetic-ndax-key",
          secret: "synthetic-ndax-secret",
          userId: "42",
        },
      }),
      r = await readNdaxSourceHistory(q, h.deps);
    expect(h.calls.map((c) => c.url)).toEqual([
      "https://api.ndax.io:8443/AP/GetInstruments?OMSId=1",
      "https://api.ndax.io:8443/AP/GetAccountTrades?OMSId=1&AccountId=123&StartIndex=200&Count=100",
    ]);
    expect(h.calls[0].headers).toEqual({ accept: "application/json" });
    expect(h.calls[1].headers).toEqual({
      accept: "application/json",
      nonce: "1789430400000",
      apikey: "synthetic-ndax-key",
      userid: "42",
      signature:
        "b7477d2ddf6f102a1933a172f511a080d96652ee32e0fd734a2bfb18203ce771",
    });
    expect(
      h.calls.every(
        (c) =>
          c.init.method === "GET" &&
          c.init.body === undefined &&
          c.init.redirect === "error" &&
          c.init.cache === "no-store",
      ),
    ).toBe(true);
    expect(h.calls[1].init.headers).toEqual({});
    expect(q.credentials.secret).toBe("synthetic-ndax-secret");
    expect(h.budget).toHaveBeenCalledTimes(2);
    expect(h.budget).toHaveBeenCalledWith("ndax");
    expect(r.scope).toMatchObject({
      accountId: "123",
      apiUserId: "42",
      startIndex: 200,
      count: 100,
      omsId: "1",
    });
    expect(r.requiredPermission).toBe("AccountReadOnly");
    expect(r.taxImport).toBe(false);
  });
  it("preserves source numeric tokens and two independent time fields", async () => {
    const raw = JSON.stringify(row)
      .replace('"900719925474099312345"', "900719925474099312345")
      .replace(
        '"9007199254740993.123456789123456789"',
        "9007199254740993.123456789123456789",
      );
    const r = await readNdaxSourceHistory(
        input(),
        harness({ tradeBody: `[${raw}]` }).deps,
      ),
      item = r.records[0];
    expect(item.executionId).toBe(row.ExecutionId);
    expect(item.amount).toBe(row.Quantity);
    expect(item.jsonNumberPaths).toContain("/Quantity");
    expect(item.jsonNumberPaths).toContain("/ExecutionId");
    expect(item.sourceTimeRaw).toBe(row.TradeTime);
    expect(item.tradeTimeMsRaw).toBe("1789430000123");
    expect(item.timestamp).toBeNull();
    expect(item.feeCurrency).toBeNull();
    expect(item.fee).toBe(row.Fee);
    expect(item.cost).toBe(row.Value);
    expect(item.market?.symbol).toBe("BTC/CAD");
  });
  it("accepts documented camel-case keys while preserving original key names", async () => {
    const camel = Object.fromEntries(
      Object.entries(row).map(([k, v]) => [
        k === "OMSId" ? "omsId" : k[0].toLowerCase() + k.slice(1),
        v,
      ]),
    );
    const r = await readNdaxSourceHistory(
      input(),
      harness({ rows: [camel] }).deps,
    );
    expect(r.records[0].amount).toBe(row.Quantity);
    expect(JSON.parse(r.records[0].rawJson)).toHaveProperty("quantity");
    expect(r.records[0].jsonNumberPaths).toContain("/omsId");
  });
  it("omits unrelated account names, email, counterparty and account password fields", async () => {
    const h = harness({
        rows: [
          {
            ...row,
            AccountName: "person@example.test",
            UserName: "person@example.test",
            CounterParty: "private-party",
            password: "private-password",
          },
        ],
      }),
      r = await readNdaxSourceHistory(input(), h.deps);
    for (const output of [ndaxSourceHistoryJson(r), ndaxSourceHistoryCsv(r)])
      expect(output).not.toMatch(
        /person@example|private-party|private-password|synthetic-ndax/,
      );
    expect(r.records[0].omittedFieldCount).toBe(4);
  });
  it("leaves missing amount, fee and timestamps unknown", async () => {
    const minimal = {
        OMSId: 1,
        AccountId: 123,
        ExecutionId: 22,
        InstrumentId: 1,
      },
      r = await readNdaxSourceHistory(
        input(),
        harness({ rows: [minimal] }).deps,
      );
    expect(r.records[0]).toMatchObject({
      amount: null,
      price: null,
      cost: null,
      fee: null,
      sourceTimeRaw: null,
      tradeTimeMsRaw: null,
      side: null,
    });
    expect(r.records[0].missingFields).toContain("quantity");
  });
  it.each([
    ["Buy", "buy"],
    ["Sell", "sell"],
    [0, "buy"],
    [1, "sell"],
    ["Both", null],
  ])("keeps side %s explicit", async (side, expected) => {
    const r = await readNdaxSourceHistory(
      input(),
      harness({ rows: [{ ...row, Side: side }] }).deps,
    );
    expect(r.records[0].side).toBe(expected);
  });
  it.each([
    { markets: [] },
    { markets: [{ ...market, InstrumentType: "Future" }] },
  ])(
    "retains an unrecognized instrument without assigning a spot pair",
    async ({ markets }) => {
      const r = await readNdaxSourceHistory(input(), harness({ markets }).deps);
      expect(r.unmatchedInstruments).toBe(1);
      expect(r.records[0].market).toBeNull();
    },
  );
  it("does not infer source prices or quantities from market increments", async () => {
    const r = await readNdaxSourceHistory(
      input(),
      harness({
        markets: [
          { ...market, QuantityIncrement: 0.00000001, PriceIncrement: 0.01 },
        ],
      }).deps,
    );
    expect(r.records[0].amount).toBe(row.Quantity);
    expect(r.records[0].price).toBe(row.Price);
  });
  it.each([
    { AccountId: 124 },
    { OMSId: 2 },
    { ExecutionId: null },
    { ExecutionId: "bad" },
    { Quantity: "not-number" },
    { FeeProductId: "CAD" },
    { IsBlockTrade: "false" },
  ])("rejects malformed or out-of-scope execution %j", async (patch) => {
    await expect(
      readNdaxSourceHistory(
        input(),
        harness({ rows: [{ ...row, ...patch }] }).deps,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("rejects duplicate execution IDs and case-colliding source fields", async () => {
    await expect(
      readNdaxSourceHistory(input(), harness({ rows: [row, row] }).deps),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      readNdaxSourceHistory(
        input(),
        harness({ rows: [{ ...row, quantity: row.Quantity }] }).deps,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it.each([
    { markets: [{ ...market, Product2: 1 }] },
    { markets: [{ ...market, Product2Symbol: "BTC" }] },
    { markets: [market, market] },
    { markets: [{ ...market, OMSId: 2 }] },
  ])("rejects ambiguous public market references", async ({ markets }) => {
    const h = harness({ markets });
    await expect(readNdaxSourceHistory(input(), h.deps)).rejects.toMatchObject({
      code: "invalid",
    });
    expect(h.calls).toHaveLength(1);
  });
  it("discloses page bounds without asserting whether another page exists", async () => {
    for (const count of [0, 99, 100]) {
      const r = await readNdaxSourceHistory(
        input(),
        harness({
          rows: Array.from({ length: count }, (_, i) => ({
            ...row,
            ExecutionId: String(i + 1),
          })),
        }).deps,
      );
      expect(r.recordsReceived).toBe(count);
      expect(r.pageLimitReached).toBe(count === 100);
      expect(r.providerHasMore).toBeNull();
      expect(r.coverage).toBe("incomplete");
    }
    await expect(
      readNdaxSourceHistory(
        input(),
        harness({
          rows: Array.from({ length: 101 }, (_, i) => ({
            ...row,
            ExecutionId: String(i + 1),
          })),
        }).deps,
      ),
    ).rejects.toMatchObject({ code: "size" });
  });
  it("ties results and downloads to the selected account, API user and starting index", async () => {
    const q = ndaxSourceHistoryRequestSchema.parse(input()),
      r = await readNdaxSourceHistory(q, harness().deps);
    expect(ndaxSourceHistoryMatchesRequest(r, q)).toBe(true);
    for (const patch of [
      { ownerId: other },
      { accountId: "124" },
      { startIndex: 100 },
      { credentials: { ...q.credentials, userId: "43" } },
    ])
      expect(ndaxSourceHistoryMatchesRequest(r, { ...q, ...patch })).toBe(
        false,
      );
    expect(
      ndaxSourceHistoryResultSchema.safeParse({
        ...r,
        scope: { ...r.scope, accountId: "124" },
      }).success,
    ).toBe(false);
    expect(
      ndaxSourceHistoryResultSchema.safeParse({ ...r, recordsReceived: 2 })
        .success,
    ).toBe(false);
    expect(ndaxSourceHistoryCsv(r)).toContain('"account_id","\'123"');
  });
  it.each([
    { accountId: "0" },
    { accountId: "-1" },
    { accountId: "0123" },
    { accountId: "2147483648" },
    { startIndex: -1 },
    { startIndex: 1.5 },
    { startIndex: 1_000_001 },
    { startIndex: "0" },
    { readOnlyConfirmation: false },
    { symbol: "BTC/CAD" },
    { startDate: "2026-09-01" },
    { url: "https://elsewhere.test" },
    { credentials: { apiKey: "k", secret: "s", userId: "42" } },
    {
      credentials: {
        apiKey: "synthetic-key",
        secret: "synthetic-secret",
        userId: "42",
        password: "account-password",
      },
    },
  ])(
    "rejects invalid scope or credentials before dispatch %j",
    async (patch) => {
      const h = harness();
      await expect(
        readNdaxSourceHistory(input(patch), h.deps),
      ).rejects.toMatchObject({ code: "input" });
      expect(h.calls).toHaveLength(0);
      expect(h.budget).not.toHaveBeenCalled();
    },
  );
  it("rejects credential text in account metadata and safely rejects nonnumeric API users", async () => {
    for (const patch of [
      {
        accountId: "12345678",
        credentials: {
          apiKey: "12345678",
          secret: "synthetic-secret",
          userId: "42",
        },
      },
      {
        credentials: {
          apiKey: "synthetic-key",
          secret: "12345678",
          userId: "12345678",
        },
      },
      {
        credentials: {
          apiKey: "synthetic-key",
          secret: "synthetic-secret",
          userId: "Sample_User_7",
        },
      },
    ]) {
      const h = harness();
      await expect(
        readNdaxSourceHistory(input(patch), h.deps),
      ).rejects.toMatchObject({ code: "input" });
      expect(h.calls).toHaveLength(0);
    }
  });
  it("rejects another owner before budget or public metadata", async () => {
    const h = harness();
    await expect(
      readNdaxSourceHistory(input({ ownerId: other }), h.deps),
    ).rejects.toMatchObject({ code: "owner" });
    expect(h.calls).toHaveLength(0);
    expect(h.budget).not.toHaveBeenCalled();
  });
  it("stops before the first or second request when its budget is unavailable", async () => {
    for (const first of [true, false]) {
      const h = harness();
      if (!first) h.budget.mockResolvedValueOnce({ ok: true });
      h.budget.mockResolvedValue({ ok: false });
      await expect(
        readNdaxSourceHistory(input(), h.deps),
      ).rejects.toMatchObject({ code: "rate" });
      expect(h.calls).toHaveLength(first ? 0 : 1);
    }
  });
  it.each([
    [401, "credentials"],
    [403, "credentials"],
    [429, "rate"],
    [503, "unavailable"],
  ])("sanitizes HTTP %i", async (status, code) => {
    const h = harness({
      privateStatus: status as number,
      tradeBody: "synthetic-ndax-secret",
    });
    await expect(readNdaxSourceHistory(input(), h.deps)).rejects.toMatchObject({
      code,
    });
    expect(h.calls[1].init.headers).toEqual({});
  });
  it.each([
    "{",
    '{"result":false,"errormsg":"private diagnostic"}',
    '[{"__proto__":{}}]',
  ])(
    "rejects unexpected response bodies without retaining their text",
    async (tradeBody) => {
      await expect(
        readNdaxSourceHistory(input(), harness({ tradeBody }).deps),
      ).rejects.toMatchObject({ code: "invalid" });
    },
  );
  it("rejects copied credential text even inside selected source fields", async () => {
    await expect(
      readNdaxSourceHistory(
        input(),
        harness({ rows: [{ ...row, TradeTime: "synthetic-ndax-secret" }] })
          .deps,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("protects formula-like time text and long IDs in CSV", async () => {
    const r = await readNdaxSourceHistory(
      input(),
      harness({ rows: [{ ...row, TradeTime: "=FORMULA()" }] }).deps,
    );
    expect(ndaxSourceHistoryCsv(r)).toContain('"\'=FORMULA()"');
    expect(ndaxSourceHistoryCsv(r)).toContain('"\'900719925474099312345"');
  });
  it.each(["1000001", "invalid"])(
    "rejects invalid Content-Length %s and scrubs headers",
    async (length) => {
      const h = harness({ privateHeaders: { "content-length": length } });
      await expect(
        readNdaxSourceHistory(input(), h.deps),
      ).rejects.toMatchObject({ code: "size" });
      expect(h.calls[1].init.headers).toEqual({});
    },
  );
  it("bounds streamed bodies without a declared length", async () => {
    await expect(
      readNdaxSourceHistory(
        input(),
        harness({ tradeBody: " ".repeat(1_000_001) }).deps,
      ),
    ).rejects.toMatchObject({ code: "size" });
  });
  it("does not dispatch an already aborted request", async () => {
    const h = harness(),
      controller = new AbortController();
    controller.abort();
    await expect(
      readNdaxSourceHistory(input(), { ...h.deps, signal: controller.signal }),
    ).rejects.toMatchObject({ code: "aborted" });
    expect(h.calls).toHaveLength(0);
  });
  it("cancels late bodies and clears held private headers after cancellation", async () => {
    const h = harness(),
      controller = new AbortController();
    let resolve!: (response: Response) => void, held: RequestInit | undefined;
    h.fetcher
      .mockImplementationOnce(
        async () => new Response(JSON.stringify([market])),
      )
      .mockImplementationOnce(async (_url, init) => {
        held = init;
        return new Promise<Response>((r) => {
          resolve = r;
        });
      });
    const result = readNdaxSourceHistory(input(), {
      ...h.deps,
      signal: controller.signal,
    });
    const check = expect(result).rejects.toMatchObject({ code: "aborted" });
    await vi.waitFor(() => expect(held).toBeDefined());
    controller.abort();
    await check;
    expect(held?.headers).toEqual({});
    const cancel = vi.fn();
    resolve(new Response(new ReadableStream({ cancel })));
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });
  it("enforces the total deadline on a stalled provider", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.fetcher.mockImplementation(() => new Promise(() => {}));
    const result = readNdaxSourceHistory(input(), h.deps),
      check = expect(result).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(30_001);
    await check;
  });
  it("serializes a nonce per API user and key without saving credentials", async () => {
    const h = harness(),
      q = input();
    await readNdaxSourceHistory(q, h.deps);
    const first = h.calls[1].headers.nonce;
    await readNdaxSourceHistory(q, h.deps);
    expect(BigInt(h.calls[3].headers.nonce)).toBe(BigInt(first) + 1n);
  });
  it("rejects overlapping private reads for one key and releases the nonce lease after completion", async () => {
    const h = harness(),
      q = input();
    let finish: ((value: Response) => void) | undefined;
    h.fetcher
      .mockImplementationOnce(
        async () => new Response(JSON.stringify([market])),
      )
      .mockImplementationOnce(
        async () =>
          new Promise<Response>((resolve) => {
            finish = resolve;
          }),
      );
    const first = readNdaxSourceHistory(q, h.deps);
    await vi.waitFor(() => expect(finish).toBeDefined());
    await expect(readNdaxSourceHistory(q, h.deps)).rejects.toMatchObject({
      code: "nonce",
    });
    finish!(new Response(JSON.stringify([row])));
    await first;
    await expect(readNdaxSourceHistory(q, h.deps)).resolves.toMatchObject({
      recordsReceived: 1,
    });
  });
  it("uses the restricted native NDAX transport by default", async () => {
    const h = harness(),
      native = vi
        .spyOn(transport, "fetchNdaxSourceHttps")
        .mockImplementation(h.fetcher as typeof fetch),
      global = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("Do not call patched fetch"));
    const { fetch: _, ...deps } = h.deps;
    await readNdaxSourceHistory(input(), deps);
    expect(native).toHaveBeenCalledTimes(2);
    expect(global).not.toHaveBeenCalled();
  });
});
