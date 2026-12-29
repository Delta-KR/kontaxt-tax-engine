import { createHash, createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readKoreanSpotHistoryRaw,
  type KoreanSpotHistoryDependencies,
} from "./korean-spot-history.server";
import {
  KOREAN_SPOT_HISTORY_VERSION,
  BITHUMB_SPOT_HISTORY_VERSION,
  koreanSpotHistoryRequestSchema,
  koreanSpotHistoryTimeRange,
  koreanSpotHistoryJson,
  koreanSpotHistoryCsv,
  koreanSpotHistoryResultSchema,
  type KoreanSpotHistoryRequest,
} from "./korean-spot-history";

const input: KoreanSpotHistoryRequest = {
  ownerId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  exchangeSlug: "upbit",
  symbol: "BTC/KRW",
  startDate: "2026-09-08",
  endDate: "2026-09-08",
  credentials: {
    apiKey: "synthetic-access-key",
    secret: "c3ludGhldGljLXNlY3JldA==",
  },
  readOnlyConfirmation: true,
};
const now = () => Date.parse("2026-09-09T00:00:00Z");
const creation = "2026-09-08T00:00:00+09:00";
const fillTime = "2026-09-08T12:00:00+09:00";
type State = "done" | "cancel" | "wait";
const states: State[] = ["done", "cancel", "wait"];
function order(state: State, suffix = "") {
  return {
    uuid: `${state}-order${suffix}`,
    market: "KRW-BTC",
    state,
    side: "bid",
    created_at: state === "wait" ? "2020-01-01T00:00:00+09:00" : creation,
  };
}
function fill(id: string, created_at = fillTime) {
  return {
    uuid: id,
    market: "KRW-BTC",
    price: "9007199254740993.123456789012345678",
    volume: "0.000000000000000001",
    funds: "0.009007199254740993123456789012345678",
    side: "bid",
    created_at,
  };
}
function detail(state: State, suffix = "") {
  const trades = [fill(`${state}-fill${suffix}`)];
  if (state === "done") trades.push(fill("second-done-fill"));
  return {
    ...order(state, suffix),
    ord_type: "limit",
    price: "100",
    volume: "1",
    remaining_volume: "0",
    executed_volume: "1",
    reserved_fee: "0",
    remaining_fee: "0",
    paid_fee: "0.005",
    locked: "0",
    trades_count: trades.length,
    trades,
  };
}
function summary(state: "done" | "cancel", suffix = "") {
  const { uuid, ord_type, trades: _trades, ...row } = detail(state, suffix);
  return { ...row, executed_funds: "1", order_id: uuid, order_type: ord_type };
}
function setup(
  overrides: {
    list?: (state: State) => unknown;
    detail?: (state: State, suffix: string) => unknown;
    response?: (url: URL) => Response;
  } = {},
) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const fetchMock = vi.fn(
    async (resource: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(resource));
      calls.push({ url, init: init ?? {} });
      if (overrides.response) return overrides.response(url);
      if (url.pathname === "/v1/order") {
        const uuid = url.searchParams.get("uuid")!;
        const state = states.find((s) => uuid.startsWith(s))!;
        const suffix = uuid.slice(`${state}-order`.length);
        return new Response(
          JSON.stringify(
            overrides.detail?.(state, suffix) ?? detail(state, suffix),
          ),
        );
      }
      if (url.pathname === "/v2/orders/history") {
        const state = url.searchParams.has("next_key") ? "cancel" : "done";
        const data = overrides.list?.(state) ?? [order(state)];
        return new Response(
          JSON.stringify({
            data: Array.isArray(data)
              ? data.map((row) => ({
                  ...summary(state),
                  ...row,
                  order_id: row.uuid,
                }))
              : data,
            has_next: state === "done",
            next_key: state === "done" ? "synthetic-cursor==" : null,
          }),
        );
      }
      const state = url.searchParams.get("state") as State;
      return new Response(
        JSON.stringify(overrides.list?.(state) ?? [order(state)]),
      );
    },
  );
  const deps: KoreanSpotHistoryDependencies = {
    fetch: fetchMock as typeof fetch,
    now,
    requestBudget: async () => ({ ok: true }),
  };
  return { calls, fetchMock, deps };
}

