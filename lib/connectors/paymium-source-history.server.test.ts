import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PAYMIUM_SOURCE_LIMITS,
  paymiumSourceHistoryRequestSchema,
  paymiumSourceHistoryResultSchema,
  paymiumSourceHistoryMatchesRequest,
  paymiumSourceHistoryJson,
  paymiumSourceHistoryCsv,
  type PaymiumSourceHistoryRequest,
} from "./paymium-source-history";
import {
  readPaymiumSourceHistory as read,
  type PaymiumSourceHistoryDependencies,
} from "./paymium-source-history.server";
import {
  fetchSourceHttps,
  HttpsSourceTransportError,
} from "./https-source-transport.server";
vi.mock("./https-source-transport.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./https-source-transport.server")>()),
  fetchSourceHttps: vi.fn(),
}));
const OWNER = "11111111-1111-4111-8111-111111111111",
  OTHER = "22222222-2222-4222-8222-222222222222";
const UUID = "968f4580-e26c-4ad8-8bcd-874d23d55296",
  NOW = 1789060000000;
let sequence = 0;
const request = (): PaymiumSourceHistoryRequest => ({
  ownerId: OWNER,
  exchangeSlug: "paymium",
  credentials: {
    apiKey: `paymium-test-api-key-${++sequence}`,
    secret: "paymium-fixture-api-secret",
  },
  readOnlyConfirmation: true,
});
// Official response field names; synthetic numerical values deliberately preserve
// non-IEEE754 precision, source JSON types, signed rebates and exponent spelling.
const ROW =
  '{"uuid":"968f4580-e26c-4ad8-8bcd-874d23d55296","type":"MarketOrder","state":"executed","currency":"BTC","amount":9007199254740993.123456789123456789,"currency_amount":"1.000000000000000001","traded_btc":1.000000000000000001,"traded_currency":"564.000000000000000001","btc_fee":0E-18,"currency_fee":"-0.000000000123456789","price":"564","direction":"buy","created_at":"2013-10-24T10:34:37Z","updated_at":"2013-10-24T10:35:37Z"}';
const body = (rows = [ROW]) => `[${rows.join(",")}]`;
const change = (patch: Record<string, unknown>) =>
  JSON.stringify({ ...JSON.parse(ROW), ...patch });
function harness(response: string | Response = body()) {
  const calls: { url: string; init: RequestInit; headers: Headers }[] = [],
    live: RequestInit[] = [];
  const fetchMock = vi.fn(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(url),
        init: { ...init },
        headers: new Headers(init?.headers),
      });
      live.push(init!);
      return typeof response === "string" ? new Response(response) : response;
    },
  );
  const budget = vi.fn(async () => ({ ok: true }));
  const deps: PaymiumSourceHistoryDependencies = {
    authenticatedOwnerId: OWNER,
    fetch: fetchMock as typeof fetch,
    requestBudget: budget,
    now: () => NOW,
  };
  return { calls, live, fetchMock, budget, deps };
}
const expectCode = async (promise: Promise<unknown>, code: string) =>
  expect(promise).rejects.toMatchObject({
    name: "PaymiumSourceHistoryReadError",
    code,
  });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(fetchSourceHttps).mockReset();
});

