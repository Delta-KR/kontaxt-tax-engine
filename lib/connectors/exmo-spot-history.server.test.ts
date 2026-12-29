import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  exmoSpotHistoryRequestSchema,
  exmoSpotHistoryResultSchema,
  exmoSpotHistoryTimeRange,
  exmoSpotHistoryJson,
  exmoSpotHistoryCsv,
  type ExmoSpotHistoryRequest,
} from "./exmo-spot-history";
import {
  readExmoSpotHistoryRaw,
  ExmoSpotHistoryReadError,
} from "./exmo-spot-history.server";
const NOW = Date.parse("2026-09-10T09:00:00Z");
const TIME = Date.parse("2026-09-09T03:12:34Z");
const SECRET = "fixture-secret-key";
let sequence = 0;
function request(): ExmoSpotHistoryRequest {
  return {
    ownerId: "11111111-1111-4111-8111-111111111111",
    exchangeSlug: "exmo",
    symbol: "BTC/USD",
    startDate: "2026-09-09",
    endDate: "2026-09-09",
    readOnlyConfirmation: true,
    credentials: { apiKey: `K-fixture-key-${++sequence}`, secret: SECRET },
  };
}
const ROW = `{"trade_id":9007199254740993123,"order_id":"9007199254740993124","date":${TIME / 1000},"pair":"BTC_USD","type":"buy","price":5000.1234567890123456789,"quantity":0.0000000000000000123,"amount":"0.0000000000000615","commission_amount":"0.2","commission_currency":"USD","exec_type":"taker","client_id":"client","meta":{"a/b~c":1.2300e-19}}`;
const envelope = (rows: string[]) => `{"BTC_USD":[${rows.join(",")}]}`;
const replaceTime = (raw: string, time: number) =>
  raw.replace(/"date":\d+/, `"date":${time / 1000}`);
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
  return harness([body]);
}
const read = readExmoSpotHistoryRaw;