describe("Korean private order-history signatures and boundaries", () => {
  it.each(["upbit", "bithumb"] as const)(
    "uses the documented JWT for %s on fixed GET endpoints only",
    async (exchangeSlug) => {
      const f = setup();
      const result = await readKoreanSpotHistoryRaw(
        { ...input, exchangeSlug },
        f.deps,
      );
      const nonces = new Set<string>();
      for (const { url, init } of f.calls) {
        expect(url.origin).toBe(
          exchangeSlug === "upbit"
            ? "https://api.upbit.com"
            : "https://api.bithumb.com",
        );
        expect(init).toMatchObject({
          method: "GET",
          redirect: "error",
          cache: "no-store",
        });
        expect(url.href).not.toContain(input.credentials.apiKey);
        expect(url.href).not.toContain(input.credentials.secret);
        const token = (
          init.headers as Record<string, string>
        ).Authorization.slice("Bearer ".length);
        const [header64, payload64, signature] = token.split(".");
        const header = JSON.parse(
          Buffer.from(header64, "base64url").toString(),
        );
        const payload = JSON.parse(
          Buffer.from(payload64, "base64url").toString(),
        );
        expect(header.alg).toBe(exchangeSlug === "upbit" ? "HS512" : "HS256");
        expect(payload.access_key).toBe(input.credentials.apiKey);
        expect(payload.query_hash_alg).toBe("SHA512");
        expect(payload.query_hash).toBe(
          createHash("sha512")
            .update(
              Array.from(
                url.searchParams,
                ([key, value]) => `${key}=${value}`,
              ).join("&"),
            )
            .digest("hex"),
        );
        expect(signature).toBe(
          createHmac(
            exchangeSlug === "upbit" ? "sha512" : "sha256",
            input.credentials.secret,
          )
            .update(`${header64}.${payload64}`)
            .digest("base64url"),
        );
        expect(signature).not.toBe(
          createHmac(
            exchangeSlug === "upbit" ? "sha512" : "sha256",
            Buffer.from(input.credentials.secret, "base64"),
          )
            .update(`${header64}.${payload64}`)
            .digest("base64url"),
        );
        if (exchangeSlug === "bithumb") expect(payload.timestamp).toBe(now());
        else expect(payload).not.toHaveProperty("timestamp");
        nonces.add(payload.nonce);
      }
      expect(nonces.size).toBe(f.calls.length);
      expect(f.calls).toHaveLength(6);
      expect(result.adapterId).toBe(`direct:${exchangeSlug}`);
      expect(result).toMatchObject({
        status: "order-page-samples",
        permissionVerification: "not-verified",
        taxImport: false,
      });
      expect(input.credentials.secret).toBe("c3ludGhldGljLXNlY3JldA==");
      expect(koreanSpotHistoryJson(result)).not.toContain(
        input.credentials.apiKey,
      );
      expect(result).not.toHaveProperty("accountId");
      expect(result).not.toHaveProperty("nextCursor");
    },
  );
  it("keeps Upbit closed creation filtering separate from open-order discovery", async () => {
    const f = setup();
    const result = await readKoreanSpotHistoryRaw(input, f.deps);
    expect(
      f.calls
        .slice(0, 3)
        .map(({ url }) => [url.pathname, url.searchParams.get("state")]),
    ).toEqual([
      ["/v1/orders/closed", "done"],
      ["/v1/orders/closed", "cancel"],
      ["/v1/orders/open", "wait"],
    ]);
    for (const { url } of f.calls.slice(0, 2)) {
      expect(url.searchParams.get("start_time")).toBe(
        String(Date.parse("2026-09-07T15:00:00Z")),
      );
      expect(url.searchParams.get("end_time")).toBe(
        String(Date.parse("2026-09-08T14:59:59.999Z")),
      );
      expect(url.searchParams.has("page")).toBe(false);
    }
    expect(f.calls[2].url.searchParams.get("page")).toBe("1");
    expect(f.calls[2].url.searchParams.has("start_time")).toBe(false);
    expect(result.discovery).toMatchObject({
      closedTimeBasis: "order-created-at",
      closedOrdersCreatedBeforeRangeExcluded: true,
      openTimeBasis: "latest-order-pages",
      excludedStates: ["watch"],
      snapshots: "non-atomic",
    });
    expect(result.records.some((row) => row.orderId === "wait-order")).toBe(
      true,
    );
    expect(result.records.some((row) => row.orderId === "cancel-order")).toBe(
      true,
    );
  });
  it("requests Bithumb dates without discarding older-created orders with current fills", async () => {
    const f = setup({
      list: (state) => [
        { ...order(state), created_at: "2020-01-01T00:00:00+09:00" },
      ],
      detail: (state) => ({
        ...detail(state),
        created_at: "2020-01-01T00:00:00+09:00",
      }),
    });
    const result = await readKoreanSpotHistoryRaw(
      { ...input, exchangeSlug: "bithumb" },
      f.deps,
    );
    for (const { url } of f.calls.slice(0, 2)) {
      expect(url.pathname).toBe("/v2/orders/history");
      expect(url.searchParams.get("start_time")).toBe(
        String(Date.parse(creation)),
      );
      expect(url.searchParams.get("end_time")).toBe(
        String(Date.parse("2026-09-08T23:59:59.999+09:00")),
      );
      expect(url.searchParams.has("state")).toBe(false);
      expect(url.searchParams.has("page")).toBe(false);
    }
    expect(f.calls[2].url.pathname).toBe("/v1/orders");
    expect(f.calls[2].url.searchParams.get("state")).toBe("wait");
    expect(result.records).toHaveLength(4);
    expect(result.discovery.closedTimeBasis).toBe(
      "provider-window-requested-unverified",
    );
    expect(result.discovery.closedOrdersCreatedBeforeRangeExcluded).toBeNull();
  });
});