describe("Paymium default order-page contract", () => {
  it("signs no-query full URL and empty body with independent HMAC fixture", async () => {
    const input = request(),
      h = harness(),
      result = await read(input, h.deps);
    expect(h.calls).toHaveLength(1);
    expect(h.budget).toHaveBeenCalledExactlyOnceWith("paymium");
    expect(h.calls[0].url).toBe("https://paymium.com/api/v1/user/orders");
    expect(h.calls[0].init).toMatchObject({
      method: "GET",
      cache: "no-store",
      redirect: "error",
    });
    expect(h.calls[0].init.body).toBeUndefined();
    expect(Object.fromEntries(h.calls[0].headers)).toEqual({
      accept: "application/json",
      "content-type": "application/json",
      "api-key": input.credentials.apiKey,
      "api-nonce": String(NOW),
      "api-signature":
        "ee07f453435be37fb78c677727da35363003c3f2710a2e5c86b5da53982431a9",
    });
    expect(result.scope).toEqual({
      exchangeSlug: "paymium",
      page: 1,
      pageSize: 20,
      pairFilter: "none",
    });
    expect(h.live[0].headers).toEqual({});
    expect(h.live[0].signal?.aborted).toBe(true);
    expect(input.credentials.secret).toBe("paymium-fixture-api-secret");
  });
  it("routes default traffic through native HTTPS and never patched global fetch", async () => {
    const globalFetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("must not run"));
    vi.mocked(fetchSourceHttps).mockResolvedValue(new Response(body()));
    const h = harness();
    delete h.deps.fetch;
    expect((await read(request(), h.deps)).records).toHaveLength(1);
    expect(fetchSourceHttps).toHaveBeenCalledOnce();
    expect(globalFetch).not.toHaveBeenCalled();
  });
  it("supports injected transport without touching native or global fetch", async () => {
    const globalFetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("must not run"));
    await read(request(), harness().deps);
    expect(fetchSourceHttps).not.toHaveBeenCalled();
    expect(globalFetch).not.toHaveBeenCalled();
  });
  it("keeps decimal lexemes and source metadata without guessing monetary currency relationships", async () => {
    const result = await read(request(), harness().deps),
      row = result.records[0];
    expect(row).toMatchObject({
      uuid: UUID,
      sourceUnit: "order",
      orderTypeRaw: "MarketOrder",
      currencyRaw: "BTC",
      orderAmount: "9007199254740993.123456789123456789",
      currencyAmount: "1.000000000000000001",
      tradedBtc: "1.000000000000000001",
      tradedCurrency: "564.000000000000000001",
      btcFee: "0E-18",
      currencyFee: "-0.000000000123456789",
      orderPrice: "564",
      side: "buy",
      stateRaw: "executed",
      sourceTimeRaw: "2013-10-24T10:34:37Z",
      updatedAtRaw: "2013-10-24T10:35:37Z",
      timestamp: null,
      fee: null,
      feeCurrency: null,
      executedAmount: null,
      executedCost: null,
      sourceAmountUnits: "unverified",
    });
    expect(row.jsonNumberPaths).toEqual(["/amount", "/traded_btc", "/btc_fee"]);
    expect(result.providerBytes).toBe(Buffer.byteLength(body()));
    expect(result).toMatchObject({
      coverage: "incomplete",
      providerHasMore: null,
      retention: null,
      taxImport: false,
      connectorValidation: "synthetic-only",
      dateFilter: "not-applied",
      activeFilter: "not-applied",
      requiredPermission: "activity",
      source: {
        query: "none-provider-default-page",
        nonceCoordination: "single-process-only",
      },
    });
  });
  it("accepts raw EUR or BTC currency without assigning either as quote unit", async () => {
    for (const currency of ["EUR", "BTC"])
      expect(
        (await read(request(), harness(body([change({ currency })])).deps))
          .records[0],
      ).toMatchObject({
        currencyRaw: currency,
        sourceAmountUnits: "unverified",
      });
  });
  it("keeps missing and explicit null distinct without creating zeros or execution timestamps", async () => {
    const result = await read(
        request(),
        harness(
          body([
            JSON.stringify({ uuid: UUID, type: "LimitOrder", amount: null }),
          ]),
        ).deps,
      ),
      row = result.records[0];
    expect(row).toMatchObject({
      orderAmount: null,
      orderPrice: null,
      btcFee: null,
      currencyFee: null,
      sourceTimeRaw: null,
      timestamp: null,
      side: null,
    });
    expect(row.missingFields).not.toContain("amount");
    expect(row.missingFields).toContain("price");
  });
  it.each(["pending", "executed", "cancelled", "open", "unknown-state"])(
    "retains state %s without treating an order as a fill",
    async (state) => {
      expect(
        (
          await read(
            request(),
            harness(
              body([change({ state, type: "LimitOrder", direction: "sell" })]),
            ).deps,
          )
        ).records[0],
      ).toMatchObject({
        stateRaw: state,
        sourceUnit: "order",
        side: "sell",
        executedAmount: null,
      });
    },
  );
  it("retains unknown direction without inventing buy/sell", async () => {
    expect(
      (
        await read(
          request(),
          harness(body([change({ direction: "other" })])).deps,
        )
      ).records[0],
    ).toMatchObject({ sideRaw: "other", side: null });
  });
  it("omits account_operations, comment, email and addresses even if they echo credentials", async () => {
    const input = request(),
      h = harness(
        body([
          change({
            account_operations: [
              {
                address: "private-address",
                amount: 1,
                email: "private@invalid.test",
                name: "private-name",
                key: input.credentials.apiKey,
              },
            ],
            comment: input.credentials.secret,
            email: "private@invalid.test",
            address: "private-address",
          }),
        ]),
      );
    const result = await read(input, h.deps),
      exported = paymiumSourceHistoryJson(result);
    expect(result.records[0].omittedFieldCount).toBe(4);
    for (const omitted of [
      "account_operations",
      "private-address",
      "private@invalid.test",
      input.credentials.apiKey,
      input.credentials.secret,
    ])
      expect(exported).not.toContain(omitted);
  });
  it.each(["apiKey", "secret"] as const)(
    "rejects escaped credential echo in source field %s",
    async (field) => {
      const input = request();
      input.credentials[field] = 'quoted-"credential\\123';
      await expectCode(
        read(
          input,
          harness(body([change({ state: input.credentials[field] })])).deps,
        ),
        "invalid",
      );
    },
  );
  it("rejects signature echo without copying a diagnostic", async () => {
    const h = harness();
    h.deps.fetch = async (_url, init) =>
      new Response(
        body([
          change({ state: new Headers(init?.headers).get("Api-Signature") }),
        ]),
      );
    await expectCode(read(request(), h.deps), "invalid");
  });
  it("binds IDs to owner and key while leaving UUID unchanged", async () => {
    const input = request(),
      a = await read(input, harness().deps);
    const b = await read(
      { ...input, ownerId: OTHER },
      { ...harness().deps, authenticatedOwnerId: OTHER },
    );
    const c = await read(request(), harness().deps);
    expect(
      new Set([a, b, c].map((result) => result.credentialFingerprint)).size,
    ).toBe(3);
    expect(
      new Set([a, b, c].map((result) => result.records[0].sourceId)).size,
    ).toBe(3);
    expect(a.records[0].uuid).toBe(UUID);
  });
  it("does not claim a short, empty or saturated page is all history", async () => {
    expect(await read(request(), harness("[]").deps)).toMatchObject({
      records: [],
      recordsReceived: 0,
      pageLimitReached: false,
      coverage: "incomplete",
      providerHasMore: null,
    });
    const rows = Array.from({ length: 20 }, (_, i) =>
      change({
        uuid: `968f4580-e26c-4ad8-8bcd-${String(i).padStart(12, "0")}`,
      }),
    );
    expect(await read(request(), harness(body(rows)).deps)).toMatchObject({
      recordsReceived: 20,
      pageLimitReached: true,
      coverage: "incomplete",
      providerHasMore: null,
    });
    await expectCode(
      read(request(), harness(body([...rows, ROW])).deps),
      "size",
    );
  });
});

