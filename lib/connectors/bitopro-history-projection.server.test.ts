import { describe, expect, it, vi } from "vitest";
import {
  readSpotHistoryRaw,
  SpotHistoryReadError,
} from "./spot-history.server";
import {
  spotHistoryJson,
  spotHistoryResultSchema,
  type SpotHistoryRequest,
} from "./spot-history";
import { reviewSpotLedgerHistory } from "./reviewed-spot-ledger";
import { DirectSpotLedgerError } from "./spot-ledger-values";
import { parsedFromWire, parsedToWire } from "@/lib/engine/wire";

const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOW = Date.parse("2026-09-22T12:00:00Z");
const START = Date.parse("2026-09-21T00:00:00+09:00");
const END = Date.parse("2026-09-21T23:59:59.999+09:00");
const TIME = Date.parse("2026-09-21T12:34:56.789+09:00");

// Selected unmodified BTC/USDT row from the public trading-pairs response
// cached 2026-09-22 KST. Full response SHA-256:
// 9cd0822bdb5fe3e990441ed6ae449a2c038d1d51b6189d05f4ddd9f35098657f
// https://api.bitopro.com/v3/provisioning/trading-pairs
// All private fills below are invented, never real account data.
const PAIRS = JSON.stringify({
  data: [
    {
      pair: "btc_usdt",
      base: "btc",
      quote: "usdt",
      basePrecision: "8",
      quotePrecision: "2",
      minLimitBaseAmount: "0.0001",
      maxLimitBaseAmount: "100000000",
      minMarketBuyQuoteAmount: "7",
      orderOpenLimit: "200",
      maintain: false,
      orderBookQuotePrecision: "2",
      orderBookQuoteScaleLevel: "5",
      amountPrecision: "4",
    },
  ],
});
function request(): SpotHistoryRequest {
  return {
    ownerId: OWNER,
    exchangeSlug: "bitopro",
    symbol: "BTC/USDT",
    startDate: "2026-09-21",
    endDate: "2026-09-21",
    readOnlyConfirmation: true,
    credentials: {
      apiKey: "synthetic-projection-key",
      secret: "synthetic-projection-secret",
    },
  };
}
function fill(patch: Record<string, unknown> = {}, omit: string[] = []) {
  const row: Record<string, unknown> = {
    tradeId: "123456",
    orderId: "654321",
    price: "30000.00",
    action: "BUY",
    baseAmount: "0.10000000",
    quoteAmount: "3000.00000000",
    fee: "0.01000000",
    feeSymbol: "USDT",
    isTaker: true,
    createdTimestamp: TIME,
    ...patch,
  };
  for (const key of omit) delete row[key];
  return row;
}
const body = (rows: Record<string, unknown>[]) =>
  JSON.stringify({ data: rows });

/** Do not replace createAdapter, loadMarkets, parseTrade, parseTrades or review.
 * The default production constructor loads the pinned CCXT CJS implementation.
 * Only clock, application budget and HTTP responses are injected. */
function transport(privateResponse: string = body([fill()])) {
  const calls: { host: string; path: string; query: string; method: string }[] =
    [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input));
    calls.push({
      host: url.hostname,
      path: url.pathname,
      query: url.search,
      method: init?.method ?? "GET",
    });
    if (
      url.origin !== "https://api.bitopro.com" ||
      (init?.method ?? "GET") !== "GET"
    )
      throw new Error("Unexpected offline route");
    if (url.pathname === "/v3/provisioning/trading-pairs" && !url.search)
      return new Response(PAIRS, {
        headers: { "content-type": "application/json" },
      });
    if (url.pathname === "/v3/orders/trades/btc_usdt")
      return new Response(privateResponse, {
        headers: { "content-type": "application/json" },
      });
    throw new Error("Unexpected offline route");
  });
  const requestBudget = vi.fn(async () => ({ ok: true }));
  return {
    calls,
    fetch,
    requestBudget,
    deps: { fetch, requestBudget, now: () => NOW },
  };
}
async function collect(rows: Record<string, unknown>[]) {
  return readSpotHistoryRaw(request(), transport(body(rows)).deps);
}
const rejectsPage = async (rows: Record<string, unknown>[]) => {
  const h = transport(body(rows));
  await expect(readSpotHistoryRaw(request(), h.deps)).rejects.toBeInstanceOf(
    SpotHistoryReadError,
  );
  expect(h.calls.map((call) => call.path)).toEqual([
    "/v3/provisioning/trading-pairs",
    "/v3/orders/trades/btc_usdt",
  ]);
};

