import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  revolutxSpotHistoryRequestSchema,
  revolutxSpotHistoryResultSchema,
  revolutxSpotHistoryTimeRange,
  revolutxSpotHistoryJson,
  revolutxSpotHistoryCsv,
  type RevolutxSpotHistoryRequest,
} from "./revolutx-spot-history";
import {
  readRevolutxSpotHistoryRaw,
  RevolutxSpotHistoryReadError,
} from "./revolutx-spot-history.server";
const NOW = Date.parse("2026-09-10T09:00:00Z"),
  TIME = Date.parse("2026-09-09T03:12:34Z");
const KEY_PAIR = generateKeyPairSync("ed25519");
const PEM = KEY_PAIR.privateKey
  .export({ format: "pem", type: "pkcs8" })
  .toString();
let sequence = 0;
function request(): RevolutxSpotHistoryRequest {
  return {
    ownerId: "11111111-1111-4111-8111-111111111111",
    exchangeSlug: "revolutx",
    symbol: "BTC/USD",
    startDate: "2026-09-09",
    endDate: "2026-09-09",
    readOnlyConfirmation: true,
    credentials: {
      apiKey: String(++sequence).padStart(64, "A"),
      apiPrivateKeyPem: PEM,
    },
  };
}
const ROW = `{"tid":9007199254740993123,"oid":"9007199254740993124","tdt":${TIME},"pdt":${TIME + 1000},"pc":"USD","qc":"BTC","pn":"MONE","qn":"UNIT","ve":"REVX","vp":"REVX","p":5000.1234567890123456789,"q":0.0000000000000000123,"s":"buy","im":false,"meta":{"a/b~c":1.2300e-19}}`;
const envelope = (rows: string[], cursor: string | null | undefined = null) =>
  `{"data":[${rows.join(",")}],"metadata":{"timestamp":${TIME}${cursor === undefined ? "" : `,"next_cursor":${JSON.stringify(cursor)}`}}}`;
function harness(bodies: (string | Response)[]) {
  const calls: { url: URL; init: RequestInit; headers: Headers }[] = [],
    liveHeaders: Record<string, string>[] = [];
  const fetchMock = vi.fn(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: new URL(String(url)),
        init: { ...init },
        headers: new Headers(init?.headers),
      });
      liveHeaders.push(init!.headers as Record<string, string>);
      const next = bodies.shift();
      if (next === undefined) throw new Error("Unexpected request");
      return typeof next === "string" ? new Response(next) : next;
    },
  );
  const requestBudget = vi.fn(async () => ({ ok: true }));
  return {
    calls,
    liveHeaders,
    fetchMock,
    requestBudget,
    dependencies: {
      fetch: fetchMock as typeof fetch,
      requestBudget,
      now: () => NOW,
    },
  };
}
function historyHarness(body: string | Response = envelope([ROW])) {
  return harness([body]);
}
const read = readRevolutxSpotHistoryRaw;
const idReplace = (raw: string, id: string) =>
  raw.replace("9007199254740993123", id);
const timeReplace = (raw: string, time: number) =>
  raw.replace(/"tdt":\d+/, `"tdt":${time}`);
