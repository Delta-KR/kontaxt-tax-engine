import { describe, expect, it, vi } from "vitest";
import { syntheticExmoSpotHistory } from "@/lib/testing/exmo-spot-ledger-fixtures";
import { reviewExmoSpotHistory } from "./exmo-spot-ledger";
import {
  reviewSpotLedgerHistory,
  reviewedSpotLedgerResultSchema,
  isSpotLedgerProvider,
} from "./reviewed-spot-ledger";
import { readExmoSpotHistoryRaw } from "./exmo-spot-history.server";
import { DirectSpotLedgerError } from "./spot-ledger-values";

const owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const fixture = () => syntheticExmoSpotHistory(owner);
function change(patch: Record<string, unknown>, sync = false) {
  const page = fixture(),
    row = page.records[0],
    raw = { ...JSON.parse(row.rawJson), ...patch };
  row.rawJson = JSON.stringify(raw);
  if (sync)
    Object.assign(row, {
      id: raw.trade_id,
      orderId: raw.order_id,
      timestamp: Number(raw.date) * 1000,
      side: raw.type,
      price: raw.price,
      amount: raw.quantity,
      cost: raw.amount,
      fees: [
        { cost: raw.commission_amount, currency: raw.commission_currency },
      ],
    });
  return page;
}
const reject = (value: unknown) =>
  expect(() => reviewExmoSpotHistory(value)).toThrow(DirectSpotLedgerError);

describe("EXMO native spot fill review", () => {
  it("preserves native gross, fee and credential-scoped identity through the facade", () => {
    const page = fixture(),
      before = structuredClone(page);
    expect(isSpotLedgerProvider("exmo")).toBe(true);
    expect(reviewedSpotLedgerResultSchema.safeParse(page).success).toBe(true);
    expect(reviewSpotLedgerHistory(page)).toMatchObject({
      exchange: "EXMO",
      derivedGross: false,
      transactions: [
        {
          id: "exmo:BTC/USDT:123456",
          type: "BUY",
          amount: 0.1,
          total: 3000,
          fee: 0.01,
          feeCurrency: "USDT",
          quoteCurrency: "USDT",
          source: {
            kind: "api",
            accountId: `credential:${"a".repeat(64)}`,
            tradeId: "123456",
            orderId: "654321",
          },
        },
      ],
    });
    expect(page).toEqual(before);
  });
  it("keeps sells, a third-asset fee and explicit zero", () => {
    expect(
      reviewExmoSpotHistory(
        change(
          { type: "sell", commission_amount: "0", commission_currency: "EXM" },
          true,
        ),
      ).transactions[0],
    ).toMatchObject({ type: "SELL", fee: 0, feeCurrency: "EXM" });
  });
  it.each([
    "trade_id",
    "order_id",
    "date",
    "pair",
    "type",
    "quantity",
    "price",
    "amount",
    "commission_amount",
    "commission_currency",
    "exec_type",
  ])("requires source %s even when projection exists", (key) =>
    reject(change({ [key]: undefined })),
  );
  it.each([
    { trade_id: "other" },
    { order_id: "other" },
    { date: "1788836401" },
    { pair: "ETH_USDT" },
    { type: "sell" },
    { quantity: "0.2" },
    { price: "30001" },
    { amount: "3001" },
    { commission_amount: "0.02" },
    { commission_currency: "BTC" },
  ])("refuses projection/source mismatch %j", (patch) => reject(change(patch)));
  it.each([
    { position_side: "long" },
    { margin: false },
    { borrow: "0" },
    { fee: "0.01" },
    { exec_type: "unknown" },
    { meta: {} },
    { commission_percent: "-0.1" },
    { client_id: "" },
  ])("refuses unreviewed source fields %j", (patch) => reject(change(patch)));
  it.each([
    { commission_amount: "-0.1" },
    { commission_amount: "1.00000000000000001" },
    { amount: "1" },
    { quantity: "0" },
    { price: "1e-9999" },
    { date: "9007199254740993" },
    { trade_id: "0" },
    { trade_id: "1".repeat(50) },
  ])("refuses invalid or rounded economics %j", (patch) =>
    reject(change(patch, true)),
  );
  it("validates source numeric pointers and canonical JSON", () => {
    for (const pointers of [
      ["/date", "/date"],
      ["/missing"],
      ["/price/0"],
      ["date"],
    ]) {
      const p = fixture();
      p.records[0].jsonNumberPaths = pointers;
      reject(p);
    }
    for (const raw of [
      '{"id":"1","id":"2"}',
      '{"__proto__":{}}',
      "[]",
      "null",
      "{",
    ]) {
      const p = fixture();
      p.records[0].rawJson = raw;
      reject(p);
    }
    reject(change({ price: 30000 }));
  });
  it("rejects the whole page after an invalid later row and rejects repeated native fills", () => {
    const page = fixture();
    page.recordsReceived = 2;
    page.records.push({ ...structuredClone(page.records[0]), row: 1 });
    reject(page);
    const second = page.records[1],
      raw = JSON.parse(second.rawJson);
    raw.trade_id = "123457";
    second.id = raw.trade_id;
    second.rawJson = JSON.stringify(raw);
    expect(reviewExmoSpotHistory(page).transactions).toHaveLength(2);
    raw.commission_amount = "-0.1";
    second.rawJson = JSON.stringify(raw);
    const before = structuredClone(page);
    reject(page);
    expect(page).toEqual(before);
  });
  it("keeps empty pages and incomplete coverage without inventing transactions", () => {
    const page = fixture();
    page.records = [];
    page.recordsReceived = 0;
    expect(reviewExmoSpotHistory(page).transactions).toEqual([]);
    expect(page.coverage).toBe("unverified");
  });
  it("preserves swaps, bounds and safe errors", () => {
    expect(
      reviewExmoSpotHistory(
        syntheticExmoSpotHistory(owner, { symbol: "ETH/BTC" }),
      ).transactions[0].isSwap,
    ).toBe(true);
    reject({ ...fixture(), taxImport: true });
    reject({ ...fixture(), extra: "x".repeat(2 * 1024 * 1024) });
    const p = change({ client_id: "private-source\nvalue" });
    try {
      reviewExmoSpotHistory(p);
      expect.fail();
    } catch (e) {
      expect(String(e)).not.toContain("private-source");
    }
  });
});