describe("EXMO source scope and precision", () => {
  it("preserves exact numeric lexemes and source IDs with a bounded owner-scoped result", async () => {
    const input = request();
    const h = historyHarness();
    const result = await read(input, h.dependencies);
    expect(exmoSpotHistoryResultSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({
      ownerId: input.ownerId,
      exchangeSlug: "exmo",
      adapterId: "native:exmo",
      adapterVersion: "2026-09-09.1",
      sourceUnit: "execution",
      timeBasis: "trade-executed",
      coverage: "unverified",
      taxImport: false,
      recordsReceived: 1,
      recordsOutsideRange: 0,
      status: "single-page",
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
            exchange: "exmo",
            apiKey: input.credentials.apiKey,
          }),
        )
        .digest("hex"),
    );
    expect(result.records[0].id).toBe("9007199254740993123");
    expect(result.records[0].jsonNumberPaths).toContain("/trade_id");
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
    expect(h.requestBudget).toHaveBeenCalledWith("native:exmo");
    expect(
      h.calls.every(
        (call) =>
          call.url.origin === "https://api.exmo.com" &&
          call.init.redirect === "error" &&
          call.init.cache === "no-store",
      ),
    ).toBe(true);
    expect(result.records[0]).toMatchObject({
      price: "5000.1234567890123456789",
      amount: "0.0000000000000000123",
      cost: "0.0000000000000615",
      fees: [{ currency: "USD", cost: "0.2" }],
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
    { credentials: { apiKey: "K-valid-fixture", secret: "line\r\ninjection" } },
    {
      credentials: {
        apiKey: "K-valid-fixture",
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
    if (mode === "wrong-symbol") raw = raw.replace("BTC_USD", "ETH_USD");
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
    const bad = ROW.replace(/"date":\d+/, '"date":9007199254740993123');
    await expect(
      read(request(), historyHarness(envelope([bad])).dependencies),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("validates the result scope again before exports", async () => {
    const result = await read(request(), historyHarness().dependencies);
    const wrong = { ...result, scope: { ...result.scope, symbol: "ETH/USD" } };
    expect(exmoSpotHistoryResultSchema.safeParse(wrong).success).toBe(false);
    expect(() => exmoSpotHistoryJson(wrong)).toThrow();
    expect(() => exmoSpotHistoryCsv(wrong)).toThrow();
    expect(
      exmoSpotHistoryResultSchema.safeParse({ ...result, taxImport: true })
        .success,
    ).toBe(false);
    expect(
      exmoSpotHistoryResultSchema.safeParse({ ...result, recordsReceived: 0 })
        .success,
    ).toBe(false);
  });
  it("exports numeric IDs as text and formula-safe cells", async () => {
    const raw = ROW.replace('"9007199254740993124"', '"=HYPERLINK(1)"');
    const result = await read(
      request(),
      historyHarness(envelope([raw])).dependencies,
    );
    expect(exmoSpotHistoryJson(result)).toContain("9007199254740993123");
    const csv = exmoSpotHistoryCsv(result);
    expect(csv).toContain("'9007199254740993123");
    expect(csv).toContain("'=HYPERLINK(1)");
    expect(csv).toContain("source_unit");
    expect(csv).toContain("execution");
  });
});

describe("EXMO bounded transport", () => {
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
    const rows = Array.from({ length: 101 }, (_, i) =>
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
        expect(error).toBeInstanceOf(ExmoSpotHistoryReadError);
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
    ).rejects.toBeInstanceOf(ExmoSpotHistoryReadError);
  });
  it("accepts 31 completed KST days and rejects invalid clock values", () => {
    const input = {
      ...request(),
      startDate: "2026-08-10",
      endDate: "2026-09-09",
    };
    expect(exmoSpotHistoryTimeRange(input, NOW)).not.toBeNull();
    for (const now of [NaN, Infinity, -1, 1.5])
      expect(exmoSpotHistoryTimeRange(input, now)).toBeNull();
    expect(
      exmoSpotHistoryRequestSchema.safeParse({ ...request(), unknown: true })
        .success,
    ).toBe(false);
  });
});

describe("EXMO official authentication", () => {
  it("signs exactly the once-encoded form body and sends no query or trading endpoint", async () => {
    const input = request(),
      h = historyHarness();
    await read(input, h.dependencies);
    expect(h.calls).toHaveLength(1);
    const call = h.calls[0];
    expect(call.url.href).toBe("https://api.exmo.com/v1.1/user_trades");
    expect(call.init.method).toBe("POST");
    expect(call.headers.get("Key")).toBe(input.credentials.apiKey);
    expect(call.headers.get("Content-Type")).toBe(
      "application/x-www-form-urlencoded",
    );
    expect(call.init.body).toBe(`pair=BTC_USD&limit=100&offset=0&nonce=${NOW}`);
    expect(call.headers.get("Sign")).toBe(
      createHmac("sha512", SECRET).update(String(call.init.body)).digest("hex"),
    );
  });
  it("increases nonces for the same key even with a fixed millisecond clock", async () => {
    const input = request(),
      a = historyHarness(),
      b = historyHarness();
    await read(input, a.dependencies);
    await read(input, b.dependencies);
    const first = Number(
      new URLSearchParams(String(a.calls[0].init.body)).get("nonce"),
    );
    const second = Number(
      new URLSearchParams(String(b.calls[0].init.body)).get("nonce"),
    );
    expect(second).toBe(first + 1);
  });
  it("blocks simultaneous same-key requests and releases the lease after completion", async () => {
    const input = request();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = read(input, {
      ...historyHarness().dependencies,
      fetch: async () => {
        await gate;
        return new Response(envelope([ROW]));
      },
    });
    await vi.waitFor(() => expect(release).toBeDefined());
    await expect(
      read(input, historyHarness().dependencies),
    ).rejects.toMatchObject({ code: "nonce" });
    release!();
    await first;
    await expect(
      read(input, historyHarness().dependencies),
    ).resolves.toMatchObject({ recordsReceived: 1 });
  });
  it("never retries a provider nonce failure", async () => {
    const h = historyHarness(
      '{"result":false,"error":"Error 40004: ' + SECRET + '"}',
    );
    await expect(read(request(), h.dependencies)).rejects.toMatchObject({
      code: "nonce",
    });
    expect(h.calls).toHaveLength(1);
  });
  it("requires the documented K- API-key prefix", async () => {
    const input = request();
    input.credentials.apiKey = "other-valid-key";
    await expect(
      read(input, historyHarness().dependencies),
    ).rejects.toMatchObject({ code: "input" });
  });
  it("rejects another pair envelope and preserves unidentified fee currency", async () => {
    await expect(
      read(request(), historyHarness('{"ETH_USD":[]}').dependencies),
    ).rejects.toMatchObject({ code: "invalid" });
    const raw = ROW.replace(',"commission_currency":"USD"', "");
    const result = await read(
      request(),
      historyHarness(envelope([raw])).dependencies,
    );
    expect(result.records[0].fees).toEqual([{ cost: "0.2", currency: null }]);
  });
  it("does not claim continuation when the page contains fewer than 100 rows", async () => {
    const result = await read(request(), historyHarness().dependencies);
    expect(result.pageLimitReached).toBe(false);
    const rows = Array.from({ length: 100 }, (_, i) =>
      ROW.replace("9007199254740993123", String(i + 1)),
    );
    expect(
      (await read(request(), historyHarness(envelope(rows)).dependencies))
        .pageLimitReached,
    ).toBe(true);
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
  const h = historyHarness(envelope(sourceRows));
  await expect(read(request(), h.dependencies)).rejects.toMatchObject({
    code: "size",
  });
});
