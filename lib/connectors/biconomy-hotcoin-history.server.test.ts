import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  BICONOMY_HOTCOIN_PROVIDERS,
  biconomyHotcoinHistoryRequestSchema,
  biconomyHotcoinHistoryResultSchema,
  biconomyHotcoinHistoryTimeRange,
  biconomyHotcoinHistoryEarliestStartDate,
  biconomyHotcoinHistoryJson,
  biconomyHotcoinHistoryCsv,
  type BiconomyHotcoinExchangeId,
  type BiconomyHotcoinHistoryRequest,
} from "./biconomy-hotcoin-history";
import {
  readBiconomyHotcoinHistoryRaw,
  BiconomyHotcoinHistoryReadError,
} from "./biconomy-hotcoin-history.server";

const NOW = Date.parse("2026-09-09T09:00:00Z");
const TIME = Date.parse("2026-09-08T03:12:34Z");
const KEY = "fixture-api-key";
const SECRET = "fixture-secret-key";
const hmac = (source: string, encoding: "hex" | "base64" = "hex") =>
  createHmac("sha256", SECRET).update(source).digest(encoding);
const sha = (source: string) =>
  createHash("sha256").update(source).digest("hex");
function request(
  exchangeSlug: BiconomyHotcoinExchangeId = "biconomy",
): BiconomyHotcoinHistoryRequest {
  return {
    ownerId: "11111111-1111-4111-8111-111111111111",
    exchangeSlug,
    credentials: { apiKey: KEY, secret: SECRET },
    symbol: "BTC/USDT",
    startDate: "2026-09-08",
    endDate: "2026-09-08",
    readOnlyConfirmation: true,
  };
}
// Raw literals preserve the source's int64 IDs and all decimal token characters.
const biconomyRow = `{"id":9007199254740993123,"orderId":9007199254740993124,"symbol":"BTC_USDT","type":"MARKET","side":"BUY","role":"TAKER","price":60000.1234567890123456789,"amount":0.0000000000000000123,"total":"0.000000000000738","fee":null,"time":${TIME},"metadata":{"a/b~c":1.2300e-19}}`;
const hotcoinRow = `{"createdAt":${TIME},"filledAmount":"1.20","filledFees":"2.2300","id":9007199254740993123,"matchId":9007199254740993124,"orderId":9007199254740993125,"type":"1","price":"0.5400000000","role":"taker"}`;
const responseFor = (slug: BiconomyHotcoinExchangeId, rows: string[]) =>
  slug === "biconomy"
    ? `{"code":0,"message":"Success","data":[${rows.join(",")}]}`
    : `{"code":200,"data":{"entrustdetail":[${rows.join(",")}]},"msg":"success","time":${NOW}}`;
function harness(body: string | Response) {
  const calls: { url: URL; init: RequestInit; headers: Headers }[] = [];
  const liveHeaders: Record<string, string>[] = [];
  const fetchMock = vi.fn(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: new URL(String(url)),
        init: { ...init },
        headers: new Headers(init?.headers),
      });
      liveHeaders.push(init!.headers as Record<string, string>);
      return typeof body === "string" ? new Response(body) : body;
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