describe("BitoPro documented execution timestamp through the installed adapter", () => {
  it("retains a createdTimestamp-only fill before adapter date filtering and preserves original source fields", async () => {
    const raw = fill(),
      original = structuredClone(raw),
      h = transport(body([raw]));
    const result = await readSpotHistoryRaw(request(), h.deps);
    expect(result.adapterVersion).toBe("4.5.78");
    expect(result.recordsReceived).toBe(1);
    expect(result.recordsOutsideRange).toBe(0);
    expect(result.records).toHaveLength(1);
    expect(result.providerTimeFilter).toBe("from-to-requested-unverified");
    expect(result.coverage).toBe("unverified");
    expect(result.connectorValidation).toBe("synthetic-only");
    const row = result.records[0];
    expect(row).toMatchObject({
      timestamp: TIME,
      id: "123456",
      orderId: "654321",
      rawStatus: "source-row",
    });
    expect(JSON.parse(row.rawJson!)).toEqual({
      ...raw,
      createdTimestamp: String(TIME),
    });
    expect(JSON.parse(row.rawJson!)).not.toHaveProperty("timestamp");
    expect(row.jsonNumberPaths).toEqual(["/createdTimestamp"]);
    expect(raw).toEqual(original);
    expect(h.calls.map(({ query, ...call }) => call)).toEqual([
      {
        host: "api.bitopro.com",
        path: "/v3/provisioning/trading-pairs",
        method: "GET",
      },
      {
        host: "api.bitopro.com",
        path: "/v3/orders/trades/btc_usdt",
        method: "GET",
      },
    ]);
    expect(h.calls[0].query).toBe("");
    expect(Object.fromEntries(new URLSearchParams(h.calls[1].query))).toEqual({
      startTimestamp: String(START),
      endTimestamp: String(END),
      limit: "100",
    });
    expect(h.requestBudget).toHaveBeenCalledTimes(2);
  });
  it.each([
    {
      createdTimestamp: TIME,
      timestamp: TIME,
      paths: ["/createdTimestamp", "/timestamp"],
    },
    { createdTimestamp: String(TIME), timestamp: String(TIME), paths: [] },
    {
      createdTimestamp: TIME,
      timestamp: String(TIME),
      paths: ["/createdTimestamp"],
    },
    { createdTimestamp: String(TIME), timestamp: TIME, paths: ["/timestamp"] },
  ])(
    "accepts matching primary/legacy clocks without changing numeric source locations: $paths",
    async ({ paths, ...clocks }) => {
      const result = await collect([fill(clocks)]),
        row = result.records[0];
      expect(row.timestamp).toBe(TIME);
      expect(row.jsonNumberPaths).toEqual(paths);
      expect(JSON.parse(row.rawJson!)).toMatchObject({
        createdTimestamp: String(TIME),
        timestamp: String(TIME),
      });
      expect(
        reviewSpotLedgerHistory(result).transactions[0].date.getTime(),
      ).toBe(TIME);
    },
  );
  it.each([TIME, String(TIME)])(
    "allows legacy-only source history but refuses ledger review (%s)",
    async (timestamp) => {
      const result = await collect([fill({ timestamp }, ["createdTimestamp"])]),
        row = result.records[0];
      expect(row.timestamp).toBe(TIME);
      expect(row.rawStatus).toBe("source-row");
      expect(JSON.parse(row.rawJson!)).not.toHaveProperty("createdTimestamp");
      expect(row.jsonNumberPaths).toEqual(
        typeof timestamp === "number" ? ["/timestamp"] : [],
      );
      expect(() => reviewSpotLedgerHistory(result)).toThrow(
        DirectSpotLedgerError,
      );
    },
  );
  it("keeps independent native ID lexemes and timestamps through JSON export, economic review and ledger wire serialization", async () => {
    const rawBody = body([fill()])
      .replace('"tradeId":"123456"', '"tradeId":900719925474099312345')
      .replace('"orderId":"654321"', '"orderId":900719925474099312346');
    const result = await readSpotHistoryRaw(request(), transport(rawBody).deps);
    expect(result.records).toHaveLength(1);
    expect(result.records[0].jsonNumberPaths).toEqual([
      "/tradeId",
      "/orderId",
      "/createdTimestamp",
    ]);
    const savedSource = JSON.parse(spotHistoryJson(result));
    expect(spotHistoryResultSchema.safeParse(savedSource).success).toBe(true);
    const before = structuredClone(savedSource),
      reviewed = reviewSpotLedgerHistory(savedSource);
    expect(savedSource).toEqual(before);
    expect(reviewed.derivedGross).toBe(false);
    expect(reviewed.transactions).toHaveLength(1);
    const tx = reviewed.transactions[0];
    expect(tx).toMatchObject({
      id: "bitopro:BTC/USDT:900719925474099312345",
      type: "BUY",
      coin: "BTC",
      amount: 0.1,
      pricePerUnit: 30000,
      total: 3000,
      fee: 0.01,
      feeCurrency: "USDT",
      quoteCurrency: "USDT",
      source: {
        kind: "api",
        accountId: `credential:${result.credentialFingerprint}`,
        tradeId: "900719925474099312345",
        orderId: "900719925474099312346",
        market: "BTC/USDT",
      },
    });
    expect(tx.date.toISOString()).toBe("2026-09-21T03:34:56.789Z");
    const savedWire = JSON.parse(JSON.stringify(parsedToWire(tx)));
    expect(savedWire.date).toBe("2026-09-21T03:34:56.789Z");
    expect(parsedFromWire(savedWire)).toEqual(tx);
  });
  it("keeps native quote inconsistencies visible for the existing atomic ledger reviewer", async () => {
    const result = await collect([
      fill(),
      fill({ tradeId: "123457", quoteAmount: "1", createdTimestamp: TIME + 1 }),
    ]);
    expect(result.records).toHaveLength(2);
    expect(result.records[1].cost).toBe("3000");
    expect(JSON.parse(result.records[1].rawJson!).quoteAmount).toBe("1");
    const before = structuredClone(result);
    expect(() => reviewSpotLedgerHistory(result)).toThrow(
      DirectSpotLedgerError,
    );
    expect(result).toEqual(before);
  });
});

