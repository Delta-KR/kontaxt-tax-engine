import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  COINONE_SPOT_PROVIDERS,
  COINONE_SPOT_MAX_RESPONSE_BYTES,
  coinoneSpotHistoryRequestSchema,
  coinoneSpotHistoryResultSchema,
  coinoneSpotHistoryTimeRange,
  coinoneSpotHistoryJson,
  coinoneSpotHistoryCsv,
  type CoinoneSpotHistoryRequest,
} from "./coinone-spot-history";
import {
  readCoinoneSpotHistoryRaw as read,
  CoinoneSpotHistoryReadError,
} from "./coinone-spot-history.server";
const NOW = Date.parse("2026-09-10T09:00:00Z"),
  TIME = Date.parse("2026-09-09T03:12:34Z");
const SECRET = "fixture-secret-key",
  KEY = "fixture-access-token";
const NONCE = "022f53b2-8b2f-40c6-8e51-b594f562ee83";
function request(): CoinoneSpotHistoryRequest {
  return {
    ownerId: "11111111-1111-4111-8111-111111111111",
    exchangeSlug: "coinone",
    symbol: "BTC/KRW",
    startDate: "2026-09-09",
    endDate: "2026-09-09",
    readOnlyConfirmation: true,
    credentials: { apiKey: KEY, secret: SECRET },
  };
}
const ROW = `{"trade_id":"0e2bb80f-1e4d-11e9-9ec7-00e04c3600d1","order_id":"0e30219d-1e4d-11e9-9ec7-00e04c3600d7","quote_currency":"KRW","target_currency":"BTC","order_type":"LIMIT","is_ask":false,"is_maker":true,"price":5000.1234567890123456789,"qty":0.0000000000000000123,"timestamp":${TIME},"fee_rate":"0.001","fee":"0.2","fee_currency":"KRW","meta":{"a/b~c":1.2300e-19}}`;
const envelope = (rows = [ROW]) =>
  `{"result":"success","error_code":"0","completed_orders":[${rows.join(",")}]}`;
const withId = (row: string, id: number) =>
  row.replace('"0e2bb80f-1e4d-11e9-9ec7-00e04c3600d1"', `"trade-${id}"`);
const withTime = (row: string, time: number) =>
  row.replace(/"timestamp":\d+/, `"timestamp":${time}`);
function harness(body: string | Response = envelope()) {
  const calls: { url: string; init: RequestInit; headers: Headers }[] = [];
  const liveInits: RequestInit[] = [],
    liveHeaders: Record<string, string>[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    calls.push({
      url: String(url),
      init: { ...init },
      headers: new Headers(init?.headers),
    });
    liveInits.push(init!);
    liveHeaders.push(init!.headers as Record<string, string>);
    return typeof body === "string" ? new Response(body) : body;
  });
  const requestBudget = vi.fn(async () => ({ ok: true }));
  return {
    calls,
    liveInits,
    liveHeaders,
    fetch,
    requestBudget,
    deps: { fetch, requestBudget, now: () => NOW, uuid: () => NONCE },
  };
}
async function readBody(body: string | Response) {
  return read(request(), harness(body).deps);
}

