import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  bitkubOrderHistoryRequestSchema,
  bitkubOrderHistoryResultSchema,
  bitkubOrderHistoryTimeRange,
  bitkubOrderHistoryJson,
  bitkubOrderHistoryCsv,
  bitkubOrderHistoryEarliestStartDate,
  type BitkubOrderHistoryRequest,
} from "./bitkub-order-history";
import {
  readBitkubOrderHistoryRaw,
  BitkubOrderHistoryReadError,
} from "./bitkub-order-history.server";
const NOW = Date.parse("2026-09-10T09:00:00Z");
const TIME = Date.parse("2026-09-09T03:12:34Z");
const SECRET = "fixture-secret-key";
let sequence = 0;
function request(): BitkubOrderHistoryRequest {
  return {
    ownerId: "11111111-1111-4111-8111-111111111111",
    exchangeSlug: "bitkub",
    symbol: "BTC/THB",
    startDate: "2026-09-09",
    endDate: "2026-09-09",
    readOnlyConfirmation: true,
    credentials: { apiKey: `fixture-key-${++sequence}`, secret: SECRET },
  };
}
const ROW = `{"order_id":9007199254740993123,"txn_id":"9007199254740993124","side":"buy","type":"limit","rate":"2500000.00","amount":1000.1234567890123456789,"fee":"25.0000","credit":"10.0000","ts":${TIME},"order_closed_at":null,"meta":{"a/b~c":1.2300e-19}}`;
const envelope = (rows: string[], more = false, cursor = "e30=") =>
  `{"error":0,"result":[${rows.join(",")}],"pagination":{"has_next":${more},"cursor":"${cursor}"}}`;
const replaceTime = (raw: string, time: number) =>
  raw.replace(/"ts":\d+/, `"ts":${time}`);
function harness(bodies: (string | Response)[]) {
  const calls: { url: URL; init: RequestInit; headers: Headers }[] = [];
  const liveHeaders: Record<string, string>[] = [];
  const liveInits: RequestInit[] = [];
  const fetchMock = vi.fn(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: new URL(String(url)),
        init: { ...init },
        headers: new Headers(init?.headers),
      });
      liveHeaders.push(init!.headers as Record<string, string>);
      liveInits.push(init!);
      const next = bodies.shift();
      if (next === undefined) throw new Error("Unexpected request");
      return typeof next === "string" ? new Response(next) : next;
    },
  );
  const requestBudget = vi.fn(async () => ({ ok: true }));
  return {
    calls,
    liveHeaders,
    liveInits,
    fetchMock,
    requestBudget,
    dependencies: {
      fetch: fetchMock as typeof fetch,
      requestBudget,
      now: () => NOW,
    },
  };
}
function historyHarness(body = envelope([ROW])) {
  return harness([String(NOW), body]);
}
const read = readBitkubOrderHistoryRaw;