describe("Korean order/fill evidence integrity", () => {
  it("preserves exact fill numbers and keeps each order fee once without allocating it to fills", async () => {
    const f = setup();
    const result = await readKoreanSpotHistoryRaw(input, f.deps);
    expect(result.records).toHaveLength(4);
    expect(result.orders).toHaveLength(3);
    expect(
      result.records.every(
        (row) =>
          row.fees.length === 0 && row.feeStatus === "order-only-not-allocated",
      ),
    ).toBe(true);
    expect(result.orders.map((o) => o.paidFee)).toEqual([
      "0.005",
      "0.005",
      "0.005",
    ]);
    expect(
      result.orders.every(
        (o) =>
          o.feeCurrency === null &&
          !Object.hasOwn(JSON.parse(o.rawJson), "trades"),
      ),
    ).toBe(true);
    expect(result.records[0].price).toBe("9007199254740993.123456789012345678");
    expect(result.orders[0].jsonNumberPaths).toContain("/trades_count");
    expect(koreanSpotHistoryCsv(result)).toContain("paidFeeOrderTotal");
    expect(koreanSpotHistoryResultSchema.safeParse(result).success).toBe(true);
  });
  it("marks originally numeric decimal tokens while retaining their exact original spelling", async () => {
    const f = setup({
      response: (url) => {
        if (url.pathname !== "/v1/order")
          return new Response(
            JSON.stringify(
              url.searchParams.get("state") === "done" ? [order("done")] : [],
            ),
          );
        const raw = JSON.stringify(detail("done"))
          .replaceAll(
            '"9007199254740993.123456789012345678"',
            "9007199254740993.123456789012345678",
          )
          .replace('"paid_fee":"0.005"', '"paid_fee":0.00500000000000000001');
        return new Response(raw);
      },
    });
    const result = await readKoreanSpotHistoryRaw(input, f.deps);
    expect(result.records[0].jsonNumberPaths).toContain("/price");
    expect(JSON.parse(result.records[0].rawJson).price).toBe(
      "9007199254740993.123456789012345678",
    );
    expect(result.orders[0].paidFee).toBe("0.00500000000000000001");
    expect(result.orders[0].jsonNumberPaths).toContain("/paid_fee");
  });
  it("filters by fill timestamp, preserves original positions, and states non-atomic order samples", async () => {
    const f = setup({
      detail: (state) => ({
        ...detail(state),
        created_at: order(state).created_at,
        trades_count: 2,
        trades: [
          fill(`${state}-current`),
          fill(`${state}-after`, "2026-09-09T00:00:00+09:00"),
        ],
      }),
    });
    const result = await readKoreanSpotHistoryRaw(input, f.deps);
    expect(result.recordsReceived).toBe(6);
    expect(result.recordsOutsideRange).toBe(3);
    expect(result.records.map((r) => r.row)).toEqual([0, 2, 4]);
    expect(result.orders.map((o) => o.recordRows)).toEqual([[0], [2], [4]]);
    expect(result.coverage).toBe("unverified");
  });
  it("keeps empty/saturated pages unverified and follows no guessed next cursor", async () => {
    const empty = setup({ list: () => [] });
    const zero = await readKoreanSpotHistoryRaw(input, empty.deps);
    expect(zero.records).toEqual([]);
    expect(zero.coverage).toBe("unverified");
    expect(empty.calls).toHaveLength(3);
    const full = setup({
      list: (state) =>
        Array.from({ length: 5 }, (_, i) => order(state, String(i))),
      detail: (state, suffix) => ({
        ...detail(state, suffix),
        trades: [],
        trades_count: 0,
      }),
    });
    const result = await readKoreanSpotHistoryRaw(input, full.deps);
    expect(
      "orderPages" in result.discovery &&
        result.discovery.orderPages.every((p) => p.saturated),
    ).toBe(true);
    expect(result.orders).toHaveLength(15);
    expect(full.calls).toHaveLength(18);
  });
  it("rejects duplicate fills within one order and mismatched order/market/creation scope", async () => {
    const fixtures = [
      {
        detail: (state: State) => ({
          ...detail(state),
          trades: [fill("same"), fill("same")],
          trades_count: 2,
        }),
      },
      { detail: (state: State) => ({ ...detail(state), uuid: "different" }) },
      { detail: (state: State) => ({ ...detail(state), market: "KRW-ETH" }) },
      {
        detail: (state: State) => ({
          ...detail(state),
          created_at: "2025-01-01T00:00:00+09:00",
        }),
      },
      { list: (state: State) => [{ ...order(state), market: "KRW-ETH" }] },
      { list: (state: State) => [order(state), order(state)] },
    ];
    for (const fixture of fixtures)
      await expect(
        readKoreanSpotHistoryRaw(input, setup(fixture).deps),
      ).rejects.toThrow();
  });
  it("fails closed on page/fill caps, malformed JSON, response failures and revoked requests", async () => {
    const many = setup({
      list: (state) =>
        Array.from({ length: 6 }, (_, i) => order(state, String(i))),
    });
    await expect(
      readKoreanSpotHistoryRaw(input, many.deps),
    ).rejects.toMatchObject({ code: "size" });
    const fills = setup({
      detail: (state) => ({
        ...detail(state),
        trades: Array.from({ length: 101 }, (_, i) => fill(String(i))),
        trades_count: 101,
      }),
    });
    await expect(
      readKoreanSpotHistoryRaw(input, fills.deps),
    ).rejects.toMatchObject({ code: "size" });
    for (const response of [
      new Response("bad JSON"),
      new Response('[{"__proto__":{}}]'),
      new Response("", { status: 302 }),
      new Response("", { status: 401 }),
      new Response("", { status: 429 }),
      new Response("[]", { headers: { "content-length": "99999999" } }),
    ]) {
      const f = setup({ response: () => response });
      await expect(readKoreanSpotHistoryRaw(input, f.deps)).rejects.toThrow();
    }
    const f = setup();
    f.deps.requestBudget = async () => ({ ok: false, reset: 123 });
    await expect(readKoreanSpotHistoryRaw(input, f.deps)).rejects.toMatchObject(
      { code: "limit", retryAt: 123 },
    );
    expect(f.fetchMock).not.toHaveBeenCalled();
    const controller = new AbortController();
    controller.abort();
    await expect(
      readKoreanSpotHistoryRaw(input, {
        ...setup().deps,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "timeout" });
  });
  it("requires correct owner/request shape, a completed maximum7day range and no external URL overrides", () => {
    expect(koreanSpotHistoryRequestSchema.safeParse(input).success).toBe(true);
    for (const value of [
      { ...input, readOnlyConfirmation: false },
      { ...input, url: "https://evil.example" },
      {
        ...input,
        credentials: { ...input.credentials, passphrase: "unexpected" },
      },
      { ...input, exchangeSlug: "binance" },
    ]) {
      expect(koreanSpotHistoryRequestSchema.safeParse(value).success).toBe(
        false,
      );
    }
    expect(
      koreanSpotHistoryTimeRange({ ...input, startDate: "2026-09-02" }, now()),
    ).not.toBeNull();
    expect(
      koreanSpotHistoryTimeRange({ ...input, startDate: "2026-09-01" }, now()),
    ).toBeNull();
    expect(
      koreanSpotHistoryTimeRange({ ...input, endDate: "2026-09-09" }, now()),
    ).toBeNull();
    expect(
      koreanSpotHistoryTimeRange({ ...input, symbol: "BTC/KRW:KRW" }, now()),
    ).toBeNull();
  });
});

const bithumbInput: KoreanSpotHistoryRequest = {
  ...input,
  exchangeSlug: "bithumb",
};
type HistoryPage = {
  data: Record<string, unknown>[];
  has_next: boolean;
  next_key: string | null;
};
function historyPage(
  data: Record<string, unknown>[] = [summary("done")],
  next: string | null = null,
): HistoryPage {
  return { data, has_next: next !== null, next_key: next };
}
function bithumbSetup(
  options: {
    pages?: unknown[];
    wait?: unknown[];
    detail?: (id: string, raw: Record<string, unknown>) => unknown;
    response?: (
      url: URL,
      index: number,
    ) => Response | undefined | Promise<Response | undefined>;
  } = {},
) {
  const pages = options.pages ?? [historyPage()];
  const wait = options.wait ?? [];
  const calls: { url: URL; init: RequestInit }[] = [];
  const details = new Map<string, Record<string, unknown>>();
  for (const page of pages) {
    if (
      page &&
      typeof page === "object" &&
      "data" in page &&
      Array.isArray(page.data)
    ) {
      for (const row of page.data)
        if (row && typeof row === "object") details.set(row.order_id, row);
    }
  }
  for (const row of wait) {
    if (
      row &&
      typeof row === "object" &&
      "uuid" in row &&
      !details.has(String(row.uuid))
    )
      details.set(String(row.uuid), row as Record<string, unknown>);
  }
  let closedPage = 0;
  const fetchMock = vi.fn(
    async (resource: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(resource));
      calls.push({ url, init: init ?? {} });
      const replacement = await options.response?.(url, calls.length);
      if (replacement) return replacement;
      let response: unknown;
      if (url.pathname === "/v2/orders/history") response = pages[closedPage++];
      else if (url.pathname === "/v1/orders") response = wait;
      else if (url.pathname === "/v1/order") {
        const id = url.searchParams.get("uuid")!;
        const source = details.get(id)!;
        const raw = {
          ...detail("done"),
          ...source,
          uuid: id,
          created_at: source.created_at ?? creation,
          ord_type: source.order_type ?? "limit",
          trades_count: 1,
          trades: [fill(`fill-${id}`)],
        };
        response = options.detail?.(id, raw) ?? raw;
      } else throw new Error("Unexpected fixed path in synthetic transport.");
      return new Response(JSON.stringify(response));
    },
  );
  const deps: KoreanSpotHistoryDependencies = {
    fetch: fetchMock as typeof fetch,
    now,
    requestBudget: async () => ({ ok: true }),
  };
  return { calls, fetchMock, deps };
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Bithumb v2 dated cursor discovery", () => {
  it.each([
    "eyJvcmRlckR0bUVwb2NoIjoxNzc1NTE2MDAwMDAwfQ==",
    "a+/b=%&tail=x",
    "커서 +opaque",
  ])(
    "encodes an opaque cursor as one value and signs the original query: %s",
    async (cursor) => {
      const f = bithumbSetup({
        pages: [
          historyPage([summary("done")], cursor),
          historyPage([summary("cancel")]),
        ],
      });
      const result = await readKoreanSpotHistoryRaw(bithumbInput, f.deps);
      const [first, second, pending] = f.calls;
      expect(first.url.origin).toBe("https://api.bithumb.com");
      expect(first.url.pathname).toBe("/v2/orders/history");
      expect(Object.fromEntries(first.url.searchParams)).toEqual({
        market: "KRW-BTC",
        start_time: "1788793200000",
        end_time: "1788879599999",
        limit: "5",
        order_by: "desc",
      });
      expect(Object.fromEntries(second.url.searchParams)).toEqual({
        ...Object.fromEntries(first.url.searchParams),
        next_key: cursor,
      });
      expect(second.url.searchParams.getAll("next_key")).toEqual([cursor]);
      expect(second.url.searchParams.has("tail")).toBe(false);
      expect(pending.url.pathname).toBe("/v1/orders");
      expect(Object.fromEntries(pending.url.searchParams)).toEqual({
        market: "KRW-BTC",
        state: "wait",
        limit: "5",
        order_by: "desc",
        page: "1",
      });
      for (const call of f.calls) {
        expect(call.init).toMatchObject({
          method: "GET",
          cache: "no-store",
          redirect: "error",
        });
        const token = new Headers(call.init.headers)
          .get("Authorization")!
          .slice(7);
        const [header, payload, signature] = token.split(".");
        expect(
          JSON.parse(Buffer.from(header, "base64url").toString()).alg,
        ).toBe("HS256");
        const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
        const rawQuery = [...call.url.searchParams]
          .map(([k, v]) => `${k}=${v}`)
          .join("&");
        expect(claims.query_hash).toBe(
          createHash("sha512").update(rawQuery).digest("hex"),
        );
        expect(signature).toBe(
          createHmac("sha256", input.credentials.secret)
            .update(`${header}.${payload}`)
            .digest("base64url"),
        );
      }
      expect(result.adapterVersion).toBe(BITHUMB_SPOT_HISTORY_VERSION);
      expect(result.discovery).toMatchObject({
        strategy: "bithumb-v2-history-cursor",
        closedPages: [
          { pageIndex: 1, recordsReceived: 1, hasNext: true },
          { pageIndex: 2, recordsReceived: 1, hasNext: false },
        ],
        closedStopReason: "provider-end",
        closedTimeBasis: "provider-window-requested-unverified",
        closedOrdersCreatedBeforeRangeExcluded: null,
      });
      for (const exported of [
        koreanSpotHistoryJson(result),
        koreanSpotHistoryCsv(result),
      ]) {
        expect(exported).not.toContain(cursor);
        expect(exported).not.toContain("next_key");
        expect(exported).toContain("provider-window-requested-unverified");
        expect(exported).toContain("provider-end");
      }
    },
  );
  it("keeps a full final page final, and empty/short progressing pages nonfinal", async () => {
    const full = bithumbSetup({
      pages: [
        historyPage(
          Array.from({ length: 5 }, (_, i) => summary("done", String(i))),
        ),
      ],
    });
    const final = await readKoreanSpotHistoryRaw(bithumbInput, full.deps);
    expect(
      full.calls.filter((c) => c.url.pathname === "/v2/orders/history"),
    ).toHaveLength(1);
    expect(final.discovery).toMatchObject({
      closedStopReason: "provider-end",
      closedPages: [{ recordsReceived: 5, hasNext: false }],
    });
    const empty = bithumbSetup({
      pages: [historyPage([], "next=="), historyPage([summary("cancel")])],
    });
    const continued = await readKoreanSpotHistoryRaw(bithumbInput, empty.deps);
    expect(continued.records).toHaveLength(1);
    expect(continued.discovery).toMatchObject({
      closedPages: [
        { recordsReceived: 0, hasNext: true },
        { recordsReceived: 1, hasNext: false },
      ],
    });
    expect(continued.coverage).toBe("unverified");
  });
  it("stops at two closed pages plus one wait page and fifteen details within eighteen requests", async () => {
    const f = bithumbSetup({
      pages: [
        historyPage(
          Array.from({ length: 5 }, (_, i) => summary("done", String(i))),
          "page2==",
        ),
        historyPage(
          Array.from({ length: 5 }, (_, i) => summary("cancel", String(i))),
          "page3==",
        ),
      ],
      wait: Array.from({ length: 5 }, (_, i) => order("wait", String(i))),
    });
    const result = await readKoreanSpotHistoryRaw(bithumbInput, f.deps);
    expect(f.calls).toHaveLength(18);
    expect(f.calls.filter((c) => c.url.pathname === "/v1/order")).toHaveLength(
      15,
    );
    expect(result.orders).toHaveLength(15);
    expect(result.discovery).toMatchObject({
      closedStopReason: "page-limit",
      closedPages: [{ hasNext: true }, { hasNext: true }],
      waitPage: { state: "wait", recordsReceived: 5, saturated: true },
    });
    expect(result.coverage).toBe("unverified");
    expect(koreanSpotHistoryCsv(result)).toContain("page-limit");
    expect(koreanSpotHistoryJson(result)).not.toContain("page3==");
  });
  it("accepts absent summary creation time and uses C-prefixed order identity with native details", async () => {
    const row: Record<string, unknown> = {
      ...summary("cancel"),
      order_id: "C0101000007410714029",
    };
    delete row.created_at;
    delete row.price;
    const f = bithumbSetup({ pages: [historyPage([row])] });
    const result = await readKoreanSpotHistoryRaw(bithumbInput, f.deps);
    expect(f.calls.at(-1)!.url.searchParams.get("uuid")).toBe(row.order_id);
    expect(result.orders[0]).toMatchObject({
      orderId: row.order_id,
      observedState: "cancel",
      createdAt: creation,
      paidFee: "0.005",
      feeScope: "entire-order-not-allocated",
    });
    expect(result.records[0]).toMatchObject({
      orderId: row.order_id,
      price: "9007199254740993.123456789012345678",
      fees: [],
      feeStatus: "order-only-not-allocated",
    });
    expect(JSON.parse(result.orders[0].rawJson)).not.toHaveProperty("trades");
  });
  it("unions a matching closed/wait overlap and fetches its detail only once", async () => {
    const row = summary("done");
    const f = bithumbSetup({
      pages: [historyPage([row])],
      wait: [{ ...order("done"), state: "wait" }],
    });
    const result = await readKoreanSpotHistoryRaw(bithumbInput, f.deps);
    expect(result.orders).toHaveLength(1);
    expect(result.orders[0].discoveredStates).toEqual(["done", "wait"]);
    expect(f.calls.filter((c) => c.url.pathname === "/v1/order")).toHaveLength(
      1,
    );
  });
  it("uses detail execution time for range filtering and retains all source counts", async () => {
    const f = bithumbSetup({
      pages: [
        historyPage([
          { ...summary("done"), created_at: "2020-01-01T00:00:00+09:00" },
        ]),
      ],
      detail: (_, raw) => ({
        ...raw,
        trades_count: 2,
        trades: [fill("outside", "2026-09-07T12:00:00+09:00"), fill("inside")],
      }),
    });
    const result = await readKoreanSpotHistoryRaw(bithumbInput, f.deps);
    expect(result.recordsReceived).toBe(2);
    expect(result.recordsOutsideRange).toBe(1);
    expect(result.records.map((r) => [r.id, r.row])).toEqual([["inside", 1]]);
    expect(result.orders[0].recordRows).toEqual([1]);
  });
  it("preserves canceled orders with zero fills and cumulative fee without inventing transactions", async () => {
    const f = bithumbSetup({
      pages: [historyPage([summary("cancel")])],
      detail: (_, raw) => ({
        ...raw,
        trades: [],
        trades_count: 0,
        paid_fee: "0",
        executed_volume: "0",
        executed_funds: "0",
      }),
    });
    const result = await readKoreanSpotHistoryRaw(bithumbInput, f.deps);
    expect(result.records).toEqual([]);
    expect(result.orders[0]).toMatchObject({
      observedState: "cancel",
      paidFee: "0",
      returnedTradesCount: 0,
    });
    expect(result.taxImport).toBe(false);
  });
});