describe("BitoPro timestamp failures reject the entire received page", () => {
  it.each([
    { createdTimestamp: TIME, timestamp: TIME + 1 },
    { createdTimestamp: String(TIME + 1), timestamp: TIME },
    { createdTimestamp: START - 1, timestamp: TIME },
    { createdTimestamp: TIME, timestamp: START - 1 },
  ])(
    "rejects conflicting clocks even if one clock is outside the range: %j",
    async (patch) => {
      await rejectsPage([
        fill({ timestamp: TIME }),
        fill({ tradeId: "123457", ...patch }),
      ]);
    },
  );
  it.each([
    null,
    true,
    false,
    "",
    " ",
    "not-a-time",
    "1789950000000junk",
    "1e12",
    "1.5",
    -1,
    TIME + 0.5,
    NOW + 1,
    Number.MAX_SAFE_INTEGER + 1,
    {},
    [],
  ])(
    "rejects malformed primary timestamp %j instead of losing the row during since filtering",
    async (createdTimestamp) => {
      await rejectsPage([
        fill({ timestamp: TIME }),
        fill({ tradeId: "123457", createdTimestamp }),
      ]);
    },
  );
  it.each([
    null,
    true,
    "",
    "bad",
    -1,
    TIME + 0.5,
    NOW + 1,
    Number.MAX_SAFE_INTEGER + 1,
  ])(
    "rejects malformed legacy timestamp when primary is valid: %j",
    async (timestamp) => {
      await rejectsPage([
        fill({ timestamp: TIME }),
        fill({ tradeId: "123457", timestamp }),
      ]);
    },
  );
  it.each([null, false, "bad", -1, NOW + 1, Number.MAX_SAFE_INTEGER + 1])(
    "rejects malformed legacy-only timestamp: %j",
    async (timestamp) => {
      await rejectsPage([
        fill({ timestamp: TIME }),
        fill({ tradeId: "123457", timestamp }, ["createdTimestamp"]),
      ]);
    },
  );
  it("rejects missing both clocks after an otherwise valid row", async () => {
    await rejectsPage([
      fill({ timestamp: TIME }),
      fill({ tradeId: "123457" }, ["createdTimestamp", "timestamp"]),
    ]);
  });
  it("does not round an unsafe native timestamp numeric token into an accepted projection", async () => {
    const input = body([
      fill({ timestamp: TIME }),
      fill({ tradeId: "123457" }),
    ]).replace(
      '"createdTimestamp":' + TIME + "}",
      '"createdTimestamp":9007199254740993}',
    );
    await expect(
      readSpotHistoryRaw(request(), transport(input).deps),
    ).rejects.toBeInstanceOf(SpotHistoryReadError);
  });
  it("rejects invalid primary timestamp even if the legacy timestamp lies before the range", async () => {
    await rejectsPage([
      fill({ timestamp: TIME }),
      fill({
        tradeId: "123457",
        createdTimestamp: "bad",
        timestamp: START - 1,
      }),
    ]);
  });
});