describe("Paymium UUID canonical identity", () => {
  it("rejects case variants of the same UUID in one page", async () => {
    await expectCode(
      read(
        request(),
        harness(body([ROW, change({ uuid: UUID.toUpperCase() })])).deps,
      ),
      "invalid",
    );
  });
  it("keeps original UUID casing while stabilizing source ID across reads", async () => {
    const input = request();
    const a = await read(input, harness(body([ROW])).deps);
    const b = await read(
      input,
      harness(body([change({ uuid: UUID.toUpperCase() })])).deps,
    );
    expect(b.records[0].uuid).toBe(UUID.toUpperCase());
    expect(b.records[0].sourceId).toBe(a.records[0].sourceId);
  });
});

describe("Paymium request isolation, boundaries and nonce ordering", () => {
  it.each([
    { symbol: "BTC/EUR" },
    { startDate: "2026-09-01" },
    { endDate: "2026-09-02" },
    { active: true },
    { types: ["LimitOrder"] },
    { page: 1 },
    { per_page: 20 },
    { offset: 0 },
    { url: "https://other.test" },
    { params: {} },
    { readOnlyConfirmation: false },
    { exchangeSlug: "other" },
    { ownerId: "invalid" },
    {
      credentials: {
        apiKey: "valid-key",
        secret: "valid-secret",
        userId: "extra",
      },
    },
    { credentials: { apiKey: "new\nline", secret: "valid-secret" } },
    { credentials: { apiKey: "short", secret: "valid-secret" } },
  ])("rejects unsupported request %# before networking", async (patch) => {
    const h = harness();
    await expectCode(read({ ...request(), ...patch }, h.deps), "input");
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.budget).not.toHaveBeenCalled();
  });
  it.each([OTHER, "", undefined])(
    "requires authenticated owner %s before networking",
    async (authenticatedOwnerId) => {
      const h = harness();
      await expectCode(
        read(request(), {
          ...h.deps,
          authenticatedOwnerId,
        } as PaymiumSourceHistoryDependencies),
        "owner",
      );
      expect(h.fetchMock).not.toHaveBeenCalled();
    },
  );
  it("requires explicit read-only confirmation and both credential fields", () => {
    const input = request();
    delete (input.credentials as Partial<typeof input.credentials>).secret;
    expect(paymiumSourceHistoryRequestSchema.safeParse(input).success).toBe(
      false,
    );
  });
  it("consumes the shared request budget before signing", async () => {
    const h = harness();
    h.budget.mockResolvedValue({ ok: false });
    await expectCode(read(request(), h.deps), "rate");
    expect(h.fetchMock).not.toHaveBeenCalled();
  });
  it("increases same-key nonce at the same millisecond", async () => {
    const input = request(),
      a = harness(),
      b = harness();
    await read(input, a.deps);
    await read(input, b.deps);
    expect(a.calls[0].headers.get("Api-Nonce")).toBe(String(NOW));
    expect(b.calls[0].headers.get("Api-Nonce")).toBe(String(NOW + 1));
    expect(a.calls[0].headers.get("Api-Signature")).not.toBe(
      b.calls[0].headers.get("Api-Signature"),
    );
  });
  it("rejects overlapping same-key requests even from a different local owner", async () => {
    const input = request(),
      a = harness();
    let release!: (response: Response) => void;
    a.deps.fetch = () =>
      new Promise((done) => {
        release = done;
      });
    const first = read(input, a.deps);
    await Promise.resolve();
    const b = harness();
    await expectCode(
      read(
        { ...input, ownerId: OTHER },
        { ...b.deps, authenticatedOwnerId: OTHER },
      ),
      "nonce",
    );
    expect(b.fetchMock).not.toHaveBeenCalled();
    release(new Response("[]"));
    await first;
    await read(input, b.deps);
    expect(b.fetchMock).toHaveBeenCalledOnce();
  });
  it("uses independent monotonic nonce streams for different keys", async () => {
    const a = harness(),
      b = harness();
    await read(request(), a.deps);
    await read(request(), b.deps);
    expect(a.calls[0].headers.get("Api-Nonce")).toBe(String(NOW));
    expect(b.calls[0].headers.get("Api-Nonce")).toBe(String(NOW));
  });
  it("rejects major clock rollback without reusing nonce", async () => {
    const input = request();
    await read(input, harness().deps);
    const h = harness();
    await expectCode(
      read(input, { ...h.deps, now: () => NOW - 6000 }),
      "nonce",
    );
    expect(h.fetchMock).not.toHaveBeenCalled();
  });
  it("maps provider nonce text to a safe local error without retry", async () => {
    const input = request(),
      h = harness(
        JSON.stringify({
          errors: [`Invalid nonce ${input.credentials.secret}`],
        }),
      );
    const error = await read(input, h.deps).catch((error) => error);
    expect(error).toMatchObject({ code: "nonce" });
    expect(error.message).not.toContain(input.credentials.secret);
    expect(error.cause).toBeUndefined();
    expect(h.calls).toHaveLength(1);
  });
  it.each([
    "not-json",
    "{}",
    '{"data":[]}',
    "[null]",
    '[{"uuid":true}]',
    body([change({ uuid: "123" })]),
    body([ROW, ROW]),
    body([change({ type: "BitcoinDeposit" })]),
    body([change({ type: null })]),
    body([change({ amount: "NaN" })]),
    body([change({ currency_fee: [] })]),
    body([change({ state: "bad\nline" })]),
    '[{"__proto__":{}}]',
  ])(
    "rejects inconsistent or unsupported raw evidence %#",
    async (response) => {
      await expectCode(read(request(), harness(response).deps), "invalid");
    },
  );
  it.each([
    [401, "credentials"],
    [403, "credentials"],
    [429, "rate"],
    [400, "unavailable"],
    [422, "unavailable"],
    [500, "unavailable"],
  ] as const)(
    "maps HTTP %s without exposing provider body",
    async (status, code) => {
      const h = harness(
        new Response("private-provider-diagnostic", { status }),
      );
      await expectCode(read(request(), h.deps), code);
      expect(h.live[0].headers).toEqual({});
    },
  );
  it.each(["size", "timeout", "transport", "unavailable"] as const)(
    "sanitizes native HTTPS %s errors",
    async (code) => {
      const h = harness();
      delete h.deps.fetch;
      vi.mocked(fetchSourceHttps).mockRejectedValue(
        new HttpsSourceTransportError(code),
      );
      await expectCode(
        read(request(), h.deps),
        code === "size" || code === "timeout" ? code : "unavailable",
      );
    },
  );
  it("rejects redirected or different-origin response", async () => {
    for (const property of ["url", "redirected"]) {
      const response = new Response(body());
      Object.defineProperty(response, property, {
        value: property === "url" ? "https://other.test" : true,
      });
      await expectCode(read(request(), harness(response).deps), "unavailable");
    }
  });
});