describe("official private spot history contracts", () => {
  it.each(["biconomy", "hotcoin-global"] as const)(
    "%s returns one bounded evidence page with owner-scoped provenance",
    async (slug) => {
      const input = request(slug);
      const h = harness(
        responseFor(slug, [slug === "biconomy" ? biconomyRow : hotcoinRow]),
      );
      const result = await readBiconomyHotcoinHistoryRaw(input, h.dependencies);
      expect(result).toMatchObject({
        adapterId: `native:${slug}`,
        adapterVersion: "2026-09-09.1",
        ownerId: input.ownerId,
        status: "single-page",
        coverage: "unverified",
        taxImport: false,
        connectorValidation: "synthetic-only",
        economicValidation: "unverified",
        permissionVerification: "not-verified",
        requestsMade: 1,
        recordsReceived: 1,
        recordsOutsideRange: 0,
      });
      expect(result.credentialFingerprint).toBe(
        sha(
          JSON.stringify({ owner: input.ownerId, exchange: slug, apiKey: KEY }),
        ),
      );
      expect(h.calls).toHaveLength(1);
      expect(h.calls[0].init).toMatchObject({
        method: "GET",
        redirect: "error",
        cache: "no-store",
      });
      expect(h.calls[0].init.body).toBeUndefined();
      expect(h.requestBudget).toHaveBeenCalledWith(`native:${slug}`);
      expect(result.records[0]).toMatchObject({
        timestamp: TIME,
        symbol: "BTC/USDT",
        id: "9007199254740993123",
        normalization: "source-fields-unverified",
      });
      expect(
        h.liveHeaders.every((headers) =>
          Object.values(headers).every((value) => value === ""),
        ),
      ).toBe(true);
      expect(input.credentials).toEqual({ apiKey: KEY, secret: SECRET });
      expect(JSON.stringify(result)).not.toContain(KEY);
      expect(JSON.stringify(result)).not.toContain(SECRET);
    },
  );

  it("Biconomy uses the current V3 HMAC header contract and preserves source quote total", async () => {
    const h = harness(responseFor("biconomy", [biconomyRow]));
    const result = await readBiconomyHotcoinHistoryRaw(
      request(),
      h.dependencies,
    );
    const call = h.calls[0];
    expect(call.url.origin + call.url.pathname).toBe(
      "https://api.biconomy.com/api/v3/trade/myTrades",
    );
    expect(call.url.search).toBe(
      "?endTime=1788879599999&page=1&pageSize=100&startTime=1788793200000&symbol=BTC_USDT",
    );
    expect(call.headers.get("X-API-SIGN")).toBe(
      hmac(
        `endTime=1788879599999&page=1&pageSize=100&startTime=1788793200000&symbol=BTC_USDT&timestamp=${NOW}`,
      ),
    );
    expect(call.headers.get("X-API-KEY")).toBe(KEY);
    expect(call.headers.get("X-API-TIMESTAMP")).toBe(String(NOW));
    expect(call.headers.get("X-API-RECV-WINDOW")).toBe("5000");
    expect(call.url.searchParams.has("timestamp")).toBe(false);
    expect(call.url.toString()).not.toContain(KEY);
    expect(result.records[0]).toMatchObject({
      id: "9007199254740993123",
      orderId: "9007199254740993124",
      side: "buy",
      price: "60000.1234567890123456789",
      amount: "0.0000000000000000123",
      cost: "0.000000000000738",
      fees: [{ cost: null, currency: null }],
    });
    expect(JSON.parse(result.records[0].rawJson).metadata["a/b~c"]).toBe(
      "1.2300e-19",
    );
    expect(result.records[0].jsonNumberPaths).toEqual([
      "/id",
      "/orderId",
      "/price",
      "/amount",
      "/time",
      "/metadata/a~1b~0c",
    ]);
  });

  it("Hotcoin signs the URI-encoded sorted query with method, lower-case host and exact path", async () => {
    const h = harness(responseFor("hotcoin-global", [hotcoinRow]));
    const result = await readBiconomyHotcoinHistoryRaw(
      request("hotcoin-global"),
      h.dependencies,
    );
    const call = h.calls[0];
    expect(call.url.origin + call.url.pathname).toBe(
      "https://api.hotcoinfin.com/v1/order/matchresults",
    );
    const query = `AccessKeyId=${KEY}&SignatureMethod=HmacSHA256&SignatureVersion=2&Timestamp=2026-09-09T09%3A00%3A00.000Z&direct=next&endTimestamp=1788879599999&size=100&startTimestamp=1788793200000&symbol=btc_usdt`;
    const signature = hmac(
      `GET\napi.hotcoinfin.com\n/v1/order/matchresults\n${query}`,
      "base64",
    );
    expect(call.url.search).toBe(
      `?${query}&Signature=${encodeURIComponent(signature)}`,
    );
    expect(call.url.searchParams.get("Signature")).toBe(signature);
    expect(call.url.searchParams.has("from")).toBe(false);
    expect(call.headers.get("Authorization")).toBeNull();
    expect(result.records[0]).toMatchObject({
      id: "9007199254740993123",
      orderId: "9007199254740993125",
      side: "sell",
      cost: null,
      fees: [{ cost: "2.2300", currency: null }],
    });
    expect(JSON.parse(result.records[0].rawJson).matchId).toBe(
      "9007199254740993124",
    );
    expect(result.records[0].jsonNumberPaths).toEqual([
      "/createdAt",
      "/id",
      "/matchId",
      "/orderId",
    ]);
    expect(result.constraints.join(" ")).toContain(
      "Response rows omit symbol and fee currency",
    );
  });

  it("Hotcoin uses uppercase URI escapes and percent-20, never form-urlencoded spaces", async () => {
    const input = request("hotcoin-global");
    input.credentials.apiKey = "fixture + !'()* key";
    const h = harness(responseFor("hotcoin-global", [hotcoinRow]));
    await readBiconomyHotcoinHistoryRaw(input, h.dependencies);
    expect(h.calls[0].url.search).toContain(
      "AccessKeyId=fixture%20%2B%20%21%27%28%29%2A%20key",
    );
    expect(h.calls[0].url.searchParams.get("AccessKeyId")).toBe(
      input.credentials.apiKey,
    );
    const beforeSignature = h.calls[0].url.search
      .slice(1)
      .split("&Signature=")[0];
    expect(h.calls[0].url.searchParams.get("Signature")).toBe(
      hmac(
        `GET\napi.hotcoinfin.com\n/v1/order/matchresults\n${beforeSignature}`,
        "base64",
      ),
    );
  });

  it.each(["biconomy", "hotcoin-global"] as const)(
    "%s never invents missing fees or cost",
    async (slug) => {
      const row =
        slug === "biconomy"
          ? biconomyRow.replace(',"total":"0.000000000000738","fee":null', "")
          : hotcoinRow.replace(',"filledFees":"2.2300"', "");
      const result = await readBiconomyHotcoinHistoryRaw(
        request(slug),
        harness(responseFor(slug, [row])).dependencies,
      );
      expect(result.records[0]).toMatchObject({ cost: null, fees: [] });
    },
  );

  it("preserves actual zero fee distinctly from missing and unknown currency", async () => {
    const row = biconomyRow.replace('"fee":null', '"fee":0');
    const result = await readBiconomyHotcoinHistoryRaw(
      request(),
      harness(responseFor("biconomy", [row])).dependencies,
    );
    expect(result.records[0].fees).toEqual([{ cost: "0", currency: null }]);
  });
});