describe("BitoPro received-page shape and local range accounting", () => {
  it("accepts a genuine empty page without claiming the whole interval is complete", async () => {
    const result = await collect([]);
    expect(result.recordsReceived).toBe(0);
    expect(result.recordsOutsideRange).toBe(0);
    expect(result.records).toEqual([]);
    expect(result.status).toBe("single-page");
    expect(result.coverage).toBe("unverified");
  });
  it.each([
    "{}",
    '{"data":null}',
    '{"data":{}}',
    '{"data":"not-an-array"}',
    '{"error":"invented error"}',
  ])(
    "refuses missing or malformed native data instead of a fabricated empty page: %s",
    async (input) => {
      await expect(
        readSpotHistoryRaw(request(), transport(input).deps),
      ).rejects.toBeInstanceOf(SpotHistoryReadError);
    },
  );
  it("counts all received rows and filters both boundaries locally without an adapter since filter", async () => {
    const rows = [START - 1, START, END, END + 1].map((time, i) =>
      fill({ tradeId: String(123456 + i), createdTimestamp: time }),
    );
    const result = await collect(rows);
    expect(result.recordsReceived).toBe(4);
    expect(result.recordsOutsideRange).toBe(2);
    expect(result.records.map((row) => [row.row, row.timestamp])).toEqual([
      [1, START],
      [2, END],
    ]);
    expect(result.records.map((row) => row.id)).toEqual(["123457", "123458"]);
    expect(
      result.records.every((row) =>
        row.jsonNumberPaths.includes("/createdTimestamp"),
      ),
    ).toBe(true);
  });
  it("distinguishes an entirely filtered page from a provider empty page", async () => {
    const result = await collect([
      fill({ createdTimestamp: START - 1 }),
      fill({ tradeId: "123457", createdTimestamp: END + 1 }),
    ]);
    expect(result.records).toEqual([]);
    expect(result.recordsReceived).toBe(2);
    expect(result.recordsOutsideRange).toBe(2);
    expect(result.coverage).toBe("unverified");
  });
  it("retains the complete bounded 100-row page without claiming continuation or full coverage", async () => {
    const rows = Array.from({ length: 100 }, (_, i) =>
      fill({ tradeId: String(123456 + i), createdTimestamp: TIME + i }),
    );
    const result = await collect(rows);
    expect(result.recordsReceived).toBe(100);
    expect(result.recordsOutsideRange).toBe(0);
    expect(result.records).toHaveLength(100);
    expect(result.records.map((row) => row.id)).toEqual(
      rows.map((row) => row.tradeId),
    );
    expect(result.records[99].timestamp).toBe(TIME + 99);
    expect(result.coverage).toBe("unverified");
    expect(reviewSpotLedgerHistory(result).transactions).toHaveLength(100);
  });
  it.each([false, true])(
    "rejects 101 raw rows before CCXT slices them, even outside the local date range (%s)",
    async (outside) => {
      const rows = Array.from({ length: 101 }, (_, i) =>
        fill({
          tradeId: String(123456 + i),
          timestamp: TIME + i,
          createdTimestamp: TIME + i,
        }),
      );
      if (outside)
        Object.assign(rows[100], {
          timestamp: START - 1,
          createdTimestamp: START - 1,
        });
      await expect(collect(rows)).rejects.toMatchObject({ code: "size" });
    },
  );
});