describe("Bithumb v2 atomic contract failures", () => {
  it.each([
    ["bare array", []],
    ["null envelope", null],
    ["nonarray data", { ...historyPage(), data: {} }],
    [
      "oversize page",
      historyPage(
        Array.from({ length: 6 }, (_, i) => summary("done", String(i))),
      ),
    ],
    ["missing flag", { data: [], next_key: null }],
    ["numeric flag", { data: [], has_next: 1, next_key: "next" }],
    ["true null", { data: [], has_next: true, next_key: null }],
    ["false cursor", { data: [], has_next: false, next_key: "next" }],
    ["missing end cursor", { data: [], has_next: false }],
    ["empty cursor", { data: [], has_next: true, next_key: "" }],
    ["oversize cursor", historyPage([], "x".repeat(4097))],
    ["control cursor", historyPage([], "x\r\ny")],
    ["ill-formed Unicode cursor", historyPage([], "x\ud800")],
    ["credential cursor", historyPage([], input.credentials.apiKey)],
  ])("rejects %s without reading details", async (_, page) => {
    const f = bithumbSetup({ pages: [page] });
    await expect(
      readKoreanSpotHistoryRaw(bithumbInput, f.deps),
    ).rejects.toThrow();
    expect(f.calls).toHaveLength(1);
  });
  it.each([
    ["numeric ID", { order_id: 123 }],
    ["missing ID", { order_id: undefined }],
    ["foreign market", { market: "KRW-ETH" }],
    ["nonterminal", { state: "wait" }],
    ["missing side", { side: undefined }],
    ["unknown type", { order_type: "guess" }],
    ["bad creation", { created_at: null }],
    ["missing required aggregate", { executed_funds: undefined }],
    ["malformed amount", { volume: "nope" }],
    ["wrong native amount type", { volume: 1 }],
    ["string count", { trades_count: "1" }],
    ["fraction count", { trades_count: 0.1 }],
  ])("rejects invalid v2 source row: %s", async (_, change) => {
    const f = bithumbSetup({
      pages: [historyPage([{ ...summary("done"), ...change }])],
    });
    await expect(
      readKoreanSpotHistoryRaw(bithumbInput, f.deps),
    ).rejects.toThrow();
    expect(f.calls).toHaveLength(1);
  });
  it.each([
    ["same cursor", [historyPage([], "same"), historyPage([], "same")]],
    [
      "within page duplicate",
      [historyPage([summary("done"), summary("done")])],
    ],
    [
      "across page duplicate",
      [historyPage([summary("done")], "next"), historyPage([summary("done")])],
    ],
  ])(
    "rejects %s rather than deduplicating a shifting history sample",
    async (_, pages) => {
      const f = bithumbSetup({ pages });
      await expect(
        readKoreanSpotHistoryRaw(bithumbInput, f.deps),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(
        f.calls.every((c) => c.url.pathname === "/v2/orders/history"),
      ).toBe(true);
    },
  );
  it.each([
    { uuid: "another" },
    { market: "KRW-ETH" },
    { side: "ask" },
    { created_at: "2020-01-01T00:00:00+09:00" },
    { trades: [fill("same"), fill("same")] },
    {
      trades: [
        { ...fill("malformed", "2026-09-09T00:00:00+09:00"), price: "nope" },
      ],
    },
    { trades: [{ ...fill("foreign"), market: "BTC-ETH" }] },
  ])("rejects mismatched/malformed detail %j atomically", async (change) => {
    const f = bithumbSetup({ detail: (_, raw) => ({ ...raw, ...change }) });
    await expect(
      readKoreanSpotHistoryRaw(bithumbInput, f.deps),
    ).rejects.toThrow();
  });
  it("rejects cross-order reused fill IDs and mismatched overlapping list identity", async () => {
    const duplicate = bithumbSetup({
      pages: [historyPage([summary("done"), summary("cancel")])],
      detail: (_, raw) => ({ ...raw, trades: [fill("same-across-orders")] }),
    });
    await expect(
      readKoreanSpotHistoryRaw(bithumbInput, duplicate.deps),
    ).rejects.toMatchObject({ code: "conflict" });
    const overlap = bithumbSetup({
      wait: [{ ...order("done"), state: "wait", side: "ask" }],
    });
    await expect(
      readKoreanSpotHistoryRaw(bithumbInput, overlap.deps),
    ).rejects.toMatchObject({ code: "conflict" });
  });
  it("validates secret echoes anywhere in the v2 response or later native detail", async () => {
    for (const where of ["page", "detail"]) {
      const f = bithumbSetup({
        pages: [
          {
            ...historyPage(),
            ...(where === "page" ? { extra: input.credentials.secret } : {}),
          },
        ],
        detail: (_, raw) => ({
          ...raw,
          ...(where === "detail" ? { extra: input.credentials.apiKey } : {}),
        }),
      });
      await expect(
        readKoreanSpotHistoryRaw(bithumbInput, f.deps),
      ).rejects.toMatchObject({ code: "invalid" });
    }
  });
  it("accepts exactly 100 source fills and refuses 101 even across orders", async () => {
    const hundred = bithumbSetup({
      detail: (_, raw) => ({
        ...raw,
        trades_count: 100,
        trades: Array.from({ length: 100 }, (_, i) => fill(String(i))),
      }),
    });
    const result = await readKoreanSpotHistoryRaw(bithumbInput, hundred.deps);
    expect(result.recordsReceived).toBe(100);
    const over = bithumbSetup({
      pages: [historyPage([summary("done"), summary("cancel")])],
      detail: (id, raw) => ({
        ...raw,
        trades_count: id.startsWith("done") ? 100 : 1,
        trades: Array.from(
          { length: id.startsWith("done") ? 100 : 1 },
          (_, i) => fill(`${id}-${i}`),
        ),
      }),
    });
    await expect(
      readKoreanSpotHistoryRaw(bithumbInput, over.deps),
    ).rejects.toMatchObject({ code: "size" });
  });
  it.each([401, 403, 429, 503, 302])(
    "fails the whole run on later-page HTTP %i",
    async (status) => {
      const f = bithumbSetup({
        pages: [historyPage([summary("done")], "next"), historyPage()],
        response: (_, index) =>
          index === 2 ? new Response("", { status }) : undefined,
      });
      await expect(
        readKoreanSpotHistoryRaw(bithumbInput, f.deps),
      ).rejects.toMatchObject({
        code:
          status === 429
            ? "limit"
            : [401, 403].includes(status)
              ? "credentials"
              : "unavailable",
      });
      expect(f.calls).toHaveLength(2);
    },
  );
  it("fails on second-page malformed JSON or denied request budget without a partial result", async () => {
    const malformed = bithumbSetup({
      pages: [historyPage([summary("done")], "next")],
      response: (_, index) => (index === 2 ? new Response("{") : undefined),
    });
    await expect(
      readKoreanSpotHistoryRaw(bithumbInput, malformed.deps),
    ).rejects.toMatchObject({ code: "invalid" });
    const budget = bithumbSetup({
      pages: [historyPage([summary("done")], "next")],
    });
    let budgets = 0;
    budget.deps.requestBudget = async () => ({ ok: ++budgets < 2, reset: 123 });
    await expect(
      readKoreanSpotHistoryRaw(bithumbInput, budget.deps),
    ).rejects.toMatchObject({ code: "limit", retryAt: 123 });
    expect(budget.calls).toHaveLength(1);
  });
  it("enforces streamed per-response and cumulative transport caps", async () => {
    const tooBig = bithumbSetup({
      response: (_, index) =>
        index === 1 ? new Response(" ".repeat(512 * 1024 + 1)) : undefined,
    });
    await expect(
      readKoreanSpotHistoryRaw(bithumbInput, tooBig.deps),
    ).rejects.toMatchObject({ code: "size" });
    const many = bithumbSetup({
      pages: [
        historyPage(
          Array.from({ length: 5 }, (_, i) => summary("done", String(i))),
        ),
      ],
      response: (url, index) => {
        if (url.pathname === "/v2/orders/history")
          return new Response(
            JSON.stringify({
              ...historyPage(
                Array.from({ length: 5 }, (_, i) => summary("done", String(i))),
              ),
              padding: "x".repeat(500_000),
            }),
          );
        if (url.pathname === "/v1/orders")
          return new Response(
            JSON.stringify([
              { ...order("wait"), padding: "x".repeat(500_000) },
            ]),
          );
        return new Response(
          JSON.stringify({
            ...detail("done"),
            uuid: url.searchParams.get("uuid"),
            trades: [fill(`fill-${index}`)],
            padding: "x".repeat(500_000),
          }),
        );
      },
    });
    await expect(
      readKoreanSpotHistoryRaw(bithumbInput, many.deps),
    ).rejects.toMatchObject({ code: "size" });
    expect(many.calls).toHaveLength(7);
  });
  it("enforces the final export bound even when all transport responses are within their bounds", async () => {
    const f = bithumbSetup({
      pages: [
        historyPage(
          Array.from({ length: 5 }, (_, i) => summary("done", String(i))),
          "next",
        ),
        historyPage(
          Array.from({ length: 5 }, (_, i) => summary("cancel", String(i))),
        ),
      ],
      detail: (id, raw) => ({
        ...raw,
        trades_count: 10,
        trades: Array.from({ length: 10 }, (_, i) => ({
          ...fill(`${id}-${i}`),
          trend: '"'.repeat(11_000),
        })),
      }),
    });
    await expect(
      readKoreanSpotHistoryRaw(bithumbInput, f.deps),
    ).rejects.toMatchObject({ code: "size" });
    // Ten detail responses are all read: failure is final export serialization,
    // rather than the per-response or cumulative transport byte bound.
    expect(f.calls).toHaveLength(13);
  });
  it("preserves numeric token spelling and pointers in native Bithumb fills and order fees", async () => {
    const f = bithumbSetup({
      response: (url) => {
        if (url.pathname !== "/v1/order") return undefined;
        return new Response(
          JSON.stringify(detail("done"))
            .replaceAll(
              '"9007199254740993.123456789012345678"',
              "9007199254740993.123456789012345678",
            )
            .replace(
              '"paid_fee":"0.005"',
              '"paid_fee":5.000000000000000001e-3',
            ),
        );
      },
    });
    const result = await readKoreanSpotHistoryRaw(bithumbInput, f.deps);
    expect(result.records[0].price).toBe("9007199254740993.123456789012345678");
    expect(result.records[0].jsonNumberPaths).toContain("/price");
    expect(result.orders[0].paidFee).toBe("5.000000000000000001e-3");
    expect(result.orders[0].jsonNumberPaths).toContain("/paid_fee");
    expect(result.records[0].fees).toEqual([]);
  });
  it.each(["fetch", "body", "budget"] as const)(
    "bounds a hung %s with request/operation deadlines",
    async (kind) => {
      vi.useFakeTimers();
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), ms);
        return controller.signal;
      });
      const f = bithumbSetup();
      if (kind === "fetch") f.deps.fetch = () => new Promise(() => {});
      if (kind === "body")
        f.deps.fetch = async () =>
          new Response(new ReadableStream({ start() {} }));
      if (kind === "budget") f.deps.requestBudget = () => new Promise(() => {});
      const assertion = expect(
        readKoreanSpotHistoryRaw(bithumbInput, f.deps),
      ).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(kind === "budget" ? 30_001 : 8_001);
      await assertion;
    },
  );
  it("preserves the prior result and caller credentials when a subsequent run is canceled", async () => {
    const previous = await readKoreanSpotHistoryRaw(
      bithumbInput,
      bithumbSetup().deps,
    );
    const before = JSON.stringify(previous),
      requestBefore = JSON.stringify(bithumbInput);
    const controller = new AbortController();
    const f = bithumbSetup({
      pages: [historyPage([summary("done")], "next")],
      response: (_, index) => {
        if (index === 1) controller.abort();
        return undefined;
      },
    });
    await expect(
      readKoreanSpotHistoryRaw(bithumbInput, {
        ...f.deps,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(JSON.stringify(previous)).toBe(before);
    expect(JSON.stringify(bithumbInput)).toBe(requestBefore);
  });
  it("rejects forged discovery/version metadata and preserves Upbit's old contract", async () => {
    const value = await readKoreanSpotHistoryRaw(
      bithumbInput,
      bithumbSetup({
        pages: [historyPage([], "next"), historyPage([], "more")],
      }).deps,
    );
    if (!("strategy" in value.discovery))
      throw new Error("Expected v2 discovery.");
    for (const discovery of [
      { ...value.discovery, closedStopReason: "provider-end" },
      { ...value.discovery, closedPages: [] },
      {
        ...value.discovery,
        closedPages: [{ pageIndex: 1, recordsReceived: 0, hasNext: true }],
      },
      {
        ...value.discovery,
        closedPages: [
          { pageIndex: 1, recordsReceived: 0, hasNext: false },
          { pageIndex: 2, recordsReceived: 0, hasNext: true },
        ],
      },
      {
        ...value.discovery,
        closedPages: [
          { pageIndex: 2, recordsReceived: 0, hasNext: true },
          { pageIndex: 2, recordsReceived: 0, hasNext: true },
        ],
      },
      {
        ...value.discovery,
        waitPage: { state: "wait", recordsReceived: 0, saturated: true },
      },
      { ...value.discovery, next_key: "secret-cursor" },
    ])
      expect(
        koreanSpotHistoryResultSchema.safeParse({ ...value, discovery })
          .success,
      ).toBe(false);
    expect(
      koreanSpotHistoryResultSchema.safeParse({
        ...value,
        adapterVersion: KOREAN_SPOT_HISTORY_VERSION,
      }).success,
    ).toBe(false);
    const upbit = await readKoreanSpotHistoryRaw(input, setup().deps);
    expect(upbit.adapterVersion).toBe(KOREAN_SPOT_HISTORY_VERSION);
    expect(upbit.discovery).not.toHaveProperty("strategy");
    expect(
      koreanSpotHistoryResultSchema.safeParse({
        ...upbit,
        discovery: value.discovery,
      }).success,
    ).toBe(false);
  });
});