describe("Revolut X source evidence", () => {
  it("preserves source numeric tokens, IDs and raw pointers without tax readiness", async () => {
    const input = request(),
      h = historyHarness(),
      result = await read(input, h.dependencies);
    expect(revolutxSpotHistoryResultSchema.safeParse(result).success).toBe(
      true,
    );
    expect(result).toMatchObject({
      ownerId: input.ownerId,
      adapterId: "native:revolutx",
      adapterVersion: "2026-09-09.1",
      sourceUnit: "execution",
      timeBasis: "trade-executed",
      coverage: "unverified",
      taxImport: false,
      recordsReceived: 1,
      recordsOutsideRange: 0,
      status: "single-page",
      permissionVerification: "not-verified",
      connectorValidation: "synthetic-only",
      economicValidation: "unverified",
    });
    expect(result.records[0]).toMatchObject({
      id: "9007199254740993123",
      orderId: "9007199254740993124",
      timestamp: TIME,
      price: "5000.1234567890123456789",
      amount: "0.0000000000000000123",
      cost: null,
      fees: [],
    });
    expect(result.records[0].jsonNumberPaths).toContain("/tid");
    expect(result.records[0].jsonNumberPaths).toContain("/meta/a~1b~0c");
    expect(JSON.parse(result.records[0].rawJson).meta["a/b~c"]).toBe(
      "1.2300e-19",
    );
    expect(JSON.stringify(result)).not.toContain(input.credentials.apiKey);
    expect(
      h.liveHeaders.every((headers) =>
        Object.values(headers).every((value) => value === ""),
      ),
    ).toBe(true);
    expect(
      h.calls.every(
        (call) =>
          call.init.method === "GET" &&
          call.init.body === undefined &&
          call.init.cache === "no-store" &&
          call.init.redirect === "error" &&
          call.url.origin === "https://revx.revolut.com",
      ),
    ).toBe(true);
    expect(h.requestBudget).toHaveBeenCalledWith("native:revolutx");
    expect(result.providerHasMore).toBe(false);
    expect(result.providerCursor).toBeNull();
  });
  it("returns an empty page as incomplete source evidence", async () => {
    const result = await read(
      request(),
      historyHarness(envelope([])).dependencies,
    );
    expect(result.records).toEqual([]);
    expect(result.recordsReceived).toBe(0);
    expect(result.coverage).toBe("unverified");
  });
  it("filters the received records against inclusive full KST days", async () => {
    const start = Date.parse("2026-09-09T00:00:00+09:00"),
      end = start + 86_400_000 - 1;
    const rows = [start - 1, start, end, end + 1].map((time, index) =>
      idReplace(timeReplace(ROW, time), String(index + 1)),
    );
    const result = await read(
      request(),
      historyHarness(envelope(rows)).dependencies,
    );
    expect(result.recordsReceived).toBe(4);
    expect(result.recordsOutsideRange).toBe(2);
    expect(result.records.map((r) => r.timestamp)).toEqual([start, end]);
  });
  it.each([
    { ownerId: "not-user" },
    { exchangeSlug: "other" },
    { symbol: "BTC/USDT?url=https://example.org" },
    { symbol: "BTC/BTC" },
    { readOnlyConfirmation: false },
    { apiUrl: "https://example.org" },
    { startDate: "2026-02-30" },
    { startDate: "2026-09-10", endDate: "2026-09-10" },
    { startDate: "2026-09-10", endDate: "2026-09-09" },
    { startDate: "2026-08-01", endDate: "2026-09-09" },
    { credentials: { apiKey: "bad" } },
  ])("rejects unsafe input before budget or network: %j", async (patch) => {
    const h = historyHarness();
    await expect(
      read({ ...request(), ...patch }, h.dependencies),
    ).rejects.toMatchObject({ code: "input" });
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.requestBudget).not.toHaveBeenCalled();
  });
  it("binds authenticated owner before network and fingerprint to owner/key", async () => {
    const h = historyHarness();
    await expect(
      read(request(), {
        ...h.dependencies,
        authenticatedOwnerId: "22222222-2222-4222-8222-222222222222",
      }),
    ).rejects.toMatchObject({ code: "input" });
    expect(h.calls).toHaveLength(0);
    const input = request(),
      first = await read(input, historyHarness().dependencies),
      other = await read(
        { ...input, ownerId: "22222222-2222-4222-8222-222222222222" },
        historyHarness().dependencies,
      ),
      newKey = await read(request(), historyHarness().dependencies);
    expect(first.credentialFingerprint).not.toBe(other.credentialFingerprint);
    expect(first.credentialFingerprint).not.toBe(newKey.credentialFingerprint);
  });
  it("rejects duplicate identities even outside selected dates", async () => {
    await expect(
      read(request(), historyHarness(envelope([ROW, ROW])).dependencies),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it.each([
    "future",
    "prototype",
    "secret-field",
    "secret-value",
    "deep",
    "unsafe-time",
  ])("rejects %s source data", async (mode) => {
    const input = request();
    let row = ROW;
    if (mode === "future") row = timeReplace(row, NOW + 1);
    if (mode === "prototype") row = row.replace("{", '{"__proto__":{},');
    if (mode === "secret-field") row = row.replace("{", '{"api_key":"echo",');
    if (mode === "secret-value")
      row = row.replace("{", `{"echo":"${input.credentials.apiKey}",`);
    if (mode === "deep")
      row = row.replace(
        "{",
        '{"nested":' + "[".repeat(20) + "0" + "]".repeat(20) + ",",
      );
    if (mode === "unsafe-time")
      row = row.replace(/"tdt":\d+/, '"tdt":9007199254740993123');
    await expect(
      read(input, historyHarness(envelope([row])).dependencies),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("retains cursor evidence but makes no continuation request", async () => {
    const h = historyHarness(envelope([ROW], "nextopaque123")),
      result = await read(request(), h.dependencies);
    expect(result.providerCursor).toBe("nextopaque123");
    expect(result.providerHasMore).toBe(true);
    expect(h.calls).toHaveLength(1);
    const missing = await read(
      request(),
      historyHarness(
        envelope([ROW])
          .replace(',"next_cursor":null', "")
          .replace('"next_cursor":null', ""),
      ).dependencies,
    );
    expect(missing.providerHasMore).toBeNull();
  });
  it("validates exported scope, counts, source unit and tax flag", async () => {
    const result = await read(request(), historyHarness().dependencies);
    for (const wrong of [
      { ...result, scope: { ...result.scope, symbol: "ETH/USD" } },
      { ...result, taxImport: true },
      { ...result, sourceUnit: "matched-order" },
      { ...result, recordsReceived: 0 },
      { ...result, providerHasMore: true, providerCursor: null },
    ])
      expect(revolutxSpotHistoryResultSchema.safeParse(wrong).success).toBe(
        false,
      );
    const wrong = { ...result, scope: { ...result.scope, symbol: "ETH/USD" } };
    expect(() => revolutxSpotHistoryJson(wrong)).toThrow();
    expect(() => revolutxSpotHistoryCsv(wrong)).toThrow();
  });
  it("exports IDs as text and protects formula cells", async () => {
    const result = await read(
      request(),
      historyHarness(
        envelope([ROW.replace('"9007199254740993124"', '"=HYPERLINK(1)"')]),
      ).dependencies,
    );
    expect(revolutxSpotHistoryJson(result)).toContain("9007199254740993123");
    expect(revolutxSpotHistoryCsv(result)).toContain("'9007199254740993123");
    expect(revolutxSpotHistoryCsv(result)).toContain("'=HYPERLINK(1)");
  });
});
describe("Revolut X bounded read-only transport", () => {
  it("reserves budget before the network", async () => {
    const h = historyHarness();
    await expect(
      read(request(), {
        ...h.dependencies,
        requestBudget: async () => ({ ok: false, reset: NOW + 1000 }),
      }),
    ).rejects.toMatchObject({ code: "limit", retryAt: NOW + 1000 });
    expect(h.calls).toHaveLength(0);
  });
  it.each([
    [401, "credentials"],
    [403, "credentials"],
    [429, "limit"],
    [302, "transport"],
    [503, "unavailable"],
    [451, "unavailable"],
    [409, "clock"],
  ])("sanitizes HTTP %i and does not retry", async (status, code) => {
    const h = historyHarness(
      new Response("private provider payload", { status: status as number }),
    );
    await expect(read(request(), h.dependencies)).rejects.toMatchObject({
      code,
    });
    expect(h.calls).toHaveLength(1);
  });
  it.each(["redirected", "url"])(
    "rejects response %s outside the fixed transport",
    async (mode) => {
      const response = new Response("{}");
      Object.defineProperty(response, mode, {
        value: mode === "redirected" ? true : "https://example.org/history",
      });
      await expect(
        read(request(), historyHarness(response).dependencies),
      ).rejects.toMatchObject({ code: "transport" });
    },
  );
  it("bounds declared and streamed body size", async () => {
    for (const response of [
      new Response("{}", { headers: { "content-length": "2097153" } }),
      new Response("x".repeat(2097153)),
    ])
      await expect(
        read(request(), historyHarness(response).dependencies),
      ).rejects.toMatchObject({ code: "size" });
  });
  it("rejects overlong pages and discloses the full 100-row page", async () => {
    const rows = Array.from({ length: 101 }, (_, i) =>
      idReplace(ROW, String(i + 1)),
    );
    await expect(
      read(request(), historyHarness(envelope(rows)).dependencies),
    ).rejects.toMatchObject({ code: "size" });
    const result = await read(
      request(),
      historyHarness(envelope(rows.slice(0, 100))).dependencies,
    );
    expect(result.pageLimitReached).toBe(true);
    expect(result.records).toHaveLength(100);
  });
  it("rejects malformed JSON and UTF8 without leaking payload", async () => {
    for (const response of [
      new Response("private payload"),
      new Response(Uint8Array.of(0xc3, 0x28)),
    ]) {
      try {
        await read(request(), historyHarness(response).dependencies);
        expect.fail("Expected failure");
      } catch (error) {
        expect(error).toBeInstanceOf(RevolutxSpotHistoryReadError);
        expect(String(error)).not.toContain("private payload");
      }
    }
  });
  it("honors pre-abort before a budget or fetch", async () => {
    const cancellation = new AbortController();
    cancellation.abort();
    const h = historyHarness();
    await expect(
      read(request(), { ...h.dependencies, signal: cancellation.signal }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(h.calls).toHaveLength(0);
    expect(h.requestBudget).not.toHaveBeenCalled();
  });
  it("interrupts hanging body reads", async () => {
    const cancellation = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start() {
        setTimeout(() => cancellation.abort(), 10);
      },
    });
    await expect(
      read(request(), {
        ...historyHarness(new Response(body)).dependencies,
        signal: cancellation.signal,
      }),
    ).rejects.toMatchObject({ code: "timeout" });
  });
  it("enforces total clock deadline", async () => {
    const h = historyHarness();
    let clock = NOW;
    const fetch = vi.fn(
      async (...args: Parameters<typeof globalThis.fetch>) => {
        const response = await h.fetchMock(...args);
        clock = NOW + 30_001;
        return response;
      },
    );
    await expect(
      read(request(), { ...h.dependencies, fetch, now: () => clock }),
    ).rejects.toMatchObject({ code: "timeout" });
  });
  it("bounds KST date ranges and rejects invalid clocks", () => {
    const input = {
      ...request(),
      startDate: "2026-08-11",
      endDate: "2026-09-09",
    };
    expect(revolutxSpotHistoryTimeRange(input, NOW)).not.toBeNull();
    expect(
      revolutxSpotHistoryTimeRange({ ...input, startDate: "2026-08-10" }, NOW),
    ).toBeNull();
    for (const now of [NaN, Infinity, -1, 1.5])
      expect(revolutxSpotHistoryTimeRange(input, now)).toBeNull();
    expect(
      revolutxSpotHistoryRequestSchema.safeParse({
        ...request(),
        unknown: true,
      }).success,
    ).toBe(false);
  });
  it("enforces the exported size limit after lossless JSON expansion", async () => {
    const rows = Array.from({ length: 60 }, (_, i) =>
      idReplace(ROW, String(1000 + i)).replace(
        "{",
        '{"padding":' + JSON.stringify('"'.repeat(14000)) + ",",
      ),
    );
    await expect(
      read(request(), historyHarness(envelope(rows)).dependencies),
    ).rejects.toMatchObject({ code: "size" });
  });
});

describe("Revolut X official API signer", () => {
  it("signs exactly timestamp + GET + /api path + query without '?' and no body", async () => {
    const input = request(),
      h = historyHarness();
    await read(input, h.dependencies);
    const call = h.calls[0];
    expect(call.url.origin).toBe("https://revx.revolut.com");
    expect(call.url.pathname).toBe("/api/1.0/trades/private/BTC-USD");
    expect(call.url.searchParams.get("start_date")).toBe(
      String(Date.parse("2026-09-09T00:00:00+09:00")),
    );
    expect(call.url.searchParams.get("end_date")).toBe(
      String(Date.parse("2026-09-10T00:00:00+09:00") - 1),
    );
    expect(call.url.searchParams.get("limit")).toBe("100");
    expect(call.headers.get("X-Revx-API-Key")).toBe(input.credentials.apiKey);
    expect(call.headers.get("X-Revx-Timestamp")).toBe(String(NOW));
    const signature = Buffer.from(
      call.headers.get("X-Revx-Signature")!,
      "base64",
    );
    expect(
      verify(
        null,
        Buffer.from(
          String(NOW) + "GET" + call.url.pathname + call.url.search.slice(1),
        ),
        KEY_PAIR.publicKey,
        signature,
      ),
    ).toBe(true);
    expect(
      verify(
        null,
        Buffer.from(String(NOW) + "GET" + call.url.pathname + call.url.search),
        KEY_PAIR.publicKey,
        signature,
      ),
    ).toBe(false);
    expect(input.credentials.apiPrivateKeyPem).toBe(PEM);
  });
  it("requires API PKCS8 Ed25519, rejects other keys and wallet-shaped seeds before budget", async () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 })
      .privateKey.export({ format: "pem", type: "pkcs8" })
      .toString();
    for (const key of [
      rsa,
      "a".repeat(64),
      KEY_PAIR.publicKey.export({ format: "pem", type: "spki" }).toString(),
      // Invalid PKCS8 bytes, not a stored private key.
      [
        ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
        "AAAA",
        ["-----END", "PRIVATE KEY-----"].join(" "),
        "",
      ].join("\n"),
    ]) {
      const h = historyHarness();
      await expect(
        read(
          {
            ...request(),
            credentials: { apiKey: "A".repeat(64), apiPrivateKeyPem: key },
          },
          h.dependencies,
        ),
      ).rejects.toMatchObject({ code: "input" });
      expect(h.requestBudget).not.toHaveBeenCalled();
      expect(h.calls).toHaveLength(0);
    }
  });
  it("rejects wallet/secret extras and malformed API keys before network", async () => {
    for (const extra of [
      { walletPrivateKey: PEM },
      { secret: "unwanted" },
      { apiKey: "line\r\ninjection" },
    ]) {
      const input = request(),
        h = historyHarness();
      await expect(
        read(
          { ...input, credentials: { ...input.credentials, ...extra } },
          h.dependencies,
        ),
      ).rejects.toMatchObject({ code: "input" });
      expect(h.calls).toHaveLength(0);
    }
  });
  it("uses trade timestamp and rejects changed units or venue", async () => {
    for (const [from, to] of [
      ['"qc":"BTC"', '"qc":"ETH"'],
      ['"pc":"USD"', '"pc":"USDC"'],
      ['"ve":"REVX"', '"ve":"OTHER"'],
      ['"qn":"UNIT"', '"qn":"LOTS"'],
    ])
      await expect(
        read(
          request(),
          historyHarness(envelope([ROW.replace(from, to)])).dependencies,
        ),
      ).rejects.toMatchObject({ code: "invalid" });
  });
  it("reserves thirty rate units for a thirty-day query before its only network call", async () => {
    const h = historyHarness(),
      input = { ...request(), startDate: "2026-08-11" },
      result = await read(input, h.dependencies);
    expect(h.requestBudget).toHaveBeenCalledTimes(30);
    expect(h.calls).toHaveLength(1);
    expect(result.requestBudgetUnits).toBe(30);
  });
  it("does not send if any weighted reservation fails", async () => {
    const h = historyHarness();
    let n = 0;
    await expect(
      read(
        { ...request(), startDate: "2026-08-11" },
        { ...h.dependencies, requestBudget: async () => ({ ok: ++n < 5 }) },
      ),
    ).rejects.toMatchObject({ code: "limit" });
    expect(h.calls).toHaveLength(0);
    expect(n).toBe(5);
  });
  it("interprets provider Retry-After as documented milliseconds", async () => {
    await expect(
      read(
        request(),
        historyHarness(
          new Response("provider secret", {
            status: 429,
            headers: { "Retry-After": "500" },
          }),
        ).dependencies,
      ),
    ).rejects.toMatchObject({ code: "limit", retryAt: NOW + 500 });
  });
  it("rejects echoed private key material and signature values", async () => {
    const seed = KEY_PAIR.privateKey
      .export({ format: "der", type: "pkcs8" })
      .subarray(-32)
      .toString("hex");
    await expect(
      read(
        request(),
        historyHarness(envelope([ROW.replace("{", `{"echo":"${seed}",`)]))
          .dependencies,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
    const h = historyHarness();
    await expect(
      read(request(), {
        ...h.dependencies,
        fetch: async (_url, init) =>
          new Response(
            envelope([
              ROW.replace(
                "{",
                `{"echo":"${new Headers(init?.headers).get("X-Revx-Signature")}",`,
              ),
            ]),
          ),
      }),
    ).rejects.toMatchObject({ code: "invalid" });
  });
});
