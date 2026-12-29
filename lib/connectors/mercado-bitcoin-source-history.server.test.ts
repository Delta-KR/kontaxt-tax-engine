import { afterEach, describe, expect, it, vi } from "vitest";
import { readMercadoBitcoinSourceHistory } from "./mercado-bitcoin-source-history.server";
import {
  MERCADO_BITCOIN_SOURCE_FIELDS,
  mercadoBitcoinSourceHistoryRequestSchema,
  mercadoBitcoinSourceHistoryResultSchema,
  mercadoBitcoinSourceHistoryMatchesRequest,
  mercadoBitcoinSourceHistoryJson,
  mercadoBitcoinSourceHistoryCsv,
} from "./mercado-bitcoin-source-history";
import * as transport from "./https-source-transport.server";

const owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const now = 1790000000123;
const token = "synthetic-mercado-access-token";
const account = "a322205ace882ef800553118e5000066";
const order = {
  id: "01HCDAA7YJ68ZJ0FTEPR7DYDS1",
  instrument: "BTC-BRL",
  qty: "5.00",
  filledQty: "0.123456789123456789",
  side: "buy",
  status: "cancelled",
  type: "limit",
  limitPrice: 9997,
  stopPrice: 18000,
  created_at: 1782395595,
  created_at_microseconds: 1782395595325860,
  updated_at: 1782395601,
  updated_at_microseconds: 1782395601244344,
  external_id: "external-id-informed-by-user",
};
function input(patch: Record<string, unknown> = {}) {
  return {
    ownerId: owner,
    exchangeSlug: "mercado-bitcoin",
    symbol: "BTC-BRL",
    credentials: {
      apiKey: "synthetic-mercado-key",
      secret: "synthetic-mercado-secret",
    },
    readOnlyConfirmation: true,
    ...patch,
  };
}
function harness(
  options: {
    auth?: unknown;
    accounts?: unknown;
    orders?: unknown;
    body?: string;
    response?: (stage: number) => Response | Promise<Response>;
  } = {},
) {
  const calls: {
    url: string;
    headers: Record<string, string>;
    body: string | undefined;
    init: RequestInit;
  }[] = [];
  const budget = vi.fn().mockResolvedValue({ ok: true });
  const fetcher = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      const stage = calls.length;
      calls.push({
        url: String(url),
        headers: Object.fromEntries(new Headers(init?.headers)),
        body: init?.body === undefined ? undefined : String(init.body),
        init: init!,
      });
      if (options.response) return options.response(stage);
      return new Response(
        stage === 2 && options.body !== undefined
          ? options.body
          : JSON.stringify(
              stage === 0
                ? (options.auth ?? {
                    access_token: token,
                    token_type: "bearer",
                    expires_in: 3599,
                    scope: "global",
                  })
                : stage === 1
                  ? (options.accounts ?? [
                      {
                        id: account,
                        currency: "BRL",
                        currencySign: "R$",
                        name: "Mercado Bitcoin",
                        type: "live",
                      },
                    ])
                  : (options.orders ?? { items: [order] }),
            ),
      );
    },
  );
  return {
    calls,
    budget,
    fetcher,
    deps: {
      authenticatedOwnerId: owner,
      now: () => now,
      fetch: fetcher as typeof fetch,
      requestBudget: budget,
    },
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
describe("Mercado Bitcoin recent source orders", () => {
  it("uses only the generated Authorize route, form credentials, owned account and one bounded order request", async () => {
    const h = harness(),
      q = input(),
      result = await readMercadoBitcoinSourceHistory(q, h.deps);
    expect(h.calls.map((x) => x.url)).toEqual([
      "https://api.mercadobitcoin.net/api/v4/oauth2/token",
      "https://api.mercadobitcoin.net/api/v4/accounts",
      `https://api.mercadobitcoin.net/api/v4/accounts/${account}/orders?has_executions=true&symbol=BTC-BRL&size=100`,
    ]);
    expect(h.calls[0].init.method).toBe("POST");
    expect(Object.fromEntries(new URLSearchParams(h.calls[0].body))).toEqual({
      grant_type: "client_credentials",
      scope: "global",
      client_id: q.credentials.apiKey,
      client_secret: q.credentials.secret,
    });
    expect(h.calls[0].headers).toEqual({
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    });
    for (const call of h.calls.slice(1)) {
      expect(call.init.method).toBe("GET");
      expect(call.body).toBeUndefined();
      expect(call.headers).toEqual({
        accept: "application/json",
        authorization: `Bearer ${token}`,
      });
    }
    expect(h.budget).toHaveBeenCalledTimes(3);
    expect(h.budget.mock.calls).toEqual([
      ["mercado-bitcoin"],
      ["mercado-bitcoin"],
      ["mercado-bitcoin"],
    ]);
    expect(result).toMatchObject({
      taxImport: false,
      coverage: "incomplete",
      status: "single-response",
      dateFilter: "not-applied",
      pagination: null,
      nextPage: null,
      providerHasMore: null,
      recordsTruncated: false,
      requestsMade: 3,
      permissionVerification: "not-verified",
      connectorValidation: "synthetic-only",
      economicValidation: "unverified",
      scope: { requestedAccountId: null, accountId: account },
      source: {
        authenticationCaveat: "overview-excludes-oauth2-token-from-api-v4",
        accountSelection: "only-returned-account",
        accountCount: 1,
      },
    });
    expect(result.records[0]).toMatchObject({
      sourceUnit: "order",
      filledAmount: order.filledQty,
      orderAmount: "5.00",
      statusRaw: "cancelled",
      sourcePointer: "/items/0",
      fee: null,
      feeCurrency: null,
      timestamp: null,
    });
    expect(q.credentials.secret).toBe("synthetic-mercado-secret");
    for (const call of h.calls) {
      expect(call.init).toMatchObject({
        headers: {},
        cache: "no-store",
        redirect: "error",
      });
      expect(call.init.signal?.aborted).toBe(true);
    }
    expect(h.calls[0].init.body).toBe("");
  });
  it("form-encodes special credential characters instead of using Basic auth or URL secrets", async () => {
    const h = harness(),
      q = input({
        credentials: {
          apiKey: "test+key&with=values",
          secret: "test/secret+&=value",
        },
      });
    await readMercadoBitcoinSourceHistory(q, h.deps);
    expect(new URLSearchParams(h.calls[0].body).get("client_secret")).toBe(
      q.credentials.secret,
    );
    expect(h.calls[0].body).toContain("%2B%26%3D");
    expect(h.calls.every((x) => !x.url.includes("secret"))).toBe(true);
  });
  it("uses native HTTPS by default and never Next/global fetch", async () => {
    const h = harness();
    const native = vi
      .spyOn(transport, "fetchSourceHttps")
      .mockImplementation(h.fetcher as typeof fetch);
    const globalFetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("must not be used"));
    const { fetch: _fetch, ...deps } = h.deps;
    await readMercadoBitcoinSourceHistory(input(), deps);
    expect(native).toHaveBeenCalledTimes(3);
    expect(globalFetch).not.toHaveBeenCalled();
  });
  it("preserves exact large, fractional, exponent and negative-zero JSON number tokens", async () => {
    const h = harness({
      body: '{"items":[{"id":"big-order","instrument":"BTC-BRL","qty":"10.0000","filledQty":"0.01000000000000000001","limitPrice":900719925474099312345.123456789,"stopPrice":1.2300e-9,"created_at_microseconds":9007199254740993123,"updated_at":-0}]}',
    });
    const r = await readMercadoBitcoinSourceHistory(input(), h.deps),
      row = r.records[0];
    expect(row.limitPrice).toBe("900719925474099312345.123456789");
    expect(row.stopPrice).toBe("1.2300e-9");
    expect(row.createdAtMicrosecondsRaw).toBe("9007199254740993123");
    expect(row.updatedTimeRaw).toBe("-0");
    expect(row.jsonNumberPaths).toEqual([
      "/limitPrice",
      "/stopPrice",
      "/created_at_microseconds",
      "/updated_at",
    ]);
    expect(mercadoBitcoinSourceHistoryJson(r)).toContain(
      "900719925474099312345.123456789",
    );
    expect(mercadoBitcoinSourceHistoryCsv(r)).toContain(
      "900719925474099312345.123456789",
    );
  });
  it("allows omitted sample fields and records them explicitly, without fabricated fee or fills", async () => {
    const h = harness({
      orders: {
        items: [
          {
            id: "minimal-order",
            instrument: "BTC-BRL",
            fee: "123",
            executions: [{ price: 15 }],
            access_token: token,
          },
        ],
      },
    });
    const r = await readMercadoBitcoinSourceHistory(input(), h.deps);
    expect(r.records[0]).toMatchObject({
      orderAmount: null,
      filledAmount: null,
      fee: null,
      timestamp: null,
      omittedFieldCount: 3,
    });
    expect(r.records[0].missingFields).toEqual(
      MERCADO_BITCOIN_SOURCE_FIELDS.filter(
        (k) => k !== "id" && k !== "instrument",
      ),
    );
    expect(JSON.parse(r.records[0].rawJson)).toEqual({
      id: "minimal-order",
      instrument: "BTC-BRL",
    });
    expect(JSON.stringify(r)).not.toContain(token);
  });
  it("accepts explicit null optional fields while preserving null versus missing", async () => {
    const h = harness({
      orders: {
        items: [
          {
            id: "nullable",
            instrument: "BTC-BRL",
            qty: null,
            limitPrice: null,
          },
        ],
      },
    });
    const r = await readMercadoBitcoinSourceHistory(input(), h.deps);
    expect(r.records[0].missingFields).not.toContain("qty");
    expect(r.records[0].jsonNumberPaths).toEqual([]);
    expect(JSON.parse(r.records[0].rawJson).qty).toBeNull();
  });
  it("uses an explicitly selected owned account even when it is not first", async () => {
    const h = harness({ accounts: [{ id: "first" }, { id: "selected" }] });
    const q = mercadoBitcoinSourceHistoryRequestSchema.parse(
      input({ accountId: "selected" }),
    );
    const r = await readMercadoBitcoinSourceHistory(q, h.deps);
    expect(r.scope).toMatchObject({
      accountId: "selected",
      requestedAccountId: "selected",
    });
    expect(r.source).toMatchObject({
      accountCount: 2,
      accountSelection: "explicit-returned-account",
    });
    expect(h.calls[2].url).toContain("/accounts/selected/orders?");
    expect(mercadoBitcoinSourceHistoryMatchesRequest(r, q)).toBe(true);
    expect(
      mercadoBitcoinSourceHistoryMatchesRequest(r, {
        ...q,
        accountId: "first",
      }),
    ).toBe(false);
    expect(
      mercadoBitcoinSourceHistoryMatchesRequest(r, {
        ...q,
        accountId: undefined,
      }),
    ).toBe(false);
  });
  it.each([
    [[{ id: "first" }, { id: "second" }], undefined, "account_selection"],
    [[{ id: "only" }], "not-owned", "account"],
    [[], undefined, "account"],
    [[{ id: "duplicate" }, { id: "duplicate" }], undefined, "invalid"],
    [[{}], undefined, "account"],
    [[{ id: "../orders" }], undefined, "account"],
    [[{ id: "synthetic-mercado-key" }], undefined, "account"],
  ])(
    "rejects ambiguous or invalid account data before requesting orders (%j)",
    async (accounts, accountId, code) => {
      const h = harness({ accounts });
      await expect(
        readMercadoBitcoinSourceHistory(
          input(accountId === undefined ? {} : { accountId }),
          h.deps,
        ),
      ).rejects.toMatchObject({ code });
      expect(h.calls).toHaveLength(2);
    },
  );
  it.each([
    { accountId: "../foreign" },
    { accountId: "." },
    { accountId: ".." },
    { accountId: "a?route=x" },
    { accountId: "a%2fother" },
    { symbol: "BTC/BRL" },
    { symbol: "https://attacker.invalid" },
    { symbol: "BTC-BTC" },
    { page: 1 },
    { startDate: "2026-09-01" },
    { size: 200 },
    { readOnlyConfirmation: false },
    { origin: "https://attacker.invalid" },
  ])(
    "rejects malformed/unsupported request values before outbound calls (%j)",
    async (patch) => {
      const h = harness();
      await expect(
        readMercadoBitcoinSourceHistory(input(patch), h.deps),
      ).rejects.toMatchObject({ code: "input" });
      expect(h.fetcher).not.toHaveBeenCalled();
      expect(h.budget).not.toHaveBeenCalled();
    },
  );
  it("checks authenticated owner before spending budget or sending credentials", async () => {
    const h = harness();
    await expect(
      readMercadoBitcoinSourceHistory(input(), {
        ...h.deps,
        authenticatedOwnerId: other,
      }),
    ).rejects.toMatchObject({ code: "owner" });
    expect(h.fetcher).not.toHaveBeenCalled();
    expect(h.budget).not.toHaveBeenCalled();
  });
  it.each([
    {},
    { access_token: token, token_type: "Basic" },
    { access_token: token + "\r\nInjected: yes", token_type: "bearer" },
    { access_token: token, token_type: "bearer", scope: "unexpected" },
  ])(
    "rejects unsupported auth responses without alternate token routes (%j)",
    async (auth) => {
      const h = harness({ auth });
      await expect(
        readMercadoBitcoinSourceHistory(input(), h.deps),
      ).rejects.toMatchObject({ code: "credentials" });
      expect(h.calls).toHaveLength(1);
    },
  );
  it.each([0, -1, "3599", 1.5])(
    "rejects invalid expiry values (%j)",
    async (expires_in) => {
      const h = harness({
        auth: { access_token: token, token_type: "bearer", expires_in },
      });
      await expect(
        readMercadoBitcoinSourceHistory(input(), h.deps),
      ).rejects.toMatchObject({ code: "invalid" });
      expect(h.calls).toHaveLength(1);
    },
  );
  it("accepts a Bearer token without optional response metadata", async () => {
    const h = harness({ auth: { access_token: token, token_type: "Bearer" } });
    await expect(
      readMercadoBitcoinSourceHistory(input(), h.deps),
    ).resolves.toMatchObject({ requestsMade: 3 });
  });
  it.each([
    { id: 123 },
    { id: null },
    { instrument: "ETH-BRL" },
    { qty: 123 },
    { filledQty: "1junk" },
    { limitPrice: "100" },
    { status: {} },
    { external_id: "synthetic-mercado-secret" },
    { external_id: token },
  ])(
    "rejects mismatched, corrupt or credential-bearing order fields (%j)",
    async (patch) => {
      const h = harness({ orders: { items: [{ ...order, ...patch }] } });
      await expect(
        readMercadoBitcoinSourceHistory(input(), h.deps),
      ).rejects.toMatchObject({ code: "invalid" });
    },
  );
  it("rejects duplicate order IDs rather than silently deduplicating", async () => {
    const h = harness({ orders: { items: [order, order] } });
    await expect(
      readMercadoBitcoinSourceHistory(input(), h.deps),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it.each([0, 100])(
    "preserves all %i rows and never claims completion or a next page",
    async (count) => {
      const h = harness({
        orders: {
          items: Array.from({ length: count }, (_, i) => ({
            ...order,
            id: String(i),
          })),
        },
      });
      const r = await readMercadoBitcoinSourceHistory(input(), h.deps);
      expect(r.records).toHaveLength(count);
      expect(r.recordLimitReached).toBe(count === 100);
      expect(r.coverage).toBe("incomplete");
      expect(r.providerHasMore).toBeNull();
      expect(r.nextPage).toBeNull();
      expect(h.calls).toHaveLength(3);
    },
  );
  it("rejects 101 orders instead of truncating", async () => {
    const h = harness({
      orders: {
        items: Array.from({ length: 101 }, (_, i) => ({
          ...order,
          id: String(i),
        })),
      },
    });
    await expect(
      readMercadoBitcoinSourceHistory(input(), h.deps),
    ).rejects.toMatchObject({ code: "size" });
  });
  it.each([null, [], {}, { items: {} }, { items: [null] }])(
    "rejects wrong order envelope (%j)",
    async (orders) => {
      const h = harness({ body: JSON.stringify(orders) });
      await expect(
        readMercadoBitcoinSourceHistory(input(), h.deps),
      ).rejects.toMatchObject({ code: "invalid" });
    },
  );
  it.each(["not json", '{"items":[],"__proto__":{"polluted":true}}'])(
    "rejects malformed or prototype-key JSON",
    async (body) => {
      const h = harness({ body });
      await expect(
        readMercadoBitcoinSourceHistory(input(), h.deps),
      ).rejects.toMatchObject({ code: "invalid" });
    },
  );
  it.each([
    [401, "credentials"],
    [403, "credentials"],
    [429, "rate"],
    [500, "unavailable"],
    [302, "unavailable"],
  ])(
    "does not retry or leak auth error responses (%i)",
    async (status, code) => {
      const h = harness({
        response: () =>
          new Response("synthetic-mercado-secret", { status: Number(status) }),
      });
      await expect(
        readMercadoBitcoinSourceHistory(input(), h.deps),
      ).rejects.toMatchObject({ code });
      expect(h.calls).toHaveLength(1);
    },
  );
  it.each([0, 1, 2])(
    "honors a denied request budget before outbound stage %i",
    async (deniedStage) => {
      const h = harness();
      h.budget.mockImplementation(async () => ({
        ok: h.calls.length < deniedStage,
      }));
      await expect(
        readMercadoBitcoinSourceHistory(input(), h.deps),
      ).rejects.toMatchObject({ code: "rate" });
      expect(h.calls).toHaveLength(deniedStage);
    },
  );
  it("does not expose arbitrary thrown transport details", async () => {
    const h = harness();
    h.fetcher.mockRejectedValue(new Error("synthetic-mercado-secret " + token));
    const error = await readMercadoBitcoinSourceHistory(input(), h.deps).catch(
      (e: Error & { code: string }) => e,
    );
    expect(error).toMatchObject({ code: "unavailable" });
    expect((error as Error).cause).toBeUndefined();
    expect(String(error)).not.toContain("synthetic-mercado-secret");
    expect(String(error)).not.toContain(token);
  });
  it("rejects a redirected or mismatched response URL", async () => {
    const response = new Response("{}");
    Object.defineProperty(response, "url", {
      value: "https://attacker.invalid",
    });
    const h = harness({ response: () => response });
    await expect(
      readMercadoBitcoinSourceHistory(input(), h.deps),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(h.calls).toHaveLength(1);
  });
  it.each(["16385", "-1", "invalid"])(
    "rejects excessive or invalid token content length %s",
    async (length) => {
      const h = harness({
        response: () =>
          new Response("{}", { headers: { "content-length": length } }),
      });
      await expect(
        readMercadoBitcoinSourceHistory(input(), h.deps),
      ).rejects.toMatchObject({ code: "size" });
    },
  );
  it("bounds actual streamed bytes even without content-length", async () => {
    const h = harness({ response: () => new Response(" ".repeat(16_385)) });
    await expect(
      readMercadoBitcoinSourceHistory(input(), h.deps),
    ).rejects.toMatchObject({ code: "size" });
  });
  it("handles pre-abort without a provider request", async () => {
    const h = harness(),
      abort = new AbortController();
    abort.abort();
    await expect(
      readMercadoBitcoinSourceHistory(input(), {
        ...h.deps,
        signal: abort.signal,
      }),
    ).rejects.toMatchObject({ code: "aborted" });
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it("bounds a stalled request and sanitizes its retained request object", async () => {
    vi.useFakeTimers();
    const h = harness({
      response: () => new Promise<Response>(() => undefined),
    });
    const pending = readMercadoBitcoinSourceHistory(input(), h.deps);
    const expectation = expect(pending).rejects.toMatchObject({
      code: "timeout",
    });
    await vi.advanceTimersByTimeAsync(30_001);
    await expectation;
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].init.headers).toEqual({});
    expect(h.calls[0].init.body).toBe("");
  });
  it("bounds a stalled budget independently of the transport", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.budget.mockImplementation(() => new Promise(() => undefined));
    const expectation = expect(
      readMercadoBitcoinSourceHistory(input(), h.deps),
    ).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(30_001);
    await expectation;
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it("keeps source identity scoped to the owner, API key and returned account", async () => {
    const a = await readMercadoBitcoinSourceHistory(input(), harness().deps);
    const b = await readMercadoBitcoinSourceHistory(
      input({ accountId: "different" }),
      harness({ accounts: [{ id: "different" }] }).deps,
    );
    expect(a.credentialFingerprint).not.toBe(b.credentialFingerprint);
    expect(a.records[0].sourceId).not.toBe(b.records[0].sourceId);
    const q = mercadoBitcoinSourceHistoryRequestSchema.parse(input());
    expect(mercadoBitcoinSourceHistoryMatchesRequest(a, q)).toBe(true);
    expect(
      mercadoBitcoinSourceHistoryMatchesRequest(a, { ...q, ownerId: other }),
    ).toBe(false);
    expect(
      mercadoBitcoinSourceHistoryMatchesRequest(a, { ...q, symbol: "ETH-BRL" }),
    ).toBe(false);
  });
  it("rejects modified source projections, numeric pointers, scope and coverage", async () => {
    const r = await readMercadoBitcoinSourceHistory(input(), harness().deps);
    for (const patch of [
      { taxImport: true },
      { coverage: "complete" },
      { recordsReceived: 9 },
      { recordLimitReached: true },
      { scope: { ...r.scope, requestedAccountId: "other" } },
      { source: { ...r.source, accountCount: 2 } },
      { records: [{ ...r.records[0], filledAmount: "999" }] },
      { records: [{ ...r.records[0], jsonNumberPaths: [] }] },
      { records: [{ ...r.records[0], missingFields: ["id"] }] },
    ])
      expect(
        mercadoBitcoinSourceHistoryResultSchema.safeParse({ ...r, ...patch })
          .success,
      ).toBe(false);
  });
  it("exports precise source data without credentials and escapes spreadsheet formulas", async () => {
    const h = harness({
      orders: { items: [{ ...order, id: "=2+2", external_id: "@SUM(1)" }] },
    });
    const r = await readMercadoBitcoinSourceHistory(input(), h.deps);
    const json = mercadoBitcoinSourceHistoryJson(r),
      csv = mercadoBitcoinSourceHistoryCsv(r);
    expect(csv).toContain('"\'=2+2"');
    expect(csv).toContain("0.123456789123456789");
    for (const secret of [
      token,
      "synthetic-mercado-key",
      "synthetic-mercado-secret",
    ])
      expect(json + csv).not.toContain(secret);
  });
});
