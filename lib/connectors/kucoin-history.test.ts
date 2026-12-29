import { describe, expect, it } from "vitest";
import Papa from "papaparse";
import {
  kucoinHistoryCsv,
  kucoinHistoryJson,
  kucoinHistoryRequestSchema,
  kucoinHistoryResultSchema,
  kucoinHistoryTimeRange,
} from "./kucoin-history";
import { syntheticKucoinHistory } from "@/lib/testing/kucoin-history-fixtures";

const owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const scope = {
  symbol: "BTC-USDT",
  startDate: "2026-09-08",
  endDate: "2026-09-08",
};
const now = Date.parse("2026-09-09T00:00:00Z");
describe("KuCoin raw evidence and six-day KST contract", () => {
  it("uses completed KST days with a 2-minute settling margin", () => {
    expect(kucoinHistoryTimeRange(scope, now)).toEqual({
      startTime: 1788793200000,
      endTime: 1788879599999,
    });
    expect(
      kucoinHistoryTimeRange(scope, Date.parse("2026-09-08T15:01:59.999Z")),
    ).toBeNull();
    expect(
      kucoinHistoryTimeRange(scope, Date.parse("2026-09-08T15:02:00Z")),
    ).not.toBeNull();
    expect(
      kucoinHistoryTimeRange({ ...scope, startDate: "2026-09-03" }, now),
    ).not.toBeNull();
    expect(
      kucoinHistoryTimeRange({ ...scope, startDate: "2026-09-02" }, now),
    ).toBeNull();
  });
  it.each([
    { endDate: "2026-09-09" },
    { startDate: "2026-09-09" },
    { startDate: "2026-02-30" },
    { symbol: "BTC-USDT&orderId=1" },
    { symbol: "BTC/USDT" },
    { startDate: "not-a-date" },
  ])("rejects unsafe scope %j", (patch) => {
    expect(kucoinHistoryTimeRange({ ...scope, ...patch }, now)).toBeNull();
  });
  it("keeps exact IDs, signed fees/tax, empty strings and boolean in strict JSON", () => {
    const result = syntheticKucoinHistory(owner, scope);
    expect(JSON.parse(kucoinHistoryJson(result))).toEqual(result);
    expect(result.schemaVersion).toBe(2);
    expect(result.sourceVersion).toBe("kucoin-classic-native-v1");
    expect(JSON.parse(result.records[0].rawJson)).toEqual(
      result.records[0].raw,
    );
    expect(result.records[0].jsonNumberPaths).toEqual([
      "/id",
      "/tradeId",
      "/createdAt",
    ]);
    expect(result.records[1].raw.tradeId).toBe("11029373945659393");
    expect(result.records[0].raw.fee).toBe("-0.000000000000000001");
    expect(result.records[0].raw.stop).toBe("");
    expect(result.records[0].raw.forceTaker).toBe(false);
  });
  it("protects spreadsheet formula cells and numeric IDs with reversible markers", () => {
    const result = syntheticKucoinHistory(owner, scope);
    result.records[0].raw.feeCurrency = "=DANGEROUS()";
    const csv = kucoinHistoryCsv(result);
    const rows = Papa.parse<string[]>(csv, { skipEmptyLines: true }).data;
    const header = rows.findIndex((row) => row[0] === "sourceId");
    const keyed = Object.fromEntries(
      rows[header].map((name, i) => [name, rows[header + 1][i]]),
    );
    expect(keyed.tradeId).toBe("'11029373945659392");
    expect(keyed.fee).toBe("'-0.000000000000000001");
    expect(keyed.feeCurrency).toBe("'=DANGEROUS()");
    expect(keyed.protectedFields.split("|")).toContain("feeCurrency");
    expect(keyed.jsonNumberFields).toBe("id|tradeId|createdAt");
    expect(keyed.rawJson).toBe(result.records[0].rawJson);
    expect(JSON.parse(keyed.jsonNumberPaths)).toEqual(
      result.records[0].jsonNumberPaths,
    );
    expect(csv).toContain("kucoin-classic-native-v1");
    expect(csv).toContain("unverified");
    expect(csv).not.toContain(owner);
  });
  it.each([
    "owner",
    "identity",
    "symbol",
    "time",
    "extra",
    "duplicate",
    "unknown-number-field",
  ])("rejects corrupted evidence %s", (mode) => {
    const result = syntheticKucoinHistory(owner, scope);
    if (mode === "owner") result.ownerId = "not-an-owner";
    if (mode === "identity") result.records[0].sourceId = "foreign";
    if (mode === "symbol") result.records[0].raw.symbol = "ETH-USDT";
    if (mode === "time")
      result.records[0].raw.createdAt = String(
        result.requestedRange.endTime + 1,
      );
    if (mode === "extra") Object.assign(result, { apiKey: "secret" });
    if (mode === "duplicate") result.records.push(result.records[0]);
    if (mode === "unknown-number-field")
      Object.assign(result.records[0], { jsonNumberFields: ["fee"] });
    expect(kucoinHistoryResultSchema.safeParse(result).success).toBe(false);
    expect(() => kucoinHistoryJson(result)).toThrow();
    expect(() => kucoinHistoryCsv(result)).toThrow();
  });
  it("request schema accepts only the chosen pair/time/key scope", () => {
    const request = {
      ...scope,
      ownerId: owner,
      apiKey: "syntheticKey12345",
      apiSecret: "syntheticSecret12345",
      passphrase: "syntheticPass12345",
      apiVersion: "3",
    };
    expect(kucoinHistoryRequestSchema.safeParse(request).success).toBe(true);
    for (const patch of [
      { orderId: "1" },
      { url: "http://localhost" },
      { apiVersion: "1" },
      { previous: [] },
      { ownerId: "other" },
    ]) {
      expect(
        kucoinHistoryRequestSchema.safeParse({ ...request, ...patch }).success,
      ).toBe(false);
    }
  });
});