describe("Coinone v2.1 source fidelity and scope", () => {
  it("retains native fill/order IDs, exact decimals and numeric pointers without inventing gross", async () => {
    const input = request(),
      h = harness(),
      result = await read(input, h.deps);
    expect(coinoneSpotHistoryResultSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({
      ownerId: input.ownerId,
      exchangeSlug: "coinone",
      adapterId: "native:coinone",
      adapterVersion: "2026-09-22.1",
      sourceUnit: "execution",
      timeBasis: "trade-executed",
      coverage: "unverified",
      taxImport: false,
      recordsReceived: 1,
      recordsOutsideRange: 0,
      status: "single-page",
      rangeStatus: "full-kst-days",
      providerTimeFilter: "from-to-requested-unverified",
      pageLimitReached: false,
      permissionVerification: "not-verified",
      connectorValidation: "synthetic-only",
      economicValidation: "unverified",
      requestsMade: 1,
      providerReceipt: {
        endpoint: "/v2.1/order/completed_orders",
        metadata: {
          result: "success",
          errorCode: "0",
          requestedSize: 100,
          cursor: "not-requested",
        },
      },
    });
    expect(result.providerBytes).toBe(Buffer.byteLength(envelope()));
    expect(result.credentialFingerprint).toBe(
      createHash("sha256")
        .update(
          JSON.stringify({
            owner: input.ownerId,
            exchange: "coinone",
            apiKey: KEY,
          }),
        )
        .digest("hex"),
    );
    const row = result.records[0];
    expect(row).toMatchObject({
      id: "0e2bb80f-1e4d-11e9-9ec7-00e04c3600d1",
      orderId: "0e30219d-1e4d-11e9-9ec7-00e04c3600d7",
      side: "buy",
      timestamp: TIME,
      price: "5000.1234567890123456789",
      amount: "0.0000000000000000123",
      cost: null,
      fees: [{ currency: "KRW", cost: "0.2" }],
    });
    expect(row.jsonNumberPaths).toEqual([
      "/price",
      "/qty",
      "/timestamp",
      "/meta/a~1b~0c",
    ]);
    expect(JSON.parse(row.rawJson).meta["a/b~c"]).toBe("1.2300e-19");
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(input.credentials).toEqual({ apiKey: KEY, secret: SECRET });
    expect(h.liveInits.every((init) => init.body === "")).toBe(true);
    expect(
      h.liveHeaders.every((headers) =>
        Object.values(headers).every((value) => value === ""),
      ),
    ).toBe(true);
    expect(h.requestBudget).toHaveBeenCalledExactlyOnceWith("native:coinone");
  });
  it("preserves long numeric IDs and all numeric lexemes in nested arrays", async () => {
    const raw = ROW.replace(
      '"0e2bb80f-1e4d-11e9-9ec7-00e04c3600d1"',
      "900719925474099312345",
    )
      .replace(
        '"0e30219d-1e4d-11e9-9ec7-00e04c3600d7"',
        "900719925474099312346",
      )
      .replace("1.2300e-19", "[1.2300e-19,-0,1e400]");
    const r = (await readBody(envelope([raw]))).records[0];
    expect(r.id).toBe("900719925474099312345");
    expect(r.orderId).toBe("900719925474099312346");
    expect(r.jsonNumberPaths).toContain("/meta/a~1b~0c/2");
    expect(JSON.parse(r.rawJson).meta["a/b~c"]).toEqual([
      "1.2300e-19",
      "-0",
      "1e400",
    ]);
  });
  it("uses is_ask explicitly and preserves negative rebates without absolute-value conversion", async () => {
    const r = (
      await readBody(
        envelope([
          ROW.replace('"is_ask":false', '"is_ask":true').replace(
            '"fee":"0.2"',
            '"fee":"-0.2"',
          ),
        ]),
      )
    ).records[0];
    expect(r.side).toBe("sell");
    expect(r.fees).toEqual([{ cost: "-0.2", currency: "KRW" }]);
    expect(r.cost).toBeNull();
  });
  it.each([
    { remove: ["fee", "fee_currency"], expected: [] },
    { remove: ["fee_currency"], expected: [{ cost: "0.2", currency: null }] },
    { remove: ["fee"], expected: [{ cost: null, currency: "KRW" }] },
  ])(
    "does not infer missing fee fields: $remove",
    async ({ remove, expected }) => {
      const raw = JSON.parse(ROW);
      for (const k of remove) delete raw[k];
      expect(
        (await readBody(envelope([JSON.stringify(raw)]))).records[0].fees,
      ).toEqual(expected);
    },
  );
  it("keeps missing projection fields null rather than synthesizing side, price, amount or order ID", async () => {
    const raw = JSON.parse(ROW);
    for (const k of ["order_id", "price", "qty", "is_ask"]) delete raw[k];
    const row = (await readBody(envelope([JSON.stringify(raw)]))).records[0];
    expect(row).toMatchObject({
      orderId: null,
      price: null,
      amount: null,
      side: null,
      cost: null,
    });
  });
  it("keeps two fills of one order and identical economic fills as distinct source rows", async () => {
    const r = await readBody(envelope([withId(ROW, 1), withId(ROW, 2)]));
    expect(r.records.map((x) => x.id)).toEqual(["trade-1", "trade-2"]);
    expect(r.records[0].orderId).toBe(r.records[1].orderId);
  });
  it("filters received rows at exact inclusive millisecond KST boundaries and preserves native row positions", async () => {
    const start = Date.parse("2026-09-09T00:00:00+09:00"),
      end = start + 86_400_000 - 1;
    const r = await readBody(
      envelope(
        [start - 1, start, end, end + 1].map((time, i) =>
          withId(withTime(ROW, time), i),
        ),
      ),
    );
    expect(r.recordsReceived).toBe(4);
    expect(r.recordsOutsideRange).toBe(2);
    expect(r.records.map((x) => [x.row, x.timestamp])).toEqual([
      [1, start],
      [2, end],
    ]);
  });
  it("allows historic 90-day intervals without pretending the limit is retention", () => {
    const scope = {
      ...request(),
      startDate: "2020-01-01",
      endDate: "2020-03-30",
    };
    expect(coinoneSpotHistoryTimeRange(scope, NOW)).not.toBeNull();
    expect(
      coinoneSpotHistoryTimeRange({ ...scope, endDate: "2020-03-31" }, NOW),
    ).toBeNull();
  });
  it.each([NaN, Infinity, -1, 1.5, 8_640_000_000_000_000])(
    "rejects invalid clock %s before network",
    async (now) => {
      const h = harness();
      await expect(
        read(request(), { ...h.deps, now: () => now }),
      ).rejects.toMatchObject({ code: "input" });
      expect(h.fetch).not.toHaveBeenCalled();
      expect(h.requestBudget).not.toHaveBeenCalled();
    },
  );
  it.each([
    { ownerId: "bad" },
    { exchangeSlug: "other" },
    { symbol: "BTC/BTC" },
    { symbol: "btc/KRW" },
    { symbol: "BTC/KRW?url=evil" },
    { readOnlyConfirmation: false },
    { apiUrl: "https://example.org" },
    { to_trade_id: "cursor" },
    { startDate: "2026-02-30" },
    { startDate: "2026-09-10", endDate: "2026-09-10" },
    { startDate: "2026-09-10", endDate: "2026-09-09" },
    { startDate: "2026-01-01", endDate: "2026-09-09" },
    { credentials: { apiKey: "short", secret: SECRET } },
    { credentials: { apiKey: KEY, secret: "bad\r\nheader" } },
    { credentials: { apiKey: KEY, secret: SECRET, password: "extra" } },
  ])("rejects invalid scope before network %j", async (patch) => {
    const h = harness();
    await expect(
      read({ ...request(), ...patch }, h.deps),
    ).rejects.toMatchObject({ code: "input" });
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.requestBudget).not.toHaveBeenCalled();
  });
  it("checks authenticated owner before budget and binds key+owner fingerprint", async () => {
    const h = harness();
    await expect(
      read(request(), {
        ...h.deps,
        authenticatedOwnerId: "22222222-2222-4222-8222-222222222222",
      }),
    ).rejects.toMatchObject({ code: "input" });
    expect(h.requestBudget).not.toHaveBeenCalled();
    const a = await read(request(), harness().deps),
      b = await read(
        { ...request(), ownerId: "22222222-2222-4222-8222-222222222222" },
        harness().deps,
      ),
      c = await read(
        { ...request(), credentials: { apiKey: KEY + "2", secret: SECRET } },
        harness().deps,
      );
    expect(
      new Set([
        a.credentialFingerprint,
        b.credentialFingerprint,
        c.credentialFingerprint,
      ]).size,
    ).toBe(3);
  });
  it.each([
    ['"target_currency":"BTC"', '"target_currency":"ETH"'],
    ['"quote_currency":"KRW"', '"quote_currency":"USD"'],
    ['"timestamp":' + TIME, '"timestamp":9007199254740993123'],
    ['"timestamp":' + TIME, '"timestamp":' + (NOW + 1)],
    ['"is_ask":false', '"is_ask":"false"'],
    ['"is_ask":false', '"is_ask":0'],
    ['"price":5000.1234567890123456789', '"price":{}'],
    ['"fee":"0.2"', '"fee":true'],
  ])(
    "rejects malformed or foreign native rows atomically (%s)",
    async (before, after) => {
      await expect(
        readBody(
          envelope([withId(ROW, 1), withId(ROW, 2).replace(before, after)]),
        ),
      ).rejects.toMatchObject({ code: "invalid" });
    },
  );
  it("rejects duplicates and foreign scope even outside the selected period", async () => {
    await expect(readBody(envelope([ROW, ROW]))).rejects.toMatchObject({
      code: "invalid",
    });
    const outside = withTime(ROW, Date.parse("2026-01-01T00:00:00Z"));
    await expect(readBody(envelope([ROW, outside]))).rejects.toMatchObject({
      code: "invalid",
    });
    await expect(
      readBody(envelope([withId(outside, 2).replace('"BTC"', '"ETH"')])),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it.each([
    { price: "bad" },
    { qty: "" },
    { fee: "bad" },
    { fee_currency: "" },
    { trade_id: "" },
    { order_id: "" },
  ])(
    "validates malformed outside-range rows before local filtering: %j",
    async (patch) => {
      const outside = {
        ...JSON.parse(withId(ROW, 2)),
        ...patch,
        timestamp: Date.parse("2026-01-01T00:00:00Z"),
      };
      await expect(
        readBody(envelope([withId(ROW, 1), JSON.stringify(outside)])),
      ).rejects.toMatchObject({ code: "invalid" });
    },
  );
  it("keeps genuine empty and full first pages explicitly incomplete", async () => {
    const empty = await readBody(envelope([]));
    expect(empty.records).toEqual([]);
    expect(empty.coverage).toBe("unverified");
    expect(empty.pageLimitReached).toBe(false);
    const full = await readBody(
      envelope(Array.from({ length: 100 }, (_, i) => withId(ROW, i))),
    );
    expect(full.records).toHaveLength(100);
    expect(full.pageLimitReached).toBe(true);
    expect(full.requestsMade).toBe(1);
    await expect(
      readBody(envelope(Array.from({ length: 101 }, (_, i) => withId(ROW, i)))),
    ).rejects.toMatchObject({ code: "size" });
  });
});

describe("Coinone official signing and bounded read transport", () => {
  it("signs the exact base64 header and sends the same JSON only to completed_orders", async () => {
    const h = harness();
    await read(request(), h.deps);
    expect(h.calls).toHaveLength(1);
    const call = h.calls[0],
      body = String(call.init.body),
      encoded = Buffer.from(body).toString("base64");
    expect(call).toMatchObject({
      url: "https://api.coinone.co.kr/v2.1/order/completed_orders",
      init: { method: "POST", redirect: "error", cache: "no-store" },
    });
    expect(JSON.parse(body)).toEqual({
      access_token: KEY,
      nonce: NONCE,
      quote_currency: "KRW",
      target_currency: "BTC",
      size: 100,
      from_ts: Date.parse("2026-09-09T00:00:00+09:00"),
      to_ts: Date.parse("2026-09-09T23:59:59.999+09:00"),
    });
    expect(call.headers.get("Content-Type")).toBe("application/json");
    expect(call.headers.get("X-COINONE-PAYLOAD")).toBe(encoded);
    expect(call.headers.get("X-COINONE-SIGNATURE")).toBe(
      createHmac("sha512", SECRET).update(encoded).digest("hex"),
    );
    // Independent Python stdlib literal vector for the fixed JSON below.
    expect(call.headers.get("X-COINONE-SIGNATURE")).toBe(
      "261cc8dd2c627bd93921305c38688b253db915fb9ea8287982b4e340a175d1fc5cf5b840a3368e4074e85cbf9fc5e6e8547b57291d8b4b288708ded882c4dbd9",
    );
  });
  it("uses distinct random UUID v4 values when callers do not inject a test clock/nonce", async () => {
    const a = harness(),
      b = harness();
    await read(request(), { ...a.deps, uuid: undefined });
    await read(request(), { ...b.deps, uuid: undefined });
    const n = (h: ReturnType<typeof harness>) =>
      JSON.parse(String(h.calls[0].init.body)).nonce;
    expect(n(a)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(n(a)).not.toBe(n(b));
  });
  it.each(["", "123", "0e2bb80f-1e4d-11e9-9ec7-00e04c3600d1"])(
    "refuses invalid injected UUID %s",
    async (uuid) => {
      const h = harness();
      await expect(
        read(request(), { ...h.deps, uuid: () => uuid }),
      ).rejects.toMatchObject({ code: "invalid" });
      expect(h.fetch).not.toHaveBeenCalled();
    },
  );
  it("does not request permission escalation or retry alternate body formats after provider error", async () => {
    const h = harness(
      '{"result":"error","error_code":"4","message":"' + SECRET + '"}',
    );
    await expect(read(request(), h.deps)).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(h.calls).toHaveLength(1);
    expect(
      h.liveHeaders.every((headers) =>
        Object.values(headers).every((value) => value === ""),
      ),
    ).toBe(true);
  });
  it("consults application budget before signing or requesting", async () => {
    const h = harness(),
      uuid = vi.fn(() => NONCE);
    await expect(
      read(request(), {
        ...h.deps,
        uuid,
        requestBudget: async () => ({ ok: false, reset: NOW + 1000 }),
      }),
    ).rejects.toMatchObject({ code: "limit", retryAt: NOW + 1000 });
    expect(uuid).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it.each([
    [401, "credentials"],
    [403, "credentials"],
    [418, "limit"],
    [429, "limit"],
    [302, "transport"],
    [503, "unavailable"],
  ])("returns safe HTTP %s failure", async (status, code) => {
    const h = harness(new Response(SECRET, { status: Number(status) }));
    await expect(read(request(), h.deps)).rejects.toMatchObject({ code });
    expect(h.calls).toHaveLength(1);
  });
  it.each(["redirected", "wrong-url"])(
    "refuses %s even when injected fetch follows it",
    async (mode) => {
      const r = new Response(envelope());
      Object.defineProperty(r, mode === "redirected" ? "redirected" : "url", {
        value: mode === "redirected" ? true : "https://evil.test/",
      });
      await expect(readBody(r)).rejects.toMatchObject({ code: "transport" });
    },
  );
  it.each(["content-length", "stream"])(
    "caps provider bytes (%s)",
    async (mode) => {
      const r =
        mode === "content-length"
          ? new Response("{}", {
              headers: {
                "content-length": String(COINONE_SPOT_MAX_RESPONSE_BYTES + 1),
              },
            })
          : new Response("x".repeat(COINONE_SPOT_MAX_RESPONSE_BYTES + 1));
      await expect(readBody(r)).rejects.toMatchObject({ code: "size" });
    },
  );
  it("rejects invalid JSON and UTF8 without exposing provider body in the error", async () => {
    for (const response of [
      new Response(SECRET),
      new Response(Uint8Array.of(0xc3, 0x28)),
    ]) {
      try {
        await readBody(response);
        expect.fail();
      } catch (error) {
        expect(error).toBeInstanceOf(CoinoneSpotHistoryReadError);
        expect(String(error)).not.toContain(SECRET);
      }
    }
  });
  it("cancels before any budget call and while a budget is waiting", async () => {
    const c = new AbortController();
    c.abort();
    const h = harness();
    await expect(
      read(request(), { ...h.deps, signal: c.signal }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(h.requestBudget).not.toHaveBeenCalled();
    const pending = new AbortController();
    const result = read(request(), {
      ...h.deps,
      signal: pending.signal,
      requestBudget: async () => {
        queueMicrotask(() => pending.abort());
        return new Promise(() => {});
      },
    });
    await expect(result).rejects.toMatchObject({ code: "timeout" });
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it("cancels a stalled response body and clears captured auth buffers", async () => {
    const c = new AbortController(),
      cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start() {
        setTimeout(() => c.abort(), 10);
      },
      cancel,
    });
    const h = harness(new Response(body));
    await expect(
      read(request(), { ...h.deps, signal: c.signal }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(cancel).toHaveBeenCalled();
    expect(h.liveInits[0].body).toBe("");
    expect(Object.values(h.liveHeaders[0]).every((v) => v === "")).toBe(true);
  });
  it.each([NOW - 1, NOW + 30001])(
    "rejects clock drift after rate budget before network: %s",
    async (after) => {
      const h = harness();
      let n = NOW;
      await expect(
        read(request(), {
          ...h.deps,
          now: () => n,
          requestBudget: async () => {
            n = after;
            return { ok: true };
          },
        }),
      ).rejects.toMatchObject({ code: "timeout" });
      expect(h.fetch).not.toHaveBeenCalled();
    },
  );
  it("rejects elapsed time after a completed response", async () => {
    const h = harness();
    let n = NOW;
    await expect(
      read(request(), {
        ...h.deps,
        now: () => n,
        fetch: async (...args) => {
          const response = await h.fetch(...args);
          n = NOW + 30001;
          return response;
        },
      }),
    ).rejects.toMatchObject({ code: "timeout" });
  });
});

describe("Coinone raw-source security and exports", () => {
  it.each([
    '"__proto__":{},',
    '"constructor":{},',
    '"prototype":{},',
    '"api_key":"x",',
    '"access_token":"x",',
    '"nested":{"secret":"x"},',
    '"echo":"' + SECRET + '",',
    '"' + KEY + '":"x",',
    '"trade_id":"conflicting-id",',
    '"trade_\\u0069d":"escaped-duplicate",',
    '"deep":' + "[".repeat(40) + "0" + "]".repeat(40) + ",",
  ])(
    "refuses secret, reserved, deep or duplicate source keys",
    async (extra) => {
      await expect(
        readBody(envelope([ROW.replace("{", "{" + extra)])),
      ).rejects.toMatchObject({ code: "invalid" });
    },
  );
  it.each(["payload", "signature"])(
    "rejects signed %s echoes even when base64 does not contain raw credentials",
    async (kind) => {
      const h = harness();
      const deps = {
        ...h.deps,
        fetch: vi.fn<typeof globalThis.fetch>(async (_url, init) => {
          const headers = new Headers(init?.headers),
            echo = headers.get(
              kind === "payload" ? "X-COINONE-PAYLOAD" : "X-COINONE-SIGNATURE",
            );
          return new Response(
            envelope([
              ROW.replace("{", '{"echo":' + JSON.stringify(echo) + ","),
            ]),
          );
        }),
      };
      await expect(read(request(), deps)).rejects.toMatchObject({
        code: "invalid",
      });
    },
  );
  it.each([
    "{}",
    '{"result":"success","error_code":"1","completed_orders":[]}',
    '{"result":"success","error_code":"0","completed_orders":null}',
    envelope().replace(
      '"result":"success"',
      '"result":"error","result":"success"',
    ),
    envelope().replace('"error_code":"0"', '"error_code":"0","token":"x"'),
  ])("refuses invalid/misleading envelopes", async (body) => {
    await expect(readBody(body)).rejects.toMatchObject({ code: "invalid" });
  });
  it("validates exported schema scope, count, receipt and no-ledger guarantees", async () => {
    const r = await readBody(envelope());
    for (const patch of [
      { scope: { ...r.scope, symbol: "ETH/KRW" } },
      { recordsReceived: 0 },
      { taxImport: true },
      {
        providerReceipt: {
          ...r.providerReceipt,
          metadata: { ...r.providerReceipt.metadata, cursor: "next" },
        },
      },
      { constraints: [] },
      { pageLimitReached: true },
      { records: [{ ...r.records[0], cost: "1" }] },
    ]) {
      const tampered = { ...r, ...patch };
      expect(coinoneSpotHistoryResultSchema.safeParse(tampered).success).toBe(
        false,
      );
      expect(() => coinoneSpotHistoryJson(tampered as typeof r)).toThrow();
      expect(() => coinoneSpotHistoryCsv(tampered as typeof r)).toThrow();
    }
    expect(r.constraints).toEqual(COINONE_SPOT_PROVIDERS.coinone.constraints);
    expect(
      coinoneSpotHistoryRequestSchema.safeParse({ ...request(), unknown: true })
        .success,
    ).toBe(false);
  });
  it("exports IDs as text and spreadsheet formulas safely while JSON preserves source", async () => {
    const r = await readBody(
      envelope([
        ROW.replace(
          '"0e2bb80f-1e4d-11e9-9ec7-00e04c3600d1"',
          "900719925474099312345",
        ).replace('"0e30219d-1e4d-11e9-9ec7-00e04c3600d7"', '"=HYPERLINK(1)"'),
      ]),
    );
    expect(coinoneSpotHistoryJson(r)).toContain("900719925474099312345");
    const csv = coinoneSpotHistoryCsv(r);
    expect(csv).toContain("'900719925474099312345");
    expect(csv).toContain("'=HYPERLINK(1)");
    expect(csv).toContain("provider_receipt");
  });
  it("caps the expanded result independently of the smaller provider response", async () => {
    // Each backslash byte expands twice in rawJson nested inside the final JSON.
    const rows = Array.from({ length: 100 }, (_, i) =>
      withId(ROW, i).replace(
        "{",
        '{"padding":' + JSON.stringify('"'.repeat(5060)) + ",",
      ),
    );
    const body = envelope(rows);
    expect(Buffer.byteLength(body)).toBeLessThan(
      COINONE_SPOT_MAX_RESPONSE_BYTES,
    );
    const outcome = await readBody(body).then(
      (result) => ({ bytes: JSON.stringify(result).length }),
      (error) => ({ code: error.code }),
    );
    expect(outcome).toEqual({ code: "size" });
  });
});
