import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: vi.fn(),
  getExchangeRequestRateLimit: vi.fn(() => ({ name: "request" })),
  getExchangeImportRateLimit: vi.fn(() => ({ name: "uid" })),
}));
vi.mock("./kucoin-rate-limit.server", () => ({
  getKucoinOperationRateLimit: vi.fn(() => ({ name: "operation" })),
}));
import { checkRateLimit } from "@/lib/rate-limit";
import {
  readKucoinHistoryRaw,
  parseKucoinLosslessJson,
  parseKucoinRawPage,
} from "./kucoin-history.server";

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
const info = {
  uid: "11029373945659392",
  apiVersion: "3",
  permission: "General",
  isMaster: true,
  siteType: "global",
  apiKey: "masked****",
  remark: "private account label",
};
const mode = {
  selfAccountMode: "CLASSIC",
  classicSubAccount: ["123"],
  unifiedSubAccount: [],
};
const fill = (index = 0) => ({
  id: String(19814995255305n + BigInt(index)),
  tradeId: String(11029373945659392n + BigInt(index)),
  orderId: "6717422bd51c29000775ea03",
  counterOrderId: "67174228135f9e000709da8c",
  symbol: "BTC-USDT",
  side: "buy",
  liquidity: "taker",
  type: "limit",
  forceTaker: false,
  price: "9007199254740993.123456789012345678",
  size: "0.000000000000000001",
  funds: "0.000123456789012345678",
  fee: "-0.000000000000000001",
  feeRate: "0.001",
  feeCurrency: "KCS",
  stop: "",
  tradeType: "TRADE",
  tax: "-0.000000000000000002",
  taxRate: "0",
  createdAt: "1788793200000",
});
function response(data: unknown, init?: ResponseInit) {
  // Official numeric JSON tokens are emitted without passing through Number.
  const body = JSON.stringify({ code: "200000", data }).replace(
    /"(id|tradeId|lastId|createdAt|uid|apiVersion)":"(\d+)"/g,
    '"$1":$2',
  );
  return new Response(body, init);
}
let calls: { url: URL; init: RequestInit }[];
let respond: (url: URL) => Response | Promise<Response>;
function normal(url: URL) {
  if (url.pathname.endsWith("/api-key")) return response(info);
  if (url.pathname.endsWith("/mode")) return response(mode);
  if (url.pathname.startsWith("/api/v2/symbols/"))
    return response({
      symbol: "BTC-USDT",
      name: "BTC-USDT",
      baseCurrency: "BTC",
      quoteCurrency: "USDT",
      feeCategory: 1,
      enableTrading: false,
      isMarginEnabled: true,
    });
  return response({
    items: url.searchParams.has("lastId") ? [] : [fill()],
    lastId: "19814995255305",
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-09T00:00:00Z"));
  calls = [];
  respond = normal;
  vi.mocked(checkRateLimit).mockResolvedValue({
    ok: true,
    limit: 10,
    remaining: 9,
    reset: 0,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (raw: string, init: RequestInit) => {
      const url = new URL(raw);
      calls.push({ url, init });
      return respond(url);
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("KuCoin Classic raw connector: mocked official responses only", () => {
  it("signs fixed-host GETs, hashes the passphrase, uses exact query and checks key+mode before and after", async () => {
    const result = await readKucoinHistoryRaw(input);
    expect(calls.map(({ url }) => url.pathname)).toEqual([
      "/api/v1/user/api-key",
      "/api/ua/v2/account/mode",
      "/api/v1/hf/fills",
      "/api/v1/hf/fills",
      "/api/v2/symbols/BTC-USDT",
      "/api/v1/user/api-key",
      "/api/ua/v2/account/mode",
    ]);
    for (const { url, init } of calls) {
      const headers = init.headers as Record<string, string>;
      expect(url.origin).toBe("https://api.kucoin.com");
      expect(init).toMatchObject({
        method: "GET",
        cache: "no-store",
        redirect: "error",
      });
      expect(init.body).toBeUndefined();
      if (url.pathname.startsWith("/api/v2/symbols/")) {
        expect(headers).toEqual({});
        expect(url.search).toBe("");
        continue;
      }
      expect(headers["KC-API-SIGN"]).toBe(
        createHmac("sha256", input.apiSecret)
          .update(
            headers["KC-API-TIMESTAMP"] + "GET" + url.pathname + url.search,
          )
          .digest("base64"),
      );
      expect(headers["KC-API-PASSPHRASE"]).toBe(
        createHmac("sha256", input.apiSecret)
          .update(input.passphrase)
          .digest("base64"),
      );
      expect(headers["KC-API-KEY-VERSION"]).toBe("3");
      expect(url.toString()).not.toMatch(/secret|passphrase|synthetic|orderId/);
    }
    expect(Object.fromEntries(calls[2].url.searchParams)).toEqual({
      endAt: "1788879599999",
      limit: "100",
      startAt: "1788793200000",
      symbol: "BTC-USDT",
    });
    expect(result).toMatchObject({
      pagesRead: 2,
      coverageBasis: "unverified",
      status: "empty-page-observed",
      connectorValidation: "synthetic-only",
    });
    expect(result.records[0].raw).toMatchObject({
      tradeId: "11029373945659392",
      feeCurrency: "KCS",
      fee: "-0.000000000000000001",
      tax: "-0.000000000000000002",
    });
    expect(result.records[0].jsonNumberFields).toEqual([
      "id",
      "tradeId",
      "createdAt",
    ]);
    expect(JSON.stringify(result)).not.toMatch(
      /masked|private account|"uid"|kucoinSynthetic|syntheticPass/,
    );
  });
  it.each([
    { permission: "General,Spot" },
    { permission: "General,Withdrawal" },
    { permission: "General,Unified" },
    { permission: "General,General" },
    { permission: "" },
    { permission: ["General"] },
    { isMaster: false },
    { uid: "123***" },
    { uid: "" },
    { apiVersion: "2" },
    { apiVersion: "4" },
  ])("rejects unsafe current key %j before fills", async (patch) => {
    respond = () => response({ ...info, ...patch });
    await expect(readKucoinHistoryRaw(input)).rejects.toMatchObject({
      code: "permission",
    });
    expect(calls).toHaveLength(1);
  });
  it.each(["UNIFIED", "SWITCHING", "classic", ""])(
    "rejects non-Classic mode %s before fills",
    async (selfAccountMode) => {
      respond = (url) =>
        url.pathname.endsWith("/mode")
          ? response({ selfAccountMode })
          : normal(url);
      await expect(readKucoinHistoryRaw(input)).rejects.toMatchObject({
        code: "mode",
      });
      expect(calls).toHaveLength(2);
    },
  );
  it.each(["eu", "au", undefined])(
    "rejects unsupported or unverified site type %s",
    async (siteType) => {
      respond = () => response({ ...info, siteType });
      await expect(readKucoinHistoryRaw(input)).rejects.toMatchObject({
        code: "mode",
      });
      expect(calls).toHaveLength(1);
    },
  );
  it.each(["uid", "version", "permission", "master", "mode"])(
    "discards all received pages when final %s changes",
    async (change) => {
      respond = (url) => {
        if (calls.length >= 5 && url.pathname.endsWith("/api-key"))
          return response({
            ...info,
            ...(change === "uid"
              ? { uid: "11029373945659393" }
              : change === "version"
                ? { apiVersion: "2" }
                : change === "permission"
                  ? { permission: "General,Spot" }
                  : change === "master"
                    ? { isMaster: false }
                    : {}),
          });
        if (calls.length >= 7 && change === "mode")
          return response({ selfAccountMode: "UNIFIED" });
        return normal(url);
      };
      await expect(readKucoinHistoryRaw(input)).rejects.toBeInstanceOf(Error);
    },
  );
  it("preserves adjacent unsafe integer identities across 100 + 100 + empty pages without assuming descending IDs", async () => {
    let page = 0;
    respond = (url) =>
      url.pathname.endsWith("/fills")
        ? response({
            items:
              page < 2
                ? Array.from({ length: 100 }, (_, i) => fill(page * 100 + i))
                : [],
            lastId: String(90071992547409930n + BigInt(page++)),
          })
        : normal(url);
    const result = await readKucoinHistoryRaw(input);
    expect(result.records).toHaveLength(200);
    expect(result.pagesRead).toBe(3);
    expect(result.records[1].raw.tradeId).toBe("11029373945659393");
    expect(
      calls
        .filter(({ url }) => url.pathname.endsWith("/fills"))
        .map(({ url }) => url.searchParams.get("lastId")),
    ).toEqual([null, "90071992547409930", "90071992547409931"]);
  });
  it.each([
    undefined,
    null,
    "",
    "0",
    "-1",
    "https://example.com",
    "90071992547409930.0",
  ])("never forwards invalid cursor %s", async (lastId) => {
    respond = (url) =>
      url.pathname.endsWith("/fills")
        ? response({ items: [fill()], lastId })
        : normal(url);
    await expect(readKucoinHistoryRaw(input)).rejects.toBeInstanceOf(Error);
    expect(calls).toHaveLength(3);
  });
  it("rejects repeated cursors even when each page contains new records", async () => {
    let i = 0;
    respond = (url) =>
      url.pathname.endsWith("/fills")
        ? response({ items: [fill(i++)], lastId: "123" })
        : normal(url);
    await expect(readKucoinHistoryRaw(input)).rejects.toMatchObject({
      code: "cursor",
    });
    expect(calls).toHaveLength(4);
  });
  it.each(["identical", "changed", "same-trade", "same-row"])(
    "rejects overlapping identity %s without a partial result",
    async (kind) => {
      let page = 0;
      respond = (url) =>
        url.pathname.endsWith("/fills")
          ? response({
              items: [
                page++ === 0
                  ? fill()
                  : {
                      ...fill(
                        kind === "same-trade" || kind === "same-row" ? 1 : 0,
                      ),
                      ...(kind === "changed"
                        ? { fee: "7" }
                        : kind === "same-trade"
                          ? { tradeId: fill().tradeId }
                          : kind === "same-row"
                            ? { id: fill().id }
                            : {}),
                    },
              ],
              lastId: String(page),
            })
          : normal(url);
      await expect(readKucoinHistoryRaw(input)).rejects.toMatchObject({
        code: "conflict",
      });
    },
  );
  it.each([
    { symbol: "ETH-USDT" },
    { createdAt: "1788793199999" },
    { createdAt: "1788879600000" },
  ])("rejects out-of-scope returned rows %j", async (patch) => {
    respond = (url) =>
      url.pathname.endsWith("/fills")
        ? response({ items: [{ ...fill(), ...patch }], lastId: "1" })
        : normal(url);
    await expect(readKucoinHistoryRaw(input)).rejects.toMatchObject({
      code: "range",
    });
  });
  it("requires an empty page even at exactly 500 and discards 501", async () => {
    for (const extra of [false, true]) {
      let page = 0;
      respond = (url) =>
        url.pathname.endsWith("/fills")
          ? response({
              items:
                page < 5
                  ? Array.from({ length: 100 }, (_, i) => fill(page * 100 + i))
                  : extra
                    ? [fill(500)]
                    : [],
              lastId: String(++page),
            })
          : normal(url);
      if (extra)
        await expect(readKucoinHistoryRaw(input)).rejects.toMatchObject({
          code: "size",
        });
      else
        expect((await readKucoinHistoryRaw(input)).records).toHaveLength(500);
    }
  });
  it("reserves final account checks and public symbol within a 21-request total budget", async () => {
    let n = 0;
    respond = (url) =>
      url.pathname.endsWith("/fills")
        ? response({ items: [fill(n)], lastId: String(++n) })
        : normal(url);
    await expect(readKucoinHistoryRaw(input)).rejects.toMatchObject({
      code: "size",
    });
    expect(calls).toHaveLength(18);
  });
  it("keeps source identity across API key rotation and separates owners", async () => {
    const a = await readKucoinHistoryRaw(input);
    const b = await readKucoinHistoryRaw({
      ...input,
      apiKey: "rotatedSyntheticKey123",
    });
    const c = await readKucoinHistoryRaw({
      ...input,
      ownerId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    });
    expect(a.accountId).toBe(b.accountId);
    expect(c.accountId).not.toBe(a.accountId);
    const uidCalls = vi
      .mocked(checkRateLimit)
      .mock.calls.filter(
        ([, limiter]) =>
          (limiter as unknown as { name: string }).name === "uid",
      );
    expect(new Set(uidCalls.map(([key]) => key)).size).toBe(1);
    expect(uidCalls[0][0]).not.toContain(info.uid);
  });
  it("treats an empty first page only as an observation, not complete account history", async () => {
    respond = (url) =>
      url.pathname.endsWith("/fills")
        ? response({ items: [], lastId: 0 })
        : normal(url);
    expect(await readKucoinHistoryRaw(input)).toMatchObject({
      records: [],
      pagesRead: 1,
      coverageBasis: "unverified",
    });
  });
  it.each([429, 403, 401, 503])(
    "returns no rows after HTTP %s, with no automatic retry",
    async (status) => {
      respond = (url) =>
        url.searchParams.has("lastId") ? response({}, { status }) : normal(url);
      await expect(readKucoinHistoryRaw(input)).rejects.toBeInstanceOf(Error);
      expect(calls).toHaveLength(4);
    },
  );
  it("rejects a body exceeding its bound and strips credential echoes", async () => {
    respond = (url) =>
      url.pathname.endsWith("/fills")
        ? new Response(" ".repeat(512 * 1024 + 1))
        : normal(url);
    await expect(readKucoinHistoryRaw(input)).rejects.toMatchObject({
      code: "size",
    });
    respond = (url) =>
      url.pathname.endsWith("/fills")
        ? response({
            items: url.searchParams.has("lastId")
              ? []
              : [{ ...fill(), feeCurrency: input.passphrase }],
            lastId: "1",
          })
        : normal(url);
    await expect(readKucoinHistoryRaw(input)).rejects.toMatchObject({
      code: "invalid",
    });
  });
  it("enforces the global deadline even if a fetch ignores its signal", async () => {
    const deadline = new AbortController();
    const original = AbortSignal.timeout;
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 30_000 ? deadline.signal : original(ms),
    );
    respond = async () => {
      deadline.abort();
      return new Promise<Response>(() => undefined);
    };
    await expect(readKucoinHistoryRaw(input)).rejects.toMatchObject({
      code: "timeout",
    });
  });
  it.each(["CLASSIC", "synthetic-only"])(
    "does not treat fixed export metadata as a credential echo: %s",
    async (passphrase) => {
      expect(
        (await readKucoinHistoryRaw({ ...input, passphrase })).records,
      ).toHaveLength(1);
    },
  );
  it("rejects the oldest selected date if it ages outside retention during a request", async () => {
    vi.setSystemTime(new Date("2026-09-08T14:59:55Z"));
    respond = (url) => {
      if (url.pathname.endsWith("/fills"))
        return response({ items: [], lastId: 0 });
      if (calls.length >= 4) vi.setSystemTime(new Date("2026-09-08T15:00:01Z"));
      return normal(url);
    };
    await expect(
      readKucoinHistoryRaw({
        ...input,
        startDate: "2026-09-02",
        endDate: "2026-09-02",
      }),
    ).rejects.toMatchObject({ code: "range" });
  });
  it("does not inspect numeric IDs that have already become JS numbers", () => {
    expect(() =>
      parseKucoinRawPage(
        { items: [{ ...fill(), tradeId: 11029373945659392 }], lastId: "1" },
        "a".repeat(64),
      ),
    ).toThrow();
    const parsed = parseKucoinLosslessJson(
      '{"items":[],"lastId":90071992547409931}',
    );
    expect(parseKucoinRawPage(parsed, "a".repeat(64)).cursor).toBe(
      "90071992547409931",
    );
  });
  it("rejects a non-lossless runtime instead of using its rounded values", () => {
    const nativeParse = JSON.parse;
    vi.spyOn(JSON, "parse").mockImplementation((text, reviver) =>
      nativeParse(
        text,
        reviver ? (key, value) => reviver(key, value) : undefined,
      ),
    );
    expect(() => parseKucoinLosslessJson('{"id":90071992547409931}')).toThrow();
  });
});