describe("date, retention and scope limits", () => {
  it("exposes provider-specific client limits and an earliest complete KST day", () => {
    expect(BICONOMY_HOTCOIN_PROVIDERS.biconomy.maxDays).toBe(31);
    expect(BICONOMY_HOTCOIN_PROVIDERS["hotcoin-global"]).toMatchObject({
      maxDays: 2,
      retentionDays: 61,
    });
    expect(biconomyHotcoinHistoryEarliestStartDate("biconomy", NOW)).toBeNull();
    expect(biconomyHotcoinHistoryEarliestStartDate("hotcoin-global", NOW)).toBe(
      "2026-07-11",
    );
    const earliest = {
      ...request("hotcoin-global"),
      startDate: "2026-07-11",
      endDate: "2026-07-11",
    };
    expect(biconomyHotcoinHistoryTimeRange(earliest, NOW)).not.toBeNull();
    expect(
      biconomyHotcoinHistoryTimeRange(
        { ...earliest, startDate: "2026-07-10", endDate: "2026-07-10" },
        NOW,
      ),
    ).toBeNull();
  });

  it("allows exactly two KST days for Hotcoin and rejects three days before HTTP", async () => {
    const input = { ...request("hotcoin-global"), startDate: "2026-09-07" };
    expect(biconomyHotcoinHistoryTimeRange(input, NOW)).toEqual({
      startTime: Date.parse("2026-09-06T15:00:00Z"),
      endTime: Date.parse("2026-09-08T14:59:59.999Z"),
    });
    const h = harness(responseFor("hotcoin-global", []));
    await expect(
      readBiconomyHotcoinHistoryRaw(
        { ...input, startDate: "2026-09-06" },
        h.dependencies,
      ),
    ).rejects.toMatchObject({ code: "input" });
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  it("does not apply Hotcoin's retention to Biconomy and bounds full days at 31", () => {
    const input = request();
    expect(
      biconomyHotcoinHistoryTimeRange(
        { ...input, startDate: "2020-01-01", endDate: "2020-01-31" },
        NOW,
      ),
    ).not.toBeNull();
    expect(
      biconomyHotcoinHistoryTimeRange(
        { ...input, startDate: "2026-08-09" },
        NOW,
      ),
    ).not.toBeNull();
    expect(
      biconomyHotcoinHistoryTimeRange(
        { ...input, startDate: "2026-08-08" },
        NOW,
      ),
    ).toBeNull();
    expect(
      biconomyHotcoinHistoryTimeRange({ ...input, endDate: "2026-09-09" }, NOW),
    ).toBeNull();
    expect(
      biconomyHotcoinHistoryTimeRange(
        { ...input, startDate: "2026-02-30" },
        NOW,
      ),
    ).toBeNull();
    expect(
      biconomyHotcoinHistoryTimeRange({ ...input, endDate: "2026-09-07" }, NOW),
    ).toBeNull();
  });

  it("rejects old Hotcoin ranges even if each is only one day", async () => {
    const h = harness(responseFor("hotcoin-global", []));
    await expect(
      readBiconomyHotcoinHistoryRaw(
        {
          ...request("hotcoin-global"),
          startDate: "2025-01-01",
          endDate: "2025-01-01",
        },
        h.dependencies,
      ),
    ).rejects.toMatchObject({ code: "input" });
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  it("counts but excludes rows outside the exact KST interval", async () => {
    const h = harness(
      responseFor("biconomy", [
        biconomyRow,
        biconomyRow.replace(
          String(TIME),
          String(Date.parse("2026-09-07T14:59:59Z")),
        ),
      ]),
    );
    const result = await readBiconomyHotcoinHistoryRaw(
      request(),
      h.dependencies,
    );
    expect(result).toMatchObject({
      recordsReceived: 2,
      recordsOutsideRange: 1,
      coverage: "unverified",
    });
    expect(result.records).toHaveLength(1);
  });

  it("rejects a wrong market in either provider response", async () => {
    const biconomy = harness(
      responseFor("biconomy", [biconomyRow.replace("BTC_USDT", "ETH_USDT")]),
    );
    await expect(
      readBiconomyHotcoinHistoryRaw(request(), biconomy.dependencies),
    ).rejects.toMatchObject({ code: "invalid" });
    const hotcoin = harness(
      responseFor("hotcoin-global", [
        hotcoinRow.replace('"role":', '"symbol":"eth_usdt","role":'),
      ]),
    );
    await expect(
      readBiconomyHotcoinHistoryRaw(
        request("hotcoin-global"),
        hotcoin.dependencies,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
});

describe("transport and secret safeguards", () => {
  it("rejects unknown inputs, unsafe symbols and credential fields before requests", async () => {
    const input = request();
    const invalidInputs = [
      { ...input, url: "https://untrusted.invalid" },
      { ...input, ownerId: "anonymous" },
      { ...input, symbol: "BTC/USDT:USDT" },
      { ...input, symbol: "BTC/USDT?token=abc" },
      { ...input, symbol: "BTC/BTC" },
      {
        ...input,
        credentials: { ...input.credentials, password: "extra-password" },
      },
      { ...input, readOnlyConfirmation: false },
      {
        ...input,
        credentials: { ...input.credentials, apiKey: " padded-key " },
      },
      {
        ...input,
        credentials: { ...input.credentials, secret: "invalid\nsecret" },
      },
    ];
    for (const invalid of invalidInputs)
      expect(
        biconomyHotcoinHistoryRequestSchema.safeParse(invalid).success,
      ).toBe(false);
    const h = harness(responseFor("biconomy", []));
    await expect(
      readBiconomyHotcoinHistoryRaw(invalidInputs[0], h.dependencies),
    ).rejects.toMatchObject({ code: "input" });
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    "secret",
    "apiKey",
    "accessToken",
    "refresh_token",
    "nested_privateKey",
  ])("rejects source credential field %s", async (key) => {
    const row = biconomyRow.replace(
      '"metadata":',
      `"${key}":"sensitive field rejected","metadata":`,
    );
    await expect(
      readBiconomyHotcoinHistoryRaw(
        request(),
        harness(responseFor("biconomy", [row])).dependencies,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("rejects nested credential echo and prototype-shaped source data", async () => {
    const echoed = biconomyRow.replace(
      '"metadata":',
      `"memo":"${KEY}","metadata":`,
    );
    await expect(
      readBiconomyHotcoinHistoryRaw(
        request(),
        harness(responseFor("biconomy", [echoed])).dependencies,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
    const prototype = biconomyRow.replace(
      '"metadata":',
      '"__proto__":{},"metadata":',
    );
    await expect(
      readBiconomyHotcoinHistoryRaw(
        request(),
        harness(responseFor("biconomy", [prototype])).dependencies,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("sanitizes thrown URL/key details and releases owned headers", async () => {
    const h = harness("");
    let heldHeaders: Record<string, string> = {};
    h.dependencies.fetch = vi.fn(async (url, init) => {
      heldHeaders = init!.headers as Record<string, string>;
      throw new Error(`${url} ${SECRET}`);
    }) as typeof fetch;
    const error = await readBiconomyHotcoinHistoryRaw(
      request("hotcoin-global"),
      h.dependencies,
    ).catch((e) => e);
    expect(error).toBeInstanceOf(BiconomyHotcoinHistoryReadError);
    expect(error.message).not.toContain(KEY);
    expect(error.message).not.toContain(SECRET);
    expect(error.message).not.toContain("https:");
    expect(Object.values(heldHeaders).every((value) => value === "")).toBe(
      true,
    );
  });
  it.each([
    [302, "transport"],
    [401, "credentials"],
    [403, "credentials"],
    [429, "limit"],
    [500, "unavailable"],
  ] as const)(
    "sanitizes HTTP %s without following redirects or retrying",
    async (status, code) => {
      const h = harness(
        new Response(SECRET, {
          status,
          headers: { location: "https://untrusted.invalid" },
        }),
      );
      await expect(
        readBiconomyHotcoinHistoryRaw(request(), h.dependencies),
      ).rejects.toMatchObject({ code });
      expect(h.calls).toHaveLength(1);
    },
  );
  it("checks business-level error codes and never turns missing arrays into empty success", async () => {
    for (const [body, code] of [
      ['{"code":403004,"data":[]}', "credentials"],
      ['{"code":429,"data":[]}', "limit"],
      ['{"code":500,"data":[]}', "unavailable"],
      ['{"code":0,"data":{}}', "invalid"],
    ]) {
      await expect(
        readBiconomyHotcoinHistoryRaw(request(), harness(body).dependencies),
      ).rejects.toMatchObject({ code });
    }
    await expect(
      readBiconomyHotcoinHistoryRaw(
        request("hotcoin-global"),
        harness('{"code":200,"data":{}}').dependencies,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("enforces the shared provider request budget", async () => {
    const h = harness(responseFor("biconomy", []));
    await expect(
      readBiconomyHotcoinHistoryRaw(request(), {
        ...h.dependencies,
        requestBudget: async () => ({ ok: false, reset: NOW + 1000 }),
      }),
    ).rejects.toMatchObject({ code: "limit", retryAt: NOW + 1000 });
    expect(h.fetchMock).not.toHaveBeenCalled();
  });
  it("aborts an unresponsive request without accepting partial output", async () => {
    const controller = new AbortController();
    const h = harness("");
    h.dependencies.fetch = vi.fn(async () => {
      queueMicrotask(() => controller.abort());
      return await new Promise<Response>(() => {});
    }) as typeof fetch;
    await expect(
      readBiconomyHotcoinHistoryRaw(request(), {
        ...h.dependencies,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "timeout" });
  });
  it("limits announced and streamed response bytes", async () => {
    for (const response of [
      new Response("[]", {
        headers: { "content-length": String(2 * 1024 * 1024 + 1) },
      }),
      new Response(" ".repeat(2 * 1024 * 1024 + 1)),
    ]) {
      await expect(
        readBiconomyHotcoinHistoryRaw(
          request(),
          harness(response).dependencies,
        ),
      ).rejects.toMatchObject({ code: "size" });
    }
  });
  it("rejects over 100 records without silently truncating a page", async () => {
    const h = harness(responseFor("biconomy", Array(101).fill(biconomyRow)));
    await expect(
      readBiconomyHotcoinHistoryRaw(request(), h.dependencies),
    ).rejects.toMatchObject({ code: "size" });
  });
  it("enforces the serialized 2 MiB output cap independently of input size", async () => {
    const memo = JSON.stringify('"'.repeat(12_000));
    const row = biconomyRow.replace(
      '"metadata":',
      `"memo":${memo},"metadata":`,
    );
    const body = responseFor("biconomy", Array(80).fill(row));
    expect(Buffer.byteLength(body)).toBeLessThan(2 * 1024 * 1024);
    await expect(
      readBiconomyHotcoinHistoryRaw(request(), harness(body).dependencies),
    ).rejects.toMatchObject({ code: "size" });
  });
});

describe("client evidence exports", () => {
  it("binds result scope, record accounting and adapter version without accepting tax-ready flags", async () => {
    const a = await readBiconomyHotcoinHistoryRaw(
      request(),
      harness(responseFor("biconomy", [biconomyRow])).dependencies,
    );
    const b = await readBiconomyHotcoinHistoryRaw(
      { ...request(), ownerId: "22222222-2222-4222-8222-222222222222" },
      harness(responseFor("biconomy", [biconomyRow])).dependencies,
    );
    expect(a.credentialFingerprint).not.toBe(b.credentialFingerprint);
    for (const invalid of [
      { ...a, scope: { ...a.scope, exchangeSlug: "hotcoin-global" } },
      { ...a, adapterId: "native:other" },
      { ...a, recordsReceived: 99 },
      { ...a, constraints: [] },
      { ...a, taxImport: true },
      { ...a, status: "complete" },
      { ...a, requestsMade: 2 },
    ]) {
      expect(
        biconomyHotcoinHistoryResultSchema.safeParse(invalid).success,
      ).toBe(false);
    }
  });
  it("exports lossless JSON and spreadsheet-safe CSV with explicit incomplete evidence metadata", async () => {
    const row = biconomyRow.replace(
      '"orderId":9007199254740993124',
      '"orderId":"=HYPERLINK(1)"',
    );
    const result = await readBiconomyHotcoinHistoryRaw(
      request(),
      harness(responseFor("biconomy", [row])).dependencies,
    );
    const json = biconomyHotcoinHistoryJson(result);
    expect(JSON.parse(json).records[0].id).toBe("9007199254740993123");
    const csv = biconomyHotcoinHistoryCsv(result);
    expect(csv).toContain('"\'9007199254740993123"');
    expect(csv).toContain('"\'=HYPERLINK(1)"');
    expect(csv).toContain('"coverage","unverified"');
    expect(csv).toContain('"tax_import","false"');
    expect(csv).not.toContain(KEY);
    expect(csv).not.toContain(SECRET);
  });
});