describe("EXMO native HTTP capture to ledger", () => {
  it.each(["buy", "sell"] as const)(
    "reads %s Unix seconds and long exact IDs, with only the documented read request",
    async (side) => {
      const p = fixture(),
        raw = JSON.parse(p.records[0].rawJson);
      raw.type = side;
      const body = JSON.stringify({ BTC_USDT: [raw] })
        .replace('"trade_id":"123456"', '"trade_id":9007199254740993123')
        .replace('"order_id":"654321"', '"order_id":9007199254740993124')
        .replace(`"date":"${raw.date}"`, `"date":${raw.date}`);
      const calls: { url: string; body: string; method: string | undefined }[] =
        [];
      const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        calls.push({
          url: String(url),
          body: String(init?.body),
          method: init?.method,
        });
        return new Response(body);
      });
      const result = await readExmoSpotHistoryRaw(
        {
          ...p.scope,
          ownerId: owner,
          readOnlyConfirmation: true,
          credentials: {
            apiKey: `K-synthetic-exmo-${side}`,
            secret: "synthetic-secret",
          },
        },
        {
          fetch: fetcher,
          now: () => Date.parse(p.fetchedAt),
          requestBudget: async () => ({ ok: true }),
        },
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        url: "https://api.exmo.com/v1.1/user_trades",
        method: "POST",
      });
      const params = new URLSearchParams(calls[0].body);
      expect([...params.keys()].sort()).toEqual([
        "limit",
        "nonce",
        "offset",
        "pair",
      ]);
      expect(params.get("limit")).toBe("100");
      expect(params.get("offset")).toBe("0");
      expect(params.get("pair")).toBe("BTC_USDT");
      expect(result.records[0].jsonNumberPaths).toEqual([
        "/trade_id",
        "/order_id",
        "/date",
      ]);
      const fill = reviewSpotLedgerHistory(result).transactions[0];
      expect(fill).toMatchObject({
        type: side === "buy" ? "BUY" : "SELL",
        total: 3000,
        fee: 0.01,
        source: {
          tradeId: "9007199254740993123",
          orderId: "9007199254740993124",
        },
      });
      expect(fill.date.toISOString()).toBe(
        new Date(Number(raw.date) * 1000).toISOString(),
      );
      expect(JSON.stringify(result)).not.toContain("synthetic-secret");
    },
  );
});