describe("Bitkub source scope and precision", () => {
  it("preserves exact numeric lexemes and source IDs with a bounded owner-scoped result", async () => {
    const input = request();
    const h = historyHarness();
    const result = await read(input, h.dependencies);
    expect(bitkubOrderHistoryResultSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({
      ownerId: input.ownerId,
      exchangeSlug: "bitkub",
      adapterId: "native:bitkub",
      adapterVersion: "2026-09-09.1",
      sourceUnit: "matched-order",
      timeBasis: "order-closed",
      coverage: "unverified",
      taxImport: false,
      recordsReceived: 1,
      recordsOutsideRange: 0,
      status: "bounded-pages",
      rangeStatus: "full-kst-days",
      permissionVerification: "not-verified",
      connectorValidation: "synthetic-only",
      economicValidation: "unverified",
    });
    expect(result.credentialFingerprint).toBe(
      createHash("sha256")
        .update(
          JSON.stringify({
            owner: input.ownerId,
            exchange: "bitkub",
            apiKey: input.credentials.apiKey,
          }),
        )
        .digest("hex"),
    );
    expect(result.records[0].orderId).toBe("9007199254740993123");
    expect(result.records[0].jsonNumberPaths).toContain("/order_id");
    expect(result.records[0].jsonNumberPaths).toContain("/meta/a~1b~0c");
    expect(JSON.parse(result.records[0].rawJson).meta["a/b~c"]).toBe(
      "1.2300e-19",
    );
    expect(JSON.stringify(result)).not.toContain(input.credentials.apiKey);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(input.credentials.secret).toBe(SECRET);
    expect(
      h.liveHeaders.every((headers) =>
        Object.values(headers).every((v) => v === ""),
      ),
    ).toBe(true);
    expect(h.liveInits.every((init) => init.body === "")).toBe(true);
    expect(h.requestBudget).toHaveBeenCalledTimes(h.calls.length);
    expect(h.requestBudget).toHaveBeenCalledWith("native:bitkub");
    expect(
      h.calls.every(
        (call) =>
          call.url.origin === "https://api.bitkub.com" &&
          call.init.redirect === "error" &&
          call.init.cache === "no-store",
      ),
    ).toBe(true);
    expect(result.records[0]).toMatchObject({
      id: null,
      sourceAmount: "1000.1234567890123456789",
      sourceAmountUnit: "quote",
      sourceAmountCurrency: "THB",
      amount: null,
      cost: null,
      feeComponents: { feePaidThb: "25.0000", feePaymentCredit: "10.0000" },
    });
  });
  it("reports a genuine empty source page without claiming complete history", async () => {
    const result = await read(
      request(),
      historyHarness(envelope([])).dependencies,
    );
    expect(result.records).toEqual([]);
    expect(result.recordsReceived).toBe(0);
    expect(result.coverage).toBe("unverified");
  });
  it("filters only the received page by inclusive full KST date bounds", async () => {
    const start = Date.parse("2026-09-09T00:00:00+09:00");
    const end = Date.parse("2026-09-09T23:59:59+09:00");
    const sourceRows = [start - 1000, start, end, end + 1000].map((t, i) =>
      replaceTime(ROW, t).replace("9007199254740993123", String(100 + i)),
    );
    const result = await read(
      request(),
      historyHarness(envelope(sourceRows)).dependencies,
    );
    expect(result.recordsReceived).toBe(4);
    expect(result.recordsOutsideRange).toBe(2);
    expect(result.records.map((r) => r.timestamp)).toEqual([start, end]);
  });
  it.each([
    { ownerId: "not-a-user" },
    { exchangeSlug: "other" },
    { symbol: "BTC/USDT?url=https://example.org" },
    { symbol: "BTC/BTC" },
    { readOnlyConfirmation: false },
    { apiUrl: "https://example.org" },
    { startDate: "2026-02-30" },
    { startDate: "2026-09-10", endDate: "2026-09-10" },
    { startDate: "2026-09-10", endDate: "2026-09-09" },
    { startDate: "2026-08-01", endDate: "2026-09-09" },
    { credentials: { apiKey: "bad", secret: SECRET } },
    { credentials: { apiKey: "valid-fixture", secret: "line\r\ninjection" } },
    {
      credentials: {
        apiKey: "valid-fixture",
        secret: SECRET,
        password: "extra",
      },
    },
  ])(
    "rejects unsafe input before rate budget or network: %j",
    async (patch) => {
      const h = historyHarness();
      await expect(
        read({ ...request(), ...patch }, h.dependencies),
      ).rejects.toMatchObject({ code: "input" });
      expect(h.fetchMock).not.toHaveBeenCalled();
      expect(h.requestBudget).not.toHaveBeenCalled();
    },
  );
  it("rejects an authenticated-owner mismatch before network", async () => {
    const h = historyHarness();
    await expect(
      read(request(), {
        ...h.dependencies,
        authenticatedOwnerId: "22222222-2222-4222-8222-222222222222",
      }),
    ).rejects.toMatchObject({ code: "input" });
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.requestBudget).not.toHaveBeenCalled();
  });
  it("binds fingerprint to owner and actual credential identity", async () => {
    const input = request();
    const first = await read(input, historyHarness().dependencies);
    const other = await read(
      { ...input, ownerId: "22222222-2222-4222-8222-222222222222" },
      historyHarness().dependencies,
    );
    expect(other.credentialFingerprint).not.toBe(first.credentialFingerprint);
    const another = await read(request(), historyHarness().dependencies);
    expect(another.credentialFingerprint).not.toBe(first.credentialFingerprint);
  });
  it("rejects duplicate source identities", async () => {
    await expect(
      read(request(), historyHarness(envelope([ROW, ROW])).dependencies),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it.each([
    "future",
    "wrong-symbol",
    "prototype",
    "secret-field",
    "secret-value",
    "deep",
  ])("rejects %s response data", async (mode) => {
    const input = request();
    let raw = ROW;
    if (mode === "future") raw = replaceTime(raw, NOW + 1000);
    if (mode === "wrong-symbol") raw = raw.replace("{", '{"sym":"ETH_THB",');
    if (mode === "prototype") raw = raw.replace("{", '{"__proto__":{},');
    if (mode === "secret-field")
      raw = raw.replace("{", '{"api_key":"redacted",');
    if (mode === "secret-value") raw = raw.replace("{", `{"echo":"${SECRET}",`);
    if (mode === "deep")
      raw = raw.replace(
        "{",
        '{"nested":' + "[".repeat(20) + "0" + "]".repeat(20) + ",",
      );
    await expect(
      read(input, historyHarness(envelope([raw])).dependencies),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("rejects unsafe source time without rounded values", async () => {
    const bad = ROW.replace(/"ts":\d+/, '"ts":9007199254740993123');
    await expect(
      read(request(), historyHarness(envelope([bad])).dependencies),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("validates the result scope again before exports", async () => {
    const result = await read(request(), historyHarness().dependencies);
    const wrong = { ...result, scope: { ...result.scope, symbol: "ETH/THB" } };
    expect(bitkubOrderHistoryResultSchema.safeParse(wrong).success).toBe(false);
    expect(() => bitkubOrderHistoryJson(wrong)).toThrow();
    expect(() => bitkubOrderHistoryCsv(wrong)).toThrow();
    expect(
      bitkubOrderHistoryResultSchema.safeParse({ ...result, taxImport: true })
        .success,
    ).toBe(false);
    expect(
      bitkubOrderHistoryResultSchema.safeParse({
        ...result,
        recordsReceived: 0,
      }).success,
    ).toBe(false);
  });
  it("exports numeric IDs as text and formula-safe cells", async () => {
    const raw = ROW.replace('"9007199254740993124"', '"=HYPERLINK(1)"');
    const result = await read(
      request(),
      historyHarness(envelope([raw])).dependencies,
    );
    expect(bitkubOrderHistoryJson(result)).toContain("9007199254740993123");
    const csv = bitkubOrderHistoryCsv(result);
    expect(csv).toContain("'9007199254740993123");
    expect(csv).toContain("'=HYPERLINK(1)");
    expect(csv).toContain("source_unit");
    expect(csv).toContain("matched-order");
  });
});

describe("Bitkub bounded transport", () => {
  it("consults application budget before each network request", async () => {
    const h = historyHarness();
    await expect(
      read(request(), {
        ...h.dependencies,
        requestBudget: async () => ({ ok: false, reset: NOW + 1000 }),
      }),
    ).rejects.toMatchObject({ code: "limit", retryAt: NOW + 1000 });
    expect(h.fetchMock).not.toHaveBeenCalled();
  });
  it.each([
    [401, "credentials"],
    [403, "credentials"],
    [429, "limit"],
    [302, "transport"],
    [503, "unavailable"],
  ])("sanitizes HTTP %i", async (status, code) => {
    const h = harness([new Response(SECRET, { status: status as number })]);
    await expect(read(request(), h.dependencies)).rejects.toMatchObject({
      code,
    });
  });
  it("rejects redirects even if the fetch implementation returns them", async () => {
    const response = new Response("{}");
    Object.defineProperty(response, "redirected", { value: true });
    await expect(
      read(request(), harness([response]).dependencies),
    ).rejects.toMatchObject({ code: "transport" });
  });
  it("rejects provider URLs outside the fixed request URL", async () => {
    const response = new Response("{}");
    Object.defineProperty(response, "url", {
      value: "https://example.org/history",
    });
    await expect(
      read(request(), harness([response]).dependencies),
    ).rejects.toMatchObject({ code: "transport" });
  });
  it("rejects excessive advertised and streamed response sizes", async () => {
    await expect(
      read(
        request(),
        harness([
          new Response("{}", { headers: { "content-length": "2097153" } }),
        ]).dependencies,
      ),
    ).rejects.toMatchObject({ code: "size" });
    await expect(
      read(
        request(),
        harness([new Response("x".repeat(2097153))]).dependencies,
      ),
    ).rejects.toMatchObject({ code: "size" });
  });
  it("bounds source pages instead of silently truncating them", async () => {
    const rows = Array.from({ length: 21 }, (_, i) =>
      ROW.replace("9007199254740993123", String(i + 1)),
    );
    await expect(
      read(request(), historyHarness(envelope(rows)).dependencies),
    ).rejects.toMatchObject({ code: "size" });
  });
  it("rejects invalid JSON and malformed UTF-8 without provider payload in error", async () => {
    for (const body of [
      new Response(SECRET),
      new Response(Uint8Array.of(0xc3, 0x28)),
    ]) {
      try {
        await read(request(), harness([body]).dependencies);
        expect.fail("Expected failure");
      } catch (error) {
        expect(error).toBeInstanceOf(BitkubOrderHistoryReadError);
        expect(String(error)).not.toContain(SECRET);
      }
    }
  });
  it("honors cancellation before any budget call", async () => {
    const cancellation = new AbortController();
    cancellation.abort();
    const h = historyHarness();
    await expect(
      read(request(), { ...h.dependencies, signal: cancellation.signal }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.requestBudget).not.toHaveBeenCalled();
  });
  it("cancels a hanging body reader", async () => {
    const cancellation = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start() {
        setTimeout(() => cancellation.abort(), 10);
      },
    });
    await expect(
      read(request(), {
        ...harness([new Response(body)]).dependencies,
        signal: cancellation.signal,
      }),
    ).rejects.toMatchObject({ code: "timeout" });
  });
  it("caps elapsed clock time even when the network resolves", async () => {
    const h = historyHarness();
    let clock = NOW;
    const fetch = vi.fn(
      async (...args: Parameters<typeof globalThis.fetch>) => {
        const out = await h.fetchMock(...args);
        clock = NOW + 30_001;
        return out;
      },
    );
    await expect(
      read(request(), { ...h.dependencies, fetch, now: () => clock }),
    ).rejects.toBeInstanceOf(BitkubOrderHistoryReadError);
  });
  it("accepts 31 completed KST days and rejects invalid clock values", () => {
    const input = {
      ...request(),
      startDate: "2026-08-10",
      endDate: "2026-09-09",
    };
    expect(bitkubOrderHistoryTimeRange(input, NOW)).not.toBeNull();
    for (const now of [NaN, Infinity, -1, 1.5])
      expect(bitkubOrderHistoryTimeRange(input, now)).toBeNull();
    expect(
      bitkubOrderHistoryRequestSchema.safeParse({ ...request(), unknown: true })
        .success,
    ).toBe(false);
  });
});

describe("Bitkub documented order units and keyset authentication", () => {
  it("fetches public server milliseconds and signs the complete v3 GET path/query", async () => {
    const input = request(),
      h = historyHarness();
    await read(input, h.dependencies);
    expect(h.calls).toHaveLength(2);
    const [clock, history] = h.calls;
    expect(clock.url.href).toBe("https://api.bitkub.com/api/v3/servertime");
    expect(clock.headers.has("X-BTK-APIKEY")).toBe(false);
    expect(history.url.href).toBe(
      "https://api.bitkub.com/api/v3/market/my-order-history?sym=BTC_THB&lmt=20&pagination_type=keyset",
    );
    expect(history.init.method).toBe("GET");
    expect(history.init.body).toBeUndefined();
    expect(history.headers.get("X-BTK-APIKEY")).toBe(input.credentials.apiKey);
    expect(history.headers.get("X-BTK-TIMESTAMP")).toBe(String(NOW));
    expect(history.headers.get("X-BTK-SIGN")).toBe(
      createHmac("sha256", SECRET)
        .update(String(NOW) + "GET" + history.url.pathname + history.url.search)
        .digest("hex"),
    );
    expect(history.url.searchParams.has("start")).toBe(false);
    expect(history.url.searchParams.has("end")).toBe(false);
  });
  it("preserves sell base quantity without inventing quote cost or a fill ID", async () => {
    const raw = ROW.replace('"side":"buy"', '"side":"sell"').replace(
      "1000.1234567890123456789",
      "0.1234567890123456789",
    );
    const result = await read(
      request(),
      historyHarness(envelope([raw])).dependencies,
    );
    expect(result.records[0]).toMatchObject({
      sourceAmount: "0.1234567890123456789",
      sourceAmountUnit: "base",
      sourceAmountCurrency: "BTC",
      id: null,
      amount: null,
      cost: null,
    });
    expect(result.records[0].fees).toEqual([
      { currency: "THB", cost: "25.0000" },
    ]);
    expect(result.records[0].feeComponents.feePaymentCredit).toBe("10.0000");
  });
  it("rejects wrong amount-unit metadata at the result boundary", async () => {
    const result = await read(request(), historyHarness().dependencies);
    expect(
      bitkubOrderHistoryResultSchema.safeParse({
        ...result,
        records: [{ ...result.records[0], sourceAmountUnit: "base" }],
      }).success,
    ).toBe(false);
    expect(
      bitkubOrderHistoryResultSchema.safeParse({
        ...result,
        records: [{ ...result.records[0], sourceAmountCurrency: "BTC" }],
      }).success,
    ).toBe(false);
    expect(
      bitkubOrderHistoryResultSchema.safeParse({
        ...result,
        records: [{ ...result.records[0], amount: "0.1" }],
      }).success,
    ).toBe(false);
  });
  it("keeps absent fee and amount fields null without zero defaults", async () => {
    const raw = ROW.replace(',"fee":"25.0000"', "")
      .replace(',"credit":"10.0000"', "")
      .replace(',"amount":1000.1234567890123456789', "");
    const result = await read(
      request(),
      historyHarness(envelope([raw])).dependencies,
    );
    expect(result.records[0].sourceAmount).toBeNull();
    expect(result.records[0].fees).toEqual([]);
    expect(result.records[0].feeComponents).toEqual({
      feePaidThb: null,
      feePaymentCredit: null,
    });
  });
  it("uses only opaque returned cursors, at most three pages, and discloses remaining pages", async () => {
    const page = (start: number) =>
      Array.from({ length: 20 }, (_, i) =>
        ROW.replace("9007199254740993123", String(start + i)),
      );
    const h = harness([
      String(NOW),
      envelope(page(1), true, "YWJj"),
      String(NOW),
      envelope(page(21), true, "ZGVm"),
      String(NOW),
      envelope(page(41), true, "Z2hp"),
    ]);
    const result = await read(request(), h.dependencies);
    expect(result).toMatchObject({
      pagesRead: 3,
      requestsMade: 6,
      recordsReceived: 60,
      providerHasMore: true,
      stopReason: "page-limit",
    });
    expect(
      h.calls
        .filter((_, i) => i % 2)
        .map((c) => c.url.searchParams.get("cursor")),
    ).toEqual([null, "YWJj", "ZGVm"]);
  });
  it("counts rows outside the requested period on every page", async () => {
    const old = replaceTime(ROW, TIME - 2 * 86400000);
    const h = harness([
      String(NOW),
      envelope([old], true, "YWJj"),
      String(NOW),
      envelope([ROW.replace("9007199254740993123", "123")]),
    ]);
    const result = await read(request(), h.dependencies);
    expect(result).toMatchObject({
      pagesRead: 2,
      recordsReceived: 2,
      recordsOutsideRange: 1,
      providerHasMore: false,
      stopReason: "source-page-end",
    });
  });
  it.each(["repeat", "empty", "url", "missing"])(
    "rejects invalid %s cursors without further network requests",
    async (mode) => {
      const first = envelope([ROW], true, "YWJj");
      const cursor =
        mode === "repeat"
          ? "YWJj"
          : mode === "url"
            ? "https://example.org"
            : "";
      const second = envelope(
        [ROW.replace("9007199254740993123", "123")],
        true,
        cursor,
      );
      const h =
        mode === "missing"
          ? historyHarness('{"error":0,"result":[],"pagination":{}}')
          : harness([String(NOW), first, String(NOW), second]);
      await expect(read(request(), h.dependencies)).rejects.toMatchObject({
        code: "invalid",
      });
      expect(h.calls.length).toBeLessThanOrEqual(4);
    },
  );
  it("rejects inconsistent order-close timestamps", async () => {
    const raw = ROW.replace(
      '"order_closed_at":null',
      `"order_closed_at":${TIME + 1}`,
    );
    await expect(
      read(request(), historyHarness(envelope([raw])).dependencies),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("rejects a stale server clock before disclosing API credentials", async () => {
    const h = harness([String(NOW - 60001)]);
    await expect(read(request(), h.dependencies)).rejects.toMatchObject({
      code: "invalid",
    });
    expect(h.calls).toHaveLength(1);
  });
  it("enforces full KST dates within rolling 90-day retention", async () => {
    const earliest = bitkubOrderHistoryEarliestStartDate(NOW)!;
    const input = { ...request(), startDate: earliest, endDate: earliest };
    expect(bitkubOrderHistoryTimeRange(input, NOW)).not.toBeNull();
    const prior = new Date(Date.parse(earliest + "T00:00:00Z") - 86400000)
      .toISOString()
      .slice(0, 10);
    expect(
      bitkubOrderHistoryTimeRange({ ...input, startDate: prior }, NOW),
    ).toBeNull();
    expect(bitkubOrderHistoryEarliestStartDate(NaN)).toBeNull();
  });
  it("checks the request budget before the authenticated page as well as server time", async () => {
    const h = historyHarness();
    let calls = 0;
    await expect(
      read(request(), {
        ...h.dependencies,
        requestBudget: async () => ({ ok: ++calls < 2 }),
      }),
    ).rejects.toMatchObject({ code: "limit" });
    expect(h.calls).toHaveLength(1);
  });
});

it("enforces the 2 MiB exported-result budget after lossless JSON expansion", async () => {
  const sourceRows = Array.from({ length: 60 }, (_, i) => {
    const row = ROW.replace("9007199254740993123", String(1000 + i));
    return row.replace(
      "{",
      '{"padding":' + JSON.stringify('"'.repeat(14000)) + ",",
    );
  });
  const h = harness([
    String(NOW),
    envelope(sourceRows.slice(0, 20), true, "YWJj"),
    String(NOW),
    envelope(sourceRows.slice(20, 40), true, "ZGVm"),
    String(NOW),
    envelope(sourceRows.slice(40, 60)),
  ]);
  await expect(read(request(), h.dependencies)).rejects.toMatchObject({
    code: "size",
  });
});

it("enforces a cumulative 4 MiB provider-byte budget across keyset pages", async () => {
  const oversizedPage = (id: number, cursor: string) =>
    envelope(
      [ROW.replace("9007199254740993123", String(id))],
      true,
      cursor,
    ).replace("{", '{"padding":' + JSON.stringify("x".repeat(1500000)) + ",");
  const h = harness([
    String(NOW),
    oversizedPage(1, "YWJj"),
    String(NOW),
    oversizedPage(2, "ZGVm"),
    String(NOW),
    oversizedPage(3, "Z2hp"),
  ]);
  await expect(read(request(), h.dependencies)).rejects.toMatchObject({
    code: "size",
  });
  expect(h.calls).toHaveLength(6);
});