describe("Paymium resource bounds, cancellation and exports", () => {
  it.each(["1000001", "bad", "-1"])(
    "bounds declared byte length %s",
    async (length) => {
      await expectCode(
        read(
          request(),
          harness(
            new Response(body(), { headers: { "Content-Length": length } }),
          ).deps,
        ),
        "size",
      );
    },
  );
  it("bounds actual response despite underreported length", async () => {
    await expectCode(
      read(
        request(),
        harness(
          new Response(
            new Uint8Array(PAYMIUM_SOURCE_LIMITS.maxResponseBytes + 1),
            { headers: { "Content-Length": "1" } },
          ),
        ).deps,
      ),
      "size",
    );
  });
  it("does not silently repair invalid UTF-8 financial data", async () => {
    await expectCode(
      read(request(), harness(new Response(new Uint8Array([255]))).deps),
      "unavailable",
    );
  });
  it("stops already-aborted calls before networking", async () => {
    const h = harness();
    await expectCode(
      read(request(), { ...h.deps, signal: AbortSignal.abort() }),
      "aborted",
    );
    expect(h.fetchMock).not.toHaveBeenCalled();
  });
  it("bounds stalled budget and prevents late private work", async () => {
    vi.useFakeTimers();
    const h = harness();
    let release!: (value: { ok: boolean }) => void;
    h.deps.requestBudget = () =>
      new Promise((done) => {
        release = done;
      });
    const check = expectCode(read(request(), h.deps), "timeout");
    await vi.advanceTimersByTimeAsync(30000);
    await check;
    release({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.fetchMock).not.toHaveBeenCalled();
  });
  it("clears headers on timeout and retains nonce lock until actual transport settles", async () => {
    vi.useFakeTimers();
    const input = request(),
      h = harness();
    let release!: (response: Response) => void, held: RequestInit | undefined;
    h.deps.fetch = async (_url, init) => {
      held = init;
      return new Promise((done) => {
        release = done;
      });
    };
    const check = expectCode(read(input, h.deps), "timeout");
    await vi.advanceTimersByTimeAsync(30000);
    await check;
    expect(held?.headers).toEqual({});
    expect(held?.body).toBeUndefined();
    const second = harness();
    await expectCode(read(input, second.deps), "nonce");
    expect(second.fetchMock).not.toHaveBeenCalled();
    const cancel = vi.fn();
    release(new Response(new ReadableStream({ cancel })));
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledOnce();
    await read(input, second.deps);
    expect(second.fetchMock).toHaveBeenCalledOnce();
  });
  it("cancels stalled response body at deadline", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(),
      h = harness(new Response(new ReadableStream({ cancel })));
    const check = expectCode(read(request(), h.deps), "timeout");
    await vi.advanceTimersByTimeAsync(30000);
    await check;
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("honors cancellation waiting for headers", async () => {
    const controller = new AbortController(),
      h = harness();
    h.deps.fetch = async () => new Promise(() => {});
    const check = expectCode(
      read(request(), { ...h.deps, signal: controller.signal }),
      "aborted",
    );
    await Promise.resolve();
    controller.abort();
    await check;
  });
  it("bounds raw key count without preserving unknown payload", async () => {
    const extras = Object.fromEntries(
      Array.from({ length: 1001 }, (_, i) => [`extra${i}`, null]),
    );
    await expectCode(
      read(request(), harness(body([change(extras)])).deps),
      "size",
    );
  });
  it("validates JSON exports and detects scope, identity, counts and raw projection tampering", async () => {
    const input = request(),
      result = await read(input, harness().deps);
    expect(
      paymiumSourceHistoryResultSchema.parse(
        JSON.parse(paymiumSourceHistoryJson(result)),
      ),
    ).toEqual(result);
    expect(paymiumSourceHistoryMatchesRequest(result, input)).toBe(true);
    expect(
      paymiumSourceHistoryMatchesRequest(result, { ...input, ownerId: OTHER }),
    ).toBe(false);
    const invalid = [
      { ...result, recordsReceived: 99 },
      { ...result, pageLimitReached: true },
      { ...result, scope: { ...result.scope, page: 2 } },
      { ...result, records: [{ ...result.records[0], sourceId: "wrong" }] },
      { ...result, records: [{ ...result.records[0], tradedBtc: "0" }] },
      {
        ...result,
        records: [{ ...result.records[0], jsonNumberPaths: ["/missing"] }],
      },
      {
        ...result,
        records: [{ ...result.records[0], missingFields: ["amount"] }],
      },
      { ...result, records: [{ ...result.records[0], timestamp: NOW }] },
      { ...result, taxImport: true },
      { ...result, coverage: "complete" },
      { ...result, records: [{ ...result.records[0], rawJson: "{}" }] },
      { ...result, records: [{ ...result.records[0], row: 2 }] },
    ];
    for (const value of invalid) {
      expect(paymiumSourceHistoryResultSchema.safeParse(value).success).toBe(
        false,
      );
      expect(() => paymiumSourceHistoryJson(value as typeof result)).toThrow();
      expect(() => paymiumSourceHistoryCsv(value as typeof result)).toThrow();
    }
  });
  it("exports BOM CSV with precision-preserving text and formula guards", async () => {
    const result = await read(
      request(),
      harness(
        body([
          ROW,
          change({
            uuid: "968f4580-e26c-4ad8-8bcd-874d23d55297",
            state: '=HYPERLINK("unsafe")',
          }),
        ]),
      ).deps,
    );
    const csv = paymiumSourceHistoryCsv(result);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain("'9007199254740993.123456789123456789");
    expect(csv).toContain("'0E-18");
    expect(csv).toContain("'-0.000000000123456789");
    expect(csv).toContain('\'=HYPERLINK(""unsafe"")');
    expect(csv).toContain("source_amount_units");
    expect(csv).toContain("unverified");
    expect(csv).toContain("incomplete");
  });
});
