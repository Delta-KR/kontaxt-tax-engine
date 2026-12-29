import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import Papa from "papaparse";
import {
  readBitfinexSourceCsv,
  bitfinexSourceCsvResultSchema,
  validateBitfinexSourceCsv,
  bitfinexSourceCsvJson,
  bitfinexSourceCsvExport,
  BITFINEX_CSV_FIELDS,
  BITFINEX_CSV_SPEC,
} from "../bitfinex-trades-source-csv";
const owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const fields = [...BITFINEX_CSV_FIELDS];
const cells = [
  "900719925474099312345",
  "BTC/USD",
  "-0.123456789123456789",
  "60123.456789123456789",
  "-0.000000000000000001",
  "-0.2",
  "BTC",
  "16-09-26 02:30:00",
  "900719925474099399999",
];
const csv = (rows = [cells], headers: string[] = fields) =>
  Papa.unparse([headers, ...rows]);
const request = (text = csv(), name = "trades.csv") => ({
  ownerId: owner,
  requestId: other,
  file: new File([text], name, { type: "text/csv" }),
});
async function success(q = request()) {
  const r = await readBitfinexSourceCsv(q);
  if (!r.ok) throw Error(r.error);
  return r.result;
}
describe("Bitfinex official source CSV recognition", () => {
  it("reads the checked-in specification fixture with its exact decimal text", async () => {
    const text = readFileSync(
      new URL("./fixtures/bitfinex/trades-spec-synthetic.csv", import.meta.url),
      "utf8",
    );
    const result = await success(request(text));
    expect(result.count).toBe(2);
    expect(result.rows[1][2]).toBe("1.000000000000000001");
    expect(result.rows[1][4]).toBe("0");
    expect(result.rows[1][5]).toBe("");
    expect(result.parserValidation).toBe("official-source-specification");
  });
  it("recognizes official columns and preserves precision, signed fees and raw date without trade conversion", async () => {
    const q = request(),
      r = await success(q);
    expect(r.rows).toEqual([cells]);
    expect(r.documentSha256).toBe(
      createHash("sha256").update(csv()).digest("hex"),
    );
    expect(r).toMatchObject({
      ownerId: owner,
      requestId: other,
      exchangeId: "bitfinex",
      count: 1,
      productClassification: "unverified",
      timezone: "unverified",
      fileCoverage: "all-rows",
      accountHistoryCoverage: "unknown",
      taxImport: false,
      specification: BITFINEX_CSV_SPEC,
    });
    expect(validateBitfinexSourceCsv(r, q)).toEqual(r);
  });
  it("accepts official order-trades variant without FEE PERC, reordered columns, BOM and CRLF", async () => {
    const indexes = [8, 7, 6, 4, 3, 2, 1, 0],
      headers = indexes.map((i) => fields[i]);
    const r = await success(
      request("\uFEFF" + csv([indexes.map((i) => cells[i])], headers)),
    );
    expect(r.headers).toEqual(headers);
    expect(r.rows[0]).toEqual(indexes.map((i) => cells[i]));
  });
  it("keeps empty cells, negative zero and duplicate source IDs, without inferring zero or deduplicating", async () => {
    const row = [...cells];
    row[2] = "-0";
    row[4] = "";
    row[5] = "";
    const r = await success(request(csv([row, row])));
    expect(r.rows).toEqual([row, row]);
    expect(r.count).toBe(2);
    expect(r.accountHistoryCoverage).toBe("unknown");
  });
  it("reads all data rows beyond preview/table limits", async () => {
    const rows = Array.from({ length: 123 }, (_, i) => [
      String(i),
      ...cells.slice(1),
    ]);
    const r = await success(request(csv(rows)));
    expect(r.count).toBe(123);
    expect(r.rows[122][0]).toBe("122");
    expect(JSON.parse(bitfinexSourceCsvJson(r)).rows).toEqual(rows);
  });
  it("accepts exactly 10,000 rows and rejects the 10,001st without truncation", async () => {
    const rows = Array.from({ length: 10_000 }, () => [
      "1",
      "BTC/USD",
      "1",
      "1",
      "0",
      "0",
      "USD",
      "2026-09-16",
      "2",
    ]);
    expect((await success(request(csv(rows)))).count).toBe(10_000);
    expect(
      (await readBitfinexSourceCsv(request(csv([...rows, rows[0]])))).ok,
    ).toBe(false);
  });
  it("accepts a header-only file but does not claim an empty account", async () => {
    const r = await success(request(csv([])));
    expect(r.count).toBe(0);
    expect(r.accountHistoryCoverage).toBe("unknown");
  });
  it.each([
    csv([cells.slice(0, -1)], fields.slice(0, -1)),
    csv([cells], [...fields.slice(0, -1), "#"]),
    csv([[...cells, "private@example.test"]], [...fields, "EMAIL"]),
    csv([cells]).replace("ORDER ID", "OFFER ID"),
    csv([cells]).replace("PAIR", "CURRENCY"),
    csv([cells]).replace("PRICE", "RATE"),
    csv([cells]).replaceAll(",", ";"),
    "report generated for user\n" + csv(),
  ])(
    "rejects unsupported/missing/duplicate/extra columns without treating another report as trades",
    async (text) => {
      const r = await readBitfinexSourceCsv(request(text));
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).not.toContain("private@example");
    },
  );
  it.each([
    csv() + "\r\n1,2",
    csv() + "\r\n" + cells.map((x, i) => (i === 2 ? '"unclosed' : x)).join(","),
    csv() + "\r\n" + cells.map((x, i) => (i === 2 ? 'bad"quote' : x)).join(","),
    csv().replace("BTC/USD", "BTC\u0000/USD"),
    csv().replace("BTC/USD", "x".repeat(257)),
    csv().replace("BTC/USD", '"BTC\nUSD"'),
  ])(
    "validates every row and bounds unsafe cell/CSV structure",
    async (text) => {
      expect((await readBitfinexSourceCsv(request(text))).ok).toBe(false);
    },
  );
  it("validates invalid data after the table first page", async () => {
    const rows = Array.from({ length: 51 }, () => [...cells]);
    rows[50][3] = "x".repeat(257);
    expect((await readBitfinexSourceCsv(request(csv(rows)))).ok).toBe(false);
  });
  it.each(["trades.xlsx", "trades.csv\n", "x".repeat(256) + ".csv"])(
    "rejects unsupported filename %s",
    async (name) => {
      expect((await readBitfinexSourceCsv(request(csv(), name))).ok).toBe(
        false,
      );
    },
  );
  it("rejects oversized/empty files, invalid UTF8 and inconsistent file size", async () => {
    expect((await readBitfinexSourceCsv(request(""))).ok).toBe(false);
    expect(
      (await readBitfinexSourceCsv(request("x".repeat(3_000_001)))).ok,
    ).toBe(false);
    const q = request();
    q.file = new File([new Uint8Array([0xff, 0xfe])], "trades.csv");
    expect((await readBitfinexSourceCsv(q)).ok).toBe(false);
    const otherQ = request();
    vi.spyOn(otherQ.file, "arrayBuffer").mockResolvedValue(new ArrayBuffer(1));
    expect((await readBitfinexSourceCsv(otherQ)).ok).toBe(false);
  });
  it("binds owner, request, file name and byte length; rejects edited result shape", async () => {
    const q = request(),
      r = await success(q);
    for (const patch of [
      { ownerId: other },
      { requestId: owner },
      { filename: "other.csv" },
      { fileBytes: 1 },
      { count: 2 },
      { exchangeId: "coinbase" },
      { taxImport: true },
      { rows: [[...cells, "extra"]] },
    ])
      expect(validateBitfinexSourceCsv({ ...r, ...patch }, q)).toBeNull();
    expect(
      bitfinexSourceCsvResultSchema.safeParse({
        ...r,
        headers: [...r.headers.slice(0, -1), "#"],
      }).success,
    ).toBe(false);
  });
  it("exports all original cell strings in JSON and protects formulas/long numbers in annotated CSV", async () => {
    const row = [...cells];
    row[1] = ' =HYPERLINK("https://example.test")';
    row[7] = "+1";
    const r = await success(request(csv([row]))),
      json = JSON.parse(bitfinexSourceCsvJson(r));
    expect(json.rows[0]).toEqual(row);
    const out = Papa.parse<string[]>(
      bitfinexSourceCsvExport(r).replace(/^\uFEFF/, ""),
    ).data;
    expect(JSON.parse(out[0][1]).taxImport).toBe(false);
    expect(out[3][0]).toBe("'" + row[0]);
    expect(out[3][1]).toBe("'" + row[1]);
    expect(out[3][2]).toBe("'" + row[2]);
    expect(out[3][7]).toBe("'" + row[7]);
  });
  it("reads locally without fetch, and sanitizes unexpected file errors", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(Error("must not fetch"));
    try {
      await success();
      expect(fetch).not.toHaveBeenCalled();
      const q = request();
      vi.spyOn(q.file, "arrayBuffer").mockRejectedValue(
        Error("private filename and data"),
      );
      const r = await readBitfinexSourceCsv(q);
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).not.toContain("private filename");
    } finally {
      fetch.mockRestore();
    }
  });
  it("rejects invalid owner/request before reading bytes", async () => {
    const q = request(),
      read = vi.spyOn(q.file, "arrayBuffer");
    expect((await readBitfinexSourceCsv({ ...q, ownerId: "bad" })).ok).toBe(
      false,
    );
    expect((await readBitfinexSourceCsv({ ...q, requestId: "bad" })).ok).toBe(
      false,
    );
    expect(read).not.toHaveBeenCalled();
  });
});
