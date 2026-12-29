import { createHmac } from "node:crypto";
import Papa from "papaparse";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: vi.fn(),
  getExchangeRequestRateLimit: () => ({}),
  getExchangeImportRateLimit: () => ({}),
}));
vi.mock("./kucoin-rate-limit.server", () => ({
  getKucoinOperationRateLimit: () => ({}),
}));
import { checkRateLimit } from "@/lib/rate-limit";
import {
  KUCOIN_HISTORY_MAX_RESULT_BYTES,
  kucoinHistoryCsv,
  kucoinHistoryJson,
  kucoinHistoryResultSchema,
} from "./kucoin-history";
import {
  parseKucoinLosslessJson,
  parseKucoinRawPage,
  readKucoinHistoryRaw,
} from "./kucoin-history.server";
import { syntheticKucoinHistory } from "@/lib/testing/kucoin-history-fixtures";

const input = {
  ownerId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  apiKey: "kucoinSyntheticKey123",
  apiSecret: "kucoinSyntheticSecret123",
  passphrase: "syntheticPass123",
  apiVersion: "3" as const,
  symbol: "BTC-USDT",
  startDate: "2026-09-08",
  endDate: "2026-09-08",
};
const scope = {
  symbol: input.symbol,
  startDate: input.startDate,
  endDate: input.endDate,
};
const info = {
  uid: "11029373945659392",
  apiVersion: "3",
  permission: "General",
  isMaster: true,
  siteType: "global",
};
const market = {
  symbol: "BTC-USDT",
  name: "RENAMED-USDT",
  baseCurrency: "BTC",
  quoteCurrency: "USDT",
  enableTrading: false,
  isMarginEnabled: true,
  feeCategory: 1,
  extra: { quoteLimit: null, fees: ["-0.001", ""], enabled: false },
};
function fill(i = 0) {
  const raw = syntheticKucoinHistory(input.ownerId, scope).records[0].raw;
  return {
    ...raw,
    id: String(19814995255305n + BigInt(i)),
    tradeId: String(11029373945659392n + BigInt(i)),
  };
}
function body(data: unknown) {
  return JSON.stringify({ code: "200000", data }).replace(
    /"(id|tradeId|lastId|createdAt|uid|apiVersion)":"(\d+)"/g,
    '"$1":$2',
  );
}
function response(data: unknown, init?: ResponseInit) {
  return new Response(body(data), init);
}
let calls: { url: URL; init: RequestInit }[];
let respond: (url: URL) => Response | Promise<Response>;
function normal(url: URL) {
  if (url.pathname.endsWith("/api-key")) return response(info);
  if (url.pathname.endsWith("/mode"))
    return response({ selfAccountMode: "CLASSIC" });
  if (url.pathname.startsWith("/api/v2/symbols/")) return response(market);
  return response({
    items: url.searchParams.has("lastId") ? [] : [fill()],
    lastId: "19814995255305",
  });
}
function parsedRow(native: string) {
  return parseKucoinRawPage(
    parseKucoinLosslessJson(`{"items":[${native}],"lastId":1}`),
    "a".repeat(64),
  ).records[0];
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-09T00:00:00Z"));
  calls = [];
  respond = normal;
  vi.mocked(checkRateLimit).mockResolvedValue({
    ok: true,
    limit: 100,
    remaining: 99,
    reset: 0,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const parsed = new URL(url);
      calls.push({ url: parsed, init });
      return respond(parsed);
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("KuCoin bounded native source v2", () => {
  it("keeps every unknown field, signed fee/tax and lossless numeric pointer through JSON and CSV", async () => {
    const native = {
      ...fill(),
      adjustment: {
        "a/b~c": ["0", null, "", false, { amount: "__EXACT__" }],
        feeCurrency: "KCS",
        amount: "-0.2",
      },
    };
    respond = (url) =>
      url.pathname.endsWith("/fills") && !url.searchParams.has("lastId")
        ? new Response(
            body({ items: [native], lastId: "19814995255305" }).replace(
              '"__EXACT__"',
              "9007199254740993123456789.00001",
            ),
          )
        : normal(url);
    const result = await readKucoinHistoryRaw(input),
      row = result.records[0];
    expect(result).toMatchObject({
      schemaVersion: 2,
      sourceVersion: "kucoin-classic-native-v1",
      numberEncoding: "exact-text-with-json-number-fields",
      marketEvidenceStatus: "available",
    });
    expect(JSON.parse(row.rawJson)).toMatchObject({
      fee: "-0.000000000000000001",
      adjustment: {
        "a/b~c": [
          "0",
          null,
          "",
          false,
          { amount: "9007199254740993123456789.00001" },
        ],
        amount: "-0.2",
      },
    });
    expect(row.jsonNumberPaths).toEqual([
      "/id",
      "/tradeId",
      "/createdAt",
      "/adjustment/a~1b~0c/4/amount",
    ]);
    expect(row.jsonNumberFields).toEqual(["id", "tradeId", "createdAt"]);
    expect(JSON.parse(kucoinHistoryJson(result))).toEqual(result);
    const csv = Papa.parse<string[]>(kucoinHistoryCsv(result), {
      skipEmptyLines: true,
    }).data;
    const index = csv.findIndex((row) => row[0] === "sourceId");
    const exported = Object.fromEntries(
      csv[index].map((key, i) => [key, csv[index + 1][i]]),
    );
    expect(exported.rawJson).toBe(row.rawJson);
    expect(JSON.parse(exported.jsonNumberPaths)).toEqual(row.jsonNumberPaths);
    expect(
      JSON.parse(csv.find((row) => row[0] === "market_evidence")![1]),
    ).toEqual(result.marketEvidence);
    expect(input.apiKey).toBe("kucoinSyntheticKey123");
  });
  it("joins immutable symbol rather than display name and sends one public read without auth", async () => {
    const result = await readKucoinHistoryRaw(input);
    expect(result.marketEvidence).toMatchObject({
      symbol: input.symbol,
      baseCurrency: "BTC",
      quoteCurrency: "USDT",
      jsonNumberPaths: ["/feeCategory"],
    });
    expect(JSON.parse(result.marketEvidence!.rawJson)).toEqual({
      ...market,
      feeCategory: "1",
    });
    const publicCalls = calls.filter((call) =>
      call.url.pathname.startsWith("/api/v2/symbols/"),
    );
    expect(publicCalls).toHaveLength(1);
    expect(publicCalls[0].url.href).toBe(
      "https://api.kucoin.com/api/v2/symbols/BTC-USDT",
    );
    expect(publicCalls[0].init).toMatchObject({
      headers: {},
      method: "GET",
      cache: "no-store",
      redirect: "error",
    });
    for (const { url, init } of calls.filter(
      (call) => !call.url.pathname.startsWith("/api/v2/symbols/"),
    )) {
      const headers = init.headers as Record<string, string>;
      expect(headers["KC-API-SIGN"]).toBe(
        createHmac("sha256", input.apiSecret)
          .update(
            headers["KC-API-TIMESTAMP"] + "GET" + url.pathname + url.search,
          )
          .digest("base64"),
      );
    }
  });
  it("accepts 64-digit numeric IDs without rounding and preserves unknown numeric exponent text", () => {
    const id = "9".repeat(64);
    const native = JSON.stringify({
      ...fill(),
      id,
      tradeId: id,
      nested: { amount: "__TOKEN__" },
    })
      .replaceAll(`"${id}"`, id)
      .replace('"__TOKEN__"', "-1.2500e-7");
    const row = parsedRow(native);
    expect(row.raw.id).toBe(id);
    expect(row.raw.tradeId).toBe(id);
    expect(JSON.parse(row.rawJson).nested.amount).toBe("-1.2500e-7");
    expect(row.jsonNumberPaths).toContain("/nested/amount");
  });
  it.each(["id", "tradeId", "createdAt"])(
    "distinguishes numeric from string %s provenance",
    (key) => {
      const row = parsedRow(JSON.stringify(fill()));
      expect(row.jsonNumberPaths).not.toContain("/" + key);
      expect(row.jsonNumberFields).not.toContain(key);
    },
  );
  it.each([
    "fee",
    "feeRate",
    "tax",
    "taxRate",
    "price",
    "funds",
    "size",
    "feeCurrency",
    "counterOrderId",
  ])("still rejects missing/null selected field %s", (key) => {
    for (const absent of [true, false]) {
      const raw: Record<string, unknown> = fill();
      if (absent) delete raw[key];
      else raw[key] = null;
      expect(() => parsedRow(JSON.stringify(raw))).toThrow();
    }
  });
  it.each([
    '{"a":1,"a":2}',
    '{"a":1,"\\u0061":2}',
    '{"nested":{"x":1,"x":2}}',
    '{"__proto__":{}}',
    '{"nested":[{"constructor":"value"}]}',
    '{"prototype":null}',
  ])(
    "rejects duplicate/prototype key source %s before projection",
    (source) => {
      expect(() => parseKucoinLosslessJson(source)).toThrow();
    },
  );
  it("permits repeated names in independent objects and braces in strings", () => {
    const row = parsedRow(
      JSON.stringify({
        ...fill(),
        extra: [{ x: '{"key":"value"}' }, { x: "}" }],
      }),
    );
    expect(JSON.parse(row.rawJson).extra).toEqual([
      { x: '{"key":"value"}' },
      { x: "}" },
    ]);
  });
  it.each([
    "apiKey",
    "secret",
    "password",
    "access_token",
    "nested_signature",
    "privateKey",
  ])("rejects credential field %s in unknown preserved rows", (key) => {
    expect(() =>
      parsedRow(
        JSON.stringify({ ...fill(), native: { [key]: "provider-content" } }),
      ),
    ).toThrow();
  });
  it.each(["value", "key", "number"])(
    "rejects recursive credential echoes in source %s",
    async (mode) => {
      const secret = mode === "number" ? "123456789123456789" : input.apiSecret;
      const native = {
        ...fill(),
        extra:
          mode === "key"
            ? { [secret]: "data" }
            : {
                content:
                  mode === "number" ? "__TOKEN__" : `prefix:${secret}:suffix`,
              },
      };
      respond = (url) =>
        url.pathname.endsWith("/fills")
          ? new Response(
              body({ items: [native], lastId: "1" }).replace(
                '"__TOKEN__"',
                secret,
              ),
            )
          : normal(url);
      await expect(
        readKucoinHistoryRaw({ ...input, apiSecret: secret }),
      ).rejects.toMatchObject({ code: "invalid" });
    },
  );
  it.each(["bytes", "nodes", "depth", "number-paths", "token-length"])(
    "rejects bounded source overflow %s",
    (mode) => {
      let extra: unknown = "x";
      if (mode === "bytes") extra = "한".repeat(22_000);
      if (mode === "nodes") extra = Array.from({ length: 4100 }, () => null);
      if (mode === "depth")
        for (let i = 0; i < 13; i++) extra = { nested: extra };
      if (mode === "number-paths")
        extra = Array.from({ length: 2049 }, () => 1);
      let native = JSON.stringify({ ...fill(), extra });
      if (mode === "token-length")
        native = native.replace('"extra":"x"', '"extra":' + "1".repeat(257));
      expect(() => parsedRow(native)).toThrow();
    },
  );
  it("rejects a body deeper than the parser bound before the reviver recurses", () => {
    expect(() =>
      parseKucoinLosslessJson("[".repeat(34) + "0" + "]".repeat(34)),
    ).toThrow();
  });
  it.each([401, 403, 404, 429, 500])(
    "keeps raw fills when public metadata returns HTTP %s and still checks final identity",
    async (status) => {
      respond = (url) =>
        url.pathname.startsWith("/api/v2/symbols/")
          ? response({}, { status })
          : normal(url);
      const result = await readKucoinHistoryRaw(input);
      expect(result.records).toHaveLength(1);
      expect(result).toMatchObject({
        marketEvidenceStatus: "unavailable",
        marketEvidence: null,
      });
      expect(calls.slice(-2).map((call) => call.url.pathname)).toEqual([
        "/api/v1/user/api-key",
        "/api/ua/v2/account/mode",
      ]);
    },
  );
  it.each([
    "wrong-symbol",
    "array",
    "missing-base",
    "null-quote",
    "credential",
    "duplicate",
    "malformed",
    "oversized",
  ])("keeps raw-only evidence for invalid public %s", async (mode) => {
    respond = (url) => {
      if (!url.pathname.startsWith("/api/v2/symbols/")) return normal(url);
      if (mode === "duplicate")
        return new Response(
          '{"code":"200000","data":{"symbol":"BTC-USDT","symbol":"ETH-USDT"}}',
        );
      if (mode === "malformed") return new Response("not-json");
      if (mode === "oversized") return new Response(" ".repeat(512 * 1024 + 1));
      const raw: Record<string, unknown> = { ...market };
      if (mode === "wrong-symbol") raw.symbol = "ETH-USDT";
      if (mode === "missing-base") delete raw.baseCurrency;
      if (mode === "null-quote") raw.quoteCurrency = null;
      if (mode === "credential") raw.extra = { content: input.passphrase };
      return response(mode === "array" ? [raw] : raw);
    };
    expect(await readKucoinHistoryRaw(input)).toMatchObject({
      marketEvidenceStatus: "unavailable",
      marketEvidence: null,
      records: [expect.anything()],
    });
  });
  it("does not bypass final account mismatch after a public failure", async () => {
    respond = (url) =>
      url.pathname.startsWith("/api/v2/symbols/")
        ? response({}, { status: 500 })
        : url.pathname.endsWith("/api-key") && calls.length > 4
          ? response({ ...info, uid: "123" })
          : normal(url);
    await expect(readKucoinHistoryRaw(input)).rejects.toMatchObject({
      code: "account",
    });
  });
  it("cannot continue final HTTP after the overall deadline expires in public metadata", async () => {
    const controller = new AbortController(),
      timeout = AbortSignal.timeout;
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 30_000 ? controller.signal : timeout(ms),
    );
    respond = (url) => {
      if (!url.pathname.startsWith("/api/v2/symbols/")) return normal(url);
      controller.abort();
      return new Promise<Response>(() => undefined);
    };
    await expect(readKucoinHistoryRaw(input)).rejects.toMatchObject({
      code: "timeout",
    });
    expect(calls).toHaveLength(5);
  });
  it("can finish account rechecks after an isolated 8-second public timeout", async () => {
    const publicTimeout = new AbortController(),
      timeout = AbortSignal.timeout;
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 8000 && calls.length === 4 ? publicTimeout.signal : timeout(ms),
    );
    respond = (url) => {
      if (!url.pathname.startsWith("/api/v2/symbols/")) return normal(url);
      publicTimeout.abort();
      return new Promise<Response>(() => undefined);
    };
    const result = await readKucoinHistoryRaw(input);
    expect(result.marketEvidenceStatus).toBe("unavailable");
    expect(calls).toHaveLength(7);
  });
  it.each(["0", "", "+0.000001", "-0.000001"])(
    "preserves reported fee and tax text %s without reinterpretation",
    async (fee) => {
      respond = (url) =>
        url.pathname.endsWith("/fills") && !url.searchParams.has("lastId")
          ? response({
              items: [{ ...fill(), fee, tax: fee, feeRate: fee, taxRate: fee }],
              lastId: "1",
            })
          : normal(url);
      const result = await readKucoinHistoryRaw(input);
      expect(result.records[0].raw.fee).toBe(fee);
      expect(JSON.parse(result.records[0].rawJson).tax).toBe(fee);
    },
  );
  it.each(["1e20", "1.0", "-1", "0", "9".repeat(65)])(
    "rejects undocumented numeric ID token %s",
    (token) => {
      expect(() =>
        parsedRow(
          JSON.stringify(fill()).replace(
            /"tradeId":"\d+"/,
            '"tradeId":' + token,
          ),
        ),
      ).toThrow();
    },
  );
  it("completes exactly 21 requests with sixteen pages, public evidence and final checks", async () => {
    let page = 0;
    respond = (url) =>
      url.pathname.endsWith("/fills")
        ? response({
            items: page === 15 ? [] : [fill(page)],
            lastId: String(++page),
          })
        : normal(url);
    const result = await readKucoinHistoryRaw(input);
    expect(result.pagesRead).toBe(16);
    expect(calls).toHaveLength(21);
    expect(result.marketEvidenceStatus).toBe("available");
  });
  it("rejects aggregate preserved source output beyond 3.8 MiB", async () => {
    let page = 0;
    // Escaped source strings expand again when rawJson is put in the result.
    respond = (url) =>
      url.pathname.endsWith("/fills")
        ? response({
            items:
              page < 10
                ? Array.from({ length: 50 }, (_, i) => ({
                    ...fill(page * 50 + i),
                    extra: '"'.repeat(4000),
                  }))
                : [],
            lastId: String(++page),
          })
        : normal(url);
    await expect(readKucoinHistoryRaw(input)).rejects.toMatchObject({
      code: "size",
    });
    expect(
      calls.filter((call) => call.url.pathname.endsWith("/fills")),
    ).toHaveLength(5);
    expect(KUCOIN_HISTORY_MAX_RESULT_BYTES).toBe(Math.floor(3.8 * 1024 * 1024));
  });
  it("rejects malformed escaped pointers within their length bound", () => {
    const result = syntheticKucoinHistory(input.ownerId, scope);
    result.records[0].jsonNumberPaths = ["/".repeat(2000) + "~"];
    expect(kucoinHistoryResultSchema.safeParse(result).success).toBe(false);
  });
  it.each([
    "v1",
    "missing-source",
    "missing-raw",
    "missing-paths",
    "wrong-market",
    "status-null",
    "future-window",
    "aged-window",
    "fetched-before",
    "fetched-too-late",
  ])("rejects invalid versioned result %s", (mode) => {
    const result = structuredClone(
      syntheticKucoinHistory(input.ownerId, scope),
    ) as any;
    if (mode === "v1") result.schemaVersion = 1;
    if (mode === "missing-source") delete result.sourceVersion;
    if (mode === "missing-raw") delete result.records[0].rawJson;
    if (mode === "missing-paths") delete result.records[0].jsonNumberPaths;
    if (mode === "wrong-market") result.marketEvidence.symbol = "ETH-USDT";
    if (mode === "status-null") result.marketEvidence = null;
    if (mode === "future-window") result.requestedAt = "2026-09-08T10:00:00Z";
    if (mode === "aged-window")
      result.requestedAt = result.fetchedAt = "2026-09-15T00:00:00Z";
    if (mode === "fetched-before")
      result.fetchedAt = new Date(
        Date.parse(result.requestedAt) - 1,
      ).toISOString();
    if (mode === "fetched-too-late")
      result.fetchedAt = new Date(
        Date.parse(result.requestedAt) + 30_001,
      ).toISOString();
    expect(kucoinHistoryResultSchema.safeParse(result).success).toBe(false);
  });
});
