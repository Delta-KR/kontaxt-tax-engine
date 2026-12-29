import "server-only";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import { checkRateLimit, getExchangeRequestRateLimit } from "@/lib/rate-limit";
import {
  KOREAN_SPOT_HISTORY_VERSION,
  BITHUMB_SPOT_HISTORY_VERSION,
  BITHUMB_SPOT_HISTORY_MAX_CLOSED_PAGES,
  KOREAN_SPOT_HISTORY_PAGE_SIZE,
  KOREAN_SPOT_HISTORY_MAX_ORDERS,
  KOREAN_SPOT_HISTORY_MAX_FILLS,
  KOREAN_SPOT_HISTORY_MAX_BYTES,
  KOREAN_SPOT_DISCOVERY_STATES,
  koreanSpotHistoryRequestSchema,
  koreanSpotHistoryResultSchema,
  koreanSpotHistoryTimeRange,
  koreanSpotMarket,
  type KoreanSpotHistoryRequest,
  type KoreanSpotHistoryResult,
  type KoreanSpotHistoryOrder,
  type KoreanSpotHistoryRecord,
  type BithumbSpotHistoryDiscovery,
} from "./korean-spot-history";

// Official contracts checked 2026-09-09; no real-account validation.
// https://docs.upbit.com/kr/reference/auth
// https://docs.upbit.com/kr/reference/list-closed-orders
// https://docs.upbit.com/kr/reference/list-open-orders
// https://docs.upbit.com/kr/reference/get-order
// https://apidocs.bithumb.com/docs/인증-토큰-생성하기
// Bithumb v2 discovery checked 2026-09-22; detail remains the v1 native fill source.
// https://apidocs.bithumb.com/reference/종료-주문-목록-조회
// https://apidocs.bithumb.com/reference/주문-리스트-조회
// https://apidocs.bithumb.com/reference/개별-주문-조회
const HOSTS = {
  upbit: "https://api.upbit.com",
  bithumb: "https://api.bithumb.com",
} as const;
const MAX_REQUESTS = 18;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 3 * 1024 * 1024;
const DEADLINE_MS = 30_000;
// Application resource bound; the provider documents an opaque string, not an alphabet.
const MAX_CURSOR_LENGTH = 4096;
const text = z.string().min(1).max(256);
const identifier = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
const decimal = z
  .string()
  .max(256)
  .regex(/^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d{1,4})?$/);
const timestamp = z.string().datetime({ offset: true });
const stateSchema = z.enum(["done", "cancel", "wait", "watch"]);
const sideSchema = z.enum(["bid", "ask"]);
const messages = {
  input:
    "거래소·거래쌍·7일 이내의 완료된 조회 기간과 API 키 입력을 확인해 주세요.",
  credentials:
    "거래소 API 키의 주문 조회 권한·입력값·IP 허용 설정을 확인해 주세요.",
  range:
    "거래소 응답의 주문·거래쌍·시각을 확인하지 못했어요. 이번 조회를 중단했어요.",
  invalid:
    "거래소 주문 응답을 확인하지 못했어요. 이번 조회 결과는 반영하지 않았어요.",
  conflict:
    "같은 주문이나 체결 ID의 응답이 겹쳐 조회를 중단했어요. 잠시 뒤 다시 조회해 주세요.",
  size: "이번 조회의 주문·체결 한도를 넘었어요. 거래내역 파일로 준비해 주세요.",
  timeout:
    "30초 안에 주문 조회를 끝내지 못했어요. 잠시 뒤 직접 다시 조회해 주세요.",
  limit:
    "거래소 조회 요청이 많아 잠시 멈췄어요. 잠시 뒤 직접 다시 조회해 주세요.",
  unavailable:
    "거래소 주문 내역을 받지 못했어요. 이번 조회 결과는 반영하지 않았어요.",
} as const;
export class KoreanSpotHistoryReadError extends Error {
  constructor(
    readonly code: keyof typeof messages,
    readonly retryAt?: number,
  ) {
    super(messages[code]);
    this.name = "KoreanSpotHistoryReadError";
  }
}
export interface KoreanSpotHistoryDependencies {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  signal?: AbortSignal;
  requestBudget?: (
    exchangeSlug: "upbit" | "bithumb",
  ) => Promise<{ ok: boolean; reset?: number }>;
}
class JsonNumberToken {
  constructor(readonly source: string) {}
}
/** Exact source tokens require Node's source-aware reviver; no rounded fallback. */
export function parseKoreanSpotLosslessJson(body: string): unknown {
  let tokens = 0;
  return JSON.parse(
    body,
    (key: string, value: unknown, context?: { source?: string }) => {
      if (
        ++tokens > 30_000 ||
        ["__proto__", "constructor", "prototype"].includes(key)
      )
        throw new KoreanSpotHistoryReadError("invalid");
      if (typeof value !== "number") return value;
      if (!context?.source || context.source.length > 256)
        throw new KoreanSpotHistoryReadError("invalid");
      return new JsonNumberToken(context.source);
    },
  );
}
function object(value: unknown): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value instanceof JsonNumberToken
  )
    throw new KoreanSpotHistoryReadError("invalid");
  return value as Record<string, unknown>;
}
const exact = (value: unknown) =>
  value instanceof JsonNumberToken ? value.source : value;
function exactString(value: unknown) {
  return text.parse(exact(value));
}
function dateMs(value: unknown) {
  const date = timestamp.parse(value);
  const ms = Date.parse(date);
  if (!Number.isSafeInteger(ms) || ms < 0)
    throw new KoreanSpotHistoryReadError("range");
  return ms;
}
function validCursor(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_CURSOR_LENGTH &&
    !/[\u0000-\u001f\u007f-\u009f]/u.test(value) &&
    // WHATWG URL encoding replaces lone surrogates. Reject rather than alter a cursor.
    new URLSearchParams([["next_key", value]]).get("next_key") === value
  );
}
function validateBithumbSummary(row: Record<string, unknown>) {
  z.enum(["limit", "price", "market", "best"]).parse(row.order_type);
  for (const field of [
    "volume",
    "remaining_volume",
    "reserved_fee",
    "remaining_fee",
    "paid_fee",
    "locked",
    "executed_volume",
    "executed_funds",
  ])
    decimal.parse(row[field]);
  if (
    !(row.trades_count instanceof JsonNumberToken) ||
    !/^\d{1,12}$/.test(row.trades_count.source)
  )
    throw new KoreanSpotHistoryReadError("invalid");
  if (row.price !== undefined) decimal.parse(row.price);
}
function hasCredential(
  value: unknown,
  credentials: readonly string[],
): boolean {
  if (typeof value === "string")
    return credentials.some((credential) => value.includes(credential));
  if (value instanceof JsonNumberToken) return false;
  if (Array.isArray(value))
    return value.some((item) => hasCredential(item, credentials));
  return (
    !!value &&
    typeof value === "object" &&
    Object.entries(value).some(
      ([key, item]) =>
        credentials.some((credential) => key.includes(credential)) ||
        hasCredential(item, credentials),
    )
  );
}
const ORDER_FIELDS = [
  "uuid",
  "market",
  "side",
  "ord_type",
  "price",
  "state",
  "created_at",
  "volume",
  "remaining_volume",
  "executed_volume",
  "executed_funds",
  "reserved_fee",
  "remaining_fee",
  "paid_fee",
  "locked",
  "trades_count",
  "time_in_force",
  "smp_type",
  "stp_type",
  "prevented_volume",
  "prevented_locked",
  "cancel_type",
  "canceling_uuid",
] as const;
const FILL_FIELDS = [
  "market",
  "uuid",
  "price",
  "volume",
  "funds",
  "trend",
  "created_at",
  "side",
] as const;
function sourceFields(
  value: Record<string, unknown>,
  fields: readonly string[],
  credentials: readonly string[],
) {
  const selected: Record<string, unknown> = Object.create(null),
    jsonNumberPaths: string[] = [];
  for (const key of fields) {
    const field = value[key];
    if (field === undefined) continue;
    if (field instanceof JsonNumberToken) {
      selected[key] = field.source;
      jsonNumberPaths.push(`/${key}`);
    } else if (
      field === null ||
      typeof field === "boolean" ||
      typeof field === "string"
    )
      selected[key] = field;
    else throw new KoreanSpotHistoryReadError("invalid");
  }
  if (hasCredential(selected, credentials))
    throw new KoreanSpotHistoryReadError("invalid");
  const rawJson = JSON.stringify(selected);
  if (rawJson.length > 65_536) throw new KoreanSpotHistoryReadError("size");
  return { rawJson, jsonNumberPaths, rawStatus: "source-row" as const };
}
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new KoreanSpotHistoryReadError("timeout"));
    if (signal.aborted) {
      void promise.catch(() => undefined);
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}
function signedToken(
  input: KoreanSpotHistoryRequest,
  query: string,
  now: number,
) {
  const algorithm = input.exchangeSlug === "upbit" ? "HS512" : "HS256";
  const payload = {
    access_key: input.credentials.apiKey,
    nonce: randomUUID(),
    ...(input.exchangeSlug === "bithumb" ? { timestamp: now } : {}),
    query_hash: createHash("sha512").update(query, "utf8").digest("hex"),
    query_hash_alg: "SHA512",
  };
  const encoded = [
    Buffer.from(JSON.stringify({ alg: algorithm, typ: "JWT" })).toString(
      "base64url",
    ),
    Buffer.from(JSON.stringify(payload)).toString("base64url"),
  ].join(".");
  // Both exchanges use the raw secret. Upbit explicitly forbids base64 decoding.
  const signature = createHmac(
    algorithm === "HS512" ? "sha512" : "sha256",
    input.credentials.secret,
  )
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${signature}`;
}

/** Bounded samples of done/cancel/wait orders, followed by each sampled order's
 * detail. No cancelled fill is discarded just because its order is cancelled.
 * Upbit closed discovery is creation-time bounded; Bithumb requests a dated
 * cursor window whose timestamp basis is unspecified. Neither certifies complete fills. */
export async function readKoreanSpotHistoryRaw(
  request: unknown,
  dependencies: KoreanSpotHistoryDependencies = {},
): Promise<KoreanSpotHistoryResult> {
  const parsed = koreanSpotHistoryRequestSchema.safeParse(request);
  if (!parsed.success) throw new KoreanSpotHistoryReadError("input");
  const input = parsed.data,
    now = dependencies.now ?? Date.now;
  const range = koreanSpotHistoryTimeRange(input, now());
  if (!range) throw new KoreanSpotHistoryReadError("input");
  const market = koreanSpotMarket(input.symbol),
    requestedAt = new Date(now()).toISOString();
  const cancellation = new AbortController();
  const operation = AbortSignal.any([
    cancellation.signal,
    AbortSignal.timeout(DEADLINE_MS),
    ...(dependencies.signal ? [dependencies.signal] : []),
  ]);
  const credentials = [input.credentials.apiKey, input.credentials.secret];
  const credentialFingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        owner: input.ownerId,
        exchange: input.exchangeSlug,
        apiKey: input.credentials.apiKey,
      }),
    )
    .digest("hex");
  let requests = 0,
    totalBytes = 0;
  async function get(
    path:
      | "/v1/orders/closed"
      | "/v1/orders/open"
      | "/v1/orders"
      | "/v1/order"
      | "/v2/orders/history",
    pairs: readonly (readonly [string, string])[],
  ) {
    if (operation.aborted) throw new KoreanSpotHistoryReadError("timeout");
    const allowed =
      input.exchangeSlug === "upbit"
        ? ["/v1/orders/closed", "/v1/orders/open", "/v1/order"]
        : ["/v1/orders", "/v1/order", "/v2/orders/history"];
    if (!allowed.includes(path) || ++requests > MAX_REQUESTS)
      throw new KoreanSpotHistoryReadError("size");
    // Bithumb's v2 examples hash raw query values, then encode values for the URL.
    // Only next_key is opaque. Every other value keeps the original narrow grammar.
    const allowedKeys = [
      "market",
      "state",
      "limit",
      "order_by",
      "page",
      "start_time",
      "end_time",
      "uuid",
      "next_key",
    ];
    if (
      pairs.some(
        ([key, value]) =>
          !allowedKeys.includes(key) ||
          (key === "next_key"
            ? path !== "/v2/orders/history" ||
              !validCursor(value) ||
              hasCredential(value, credentials)
            : !/^[A-Za-z0-9_-]+$/.test(value)),
      ) ||
      new Set(pairs.map(([key]) => key)).size !== pairs.length
    ) {
      throw new KoreanSpotHistoryReadError("input");
    }
    const query = pairs.map(([key, value]) => `${key}=${value}`).join("&");
    const queryUrl = new URLSearchParams(
      pairs.map(([key, value]) => [key, value]),
    ).toString();
    const budget = await bounded(
      dependencies.requestBudget
        ? dependencies.requestBudget(input.exchangeSlug)
        : checkRateLimit(
            `exchange:korean-spot:${input.exchangeSlug}:requests`,
            getExchangeRequestRateLimit(),
          ),
      operation,
    );
    if (!budget.ok) throw new KoreanSpotHistoryReadError("limit", budget.reset);
    const signal = AbortSignal.any([operation, AbortSignal.timeout(8_000)]);
    const response = await bounded(
      (dependencies.fetch ?? globalThis.fetch)(
        `${HOSTS[input.exchangeSlug]}${path}?${queryUrl}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${signedToken(input, query, now())}`,
            Accept: "application/json",
          },
          cache: "no-store",
          redirect: "error",
          signal,
        },
      ),
      signal,
    );
    if (
      response.redirected ||
      (response.status >= 300 && response.status < 400)
    ) {
      void response.body?.cancel();
      throw new KoreanSpotHistoryReadError("unavailable");
    }
    if ([418, 429].includes(response.status)) {
      void response.body?.cancel();
      throw new KoreanSpotHistoryReadError("limit");
    }
    if ([401, 403].includes(response.status)) {
      void response.body?.cancel();
      throw new KoreanSpotHistoryReadError("credentials");
    }
    if (!response.ok) {
      void response.body?.cancel();
      throw new KoreanSpotHistoryReadError("unavailable");
    }
    const declared = response.headers.get("content-length");
    if (
      declared &&
      (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)
    ) {
      void response.body?.cancel();
      throw new KoreanSpotHistoryReadError("size");
    }
    if (!response.body) throw new KoreanSpotHistoryReadError("invalid");
    const reader = response.body.getReader(),
      chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const next = await bounded(reader.read(), signal);
        if (next.done) break;
        length += next.value.byteLength;
        totalBytes += next.value.byteLength;
        if (length > MAX_BODY_BYTES || totalBytes > MAX_TOTAL_BYTES)
          throw new KoreanSpotHistoryReadError("size");
        chunks.push(next.value);
      }
    } catch (error) {
      void reader.cancel().catch(() => undefined);
      throw error;
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const result = parseKoreanSpotLosslessJson(
      new TextDecoder("utf-8", { fatal: true }).decode(merged),
    );
    if (input.exchangeSlug === "bithumb" && hasCredential(result, credentials))
      throw new KoreanSpotHistoryReadError("invalid");
    return result;
  }
  try {
    const discovered = new Map<
      string,
      {
        states: ("done" | "cancel" | "wait")[];
        createdAt: number | null;
        side?: "bid" | "ask";
      }
    >();
    function discover(
      uuid: string,
      state: "done" | "cancel" | "wait",
      createdAt: number | null,
      side?: "bid" | "ask",
    ) {
      const previous = discovered.get(uuid);
      if (previous) {
        if (
          (previous.createdAt !== null &&
            createdAt !== null &&
            previous.createdAt !== createdAt) ||
          (previous.side && side && previous.side !== side) ||
          previous.states.includes(state)
        )
          throw new KoreanSpotHistoryReadError("conflict");
        previous.createdAt ??= createdAt;
        previous.side ??= side;
        previous.states.push(state);
      } else discovered.set(uuid, { states: [state], createdAt, side });
    }
    const orderPages: {
      state: "done" | "cancel" | "wait";
      recordsReceived: number;
      saturated: boolean;
    }[] = [];
    const closedPages: BithumbSpotHistoryDiscovery["closedPages"] = [];
    if (input.exchangeSlug === "bithumb") {
      let cursor: string | null = null;
      const cursors = new Set<string>(),
        closedIds = new Set<string>();
      for (
        let pageIndex = 1;
        pageIndex <= BITHUMB_SPOT_HISTORY_MAX_CLOSED_PAGES;
        pageIndex++
      ) {
        const pairs: [string, string][] = [
          ["market", market],
          ["start_time", String(range.startTime)],
          ["end_time", String(range.endTime)],
          ["limit", String(KOREAN_SPOT_HISTORY_PAGE_SIZE)],
          ["order_by", "desc"],
        ];
        if (cursor !== null) pairs.push(["next_key", cursor]);
        const envelope = object(await get("/v2/orders/history", pairs));
        if (!Array.isArray(envelope.data))
          throw new KoreanSpotHistoryReadError("invalid");
        if (envelope.data.length > KOREAN_SPOT_HISTORY_PAGE_SIZE)
          throw new KoreanSpotHistoryReadError("size");
        if (
          typeof envelope.has_next !== "boolean" ||
          (envelope.has_next
            ? !validCursor(envelope.next_key)
            : envelope.next_key !== null)
        )
          throw new KoreanSpotHistoryReadError("invalid");
        if (envelope.has_next) {
          const next = envelope.next_key as string;
          if (cursors.has(next))
            throw new KoreanSpotHistoryReadError("conflict");
          cursors.add(next);
          cursor = next;
        }
        for (const item of envelope.data) {
          const row = object(item);
          const uuid = identifier.parse(row.order_id);
          const state = z.enum(["done", "cancel"]).parse(row.state);
          const side = sideSchema.parse(row.side);
          if (row.market !== market)
            throw new KoreanSpotHistoryReadError("range");
          validateBithumbSummary(row);
          if (closedIds.has(uuid))
            throw new KoreanSpotHistoryReadError("conflict");
          closedIds.add(uuid);
          discover(
            uuid,
            state,
            row.created_at === undefined ? null : dateMs(row.created_at),
            side,
          );
        }
        closedPages.push({
          pageIndex,
          recordsReceived: envelope.data.length,
          hasNext: envelope.has_next,
        });
        // A short or empty page is not proof of the end; only provider metadata is.
        if (!envelope.has_next) break;
      }
    }
    for (const state of input.exchangeSlug === "upbit"
      ? KOREAN_SPOT_DISCOVERY_STATES
      : (["wait"] as const)) {
      const closed = state !== "wait";
      const path =
        input.exchangeSlug === "bithumb"
          ? "/v1/orders"
          : closed
            ? "/v1/orders/closed"
            : "/v1/orders/open";
      const pairs: [string, string][] = [
        ["market", market],
        ["state", state],
        ["limit", String(KOREAN_SPOT_HISTORY_PAGE_SIZE)],
        ["order_by", "desc"],
      ];
      if (input.exchangeSlug === "upbit" && closed)
        pairs.push(
          ["start_time", String(range.startTime)],
          ["end_time", String(range.endTime)],
        );
      else pairs.push(["page", "1"]);
      const response = await get(path, pairs);
      if (
        !Array.isArray(response) ||
        response.length > KOREAN_SPOT_HISTORY_PAGE_SIZE
      )
        throw new KoreanSpotHistoryReadError("size");
      const pageIds = new Set<string>();
      for (const item of response) {
        const row = object(item),
          uuid = identifier.parse(exact(row.uuid));
        if (row.market !== market || row.state !== state)
          throw new KoreanSpotHistoryReadError("range");
        const created = dateMs(row.created_at);
        if (
          input.exchangeSlug === "upbit" &&
          closed &&
          (created < range.startTime || created > range.endTime)
        )
          throw new KoreanSpotHistoryReadError("range");
        if (pageIds.has(uuid)) throw new KoreanSpotHistoryReadError("conflict");
        pageIds.add(uuid);
        const side =
          input.exchangeSlug === "bithumb"
            ? sideSchema.parse(row.side)
            : undefined;
        discover(uuid, state, created, side);
      }
      orderPages.push({
        state,
        recordsReceived: response.length,
        saturated: response.length === KOREAN_SPOT_HISTORY_PAGE_SIZE,
      });
    }
    const discovery =
      input.exchangeSlug === "upbit"
        ? {
            pageSize: KOREAN_SPOT_HISTORY_PAGE_SIZE,
            orderPages,
            closedTimeBasis: "order-created-at",
            openTimeBasis: "latest-order-pages",
            excludedStates: ["watch"],
            snapshots: "non-atomic",
            closedOrdersCreatedBeforeRangeExcluded: true,
          }
        : {
            strategy: "bithumb-v2-history-cursor",
            pageSize: KOREAN_SPOT_HISTORY_PAGE_SIZE,
            closedPages,
            closedStopReason: closedPages.at(-1)!.hasNext
              ? "page-limit"
              : "provider-end",
            waitPage: orderPages[0],
            closedTimeBasis: "provider-window-requested-unverified",
            openTimeBasis: "latest-order-pages",
            excludedStates: ["watch"],
            snapshots: "non-atomic",
            closedOrdersCreatedBeforeRangeExcluded: null,
          };
    if (discovered.size > KOREAN_SPOT_HISTORY_MAX_ORDERS)
      throw new KoreanSpotHistoryReadError("size");
    const records: KoreanSpotHistoryRecord[] = [],
      orders: KoreanSpotHistoryOrder[] = [];
    let recordsReceived = 0,
      recordsOutsideRange = 0;
    const bithumbFillIds = new Set<string>();
    for (const [uuid, discovery] of discovered) {
      const raw = object(await get("/v1/order", [["uuid", uuid]]));
      if (exact(raw.uuid) !== uuid || raw.market !== market)
        throw new KoreanSpotHistoryReadError("range");
      const side = sideSchema.parse(raw.side),
        observedState = stateSchema.parse(raw.state);
      const orderCreatedAt = dateMs(raw.created_at);
      if (
        (discovery.createdAt !== null &&
          orderCreatedAt !== discovery.createdAt) ||
        (discovery.side && discovery.side !== side)
      )
        throw new KoreanSpotHistoryReadError("conflict");
      const reportedTradesCount = z
        .string()
        .regex(/^\d{1,12}$/)
        .parse(exact(raw.trades_count));
      if (
        !Array.isArray(raw.trades) ||
        raw.trades.length > KOREAN_SPOT_HISTORY_MAX_FILLS ||
        recordsReceived + raw.trades.length > KOREAN_SPOT_HISTORY_MAX_FILLS
      )
        throw new KoreanSpotHistoryReadError("size");
      const recordRows: number[] = [],
        fillIds = new Set<string>();
      for (const trade of raw.trades) {
        const fill = object(trade),
          fillId = identifier.parse(exact(fill.uuid));
        if (fill.market !== market || fill.side !== side)
          throw new KoreanSpotHistoryReadError("range");
        if (fillIds.has(fillId))
          throw new KoreanSpotHistoryReadError("conflict");
        fillIds.add(fillId);
        if (input.exchangeSlug === "bithumb") {
          if (bithumbFillIds.has(fillId))
            throw new KoreanSpotHistoryReadError("conflict");
          bithumbFillIds.add(fillId);
        }
        const timestamp = dateMs(fill.created_at),
          row = recordsReceived++;
        if (timestamp < orderCreatedAt)
          throw new KoreanSpotHistoryReadError("range");
        // Validate the entire v2-selected source page before locally excluding fills.
        // Invalid outside-range rows must not turn a corrupt response into success.
        const bithumbEvidence =
          input.exchangeSlug === "bithumb"
            ? {
                price: decimal.parse(exactString(fill.price)),
                amount: decimal.parse(exactString(fill.volume)),
                cost: decimal.parse(exactString(fill.funds)),
                ...sourceFields(fill, FILL_FIELDS, credentials),
              }
            : null;
        if (timestamp < range.startTime || timestamp > range.endTime) {
          recordsOutsideRange++;
          continue;
        }
        records.push({
          row,
          id: fillId,
          orderId: uuid,
          timestamp,
          symbol: input.symbol,
          side: side === "bid" ? "buy" : "sell",
          ...(bithumbEvidence ?? {
            price: decimal.parse(exactString(fill.price)),
            amount: decimal.parse(exactString(fill.volume)),
            cost: decimal.parse(exactString(fill.funds)),
            ...sourceFields(fill, FILL_FIELDS, credentials),
          }),
          fees: [],
          feeStatus: "order-only-not-allocated",
          normalization: "source-fields-unverified",
        });
        recordRows.push(row);
      }
      orders.push({
        orderId: uuid,
        market,
        createdAt: timestamp.parse(raw.created_at),
        discoveredStates: discovery.states,
        observedState,
        reportedTradesCount,
        returnedTradesCount: raw.trades.length,
        paidFee:
          raw.paid_fee == null
            ? null
            : decimal.parse(exactString(raw.paid_fee)),
        feeCurrency: null,
        feeScope: "entire-order-not-allocated",
        recordRows,
        ...sourceFields(raw, ORDER_FIELDS, credentials),
      });
    }
    const result = koreanSpotHistoryResultSchema.parse({
      schemaVersion: 1,
      ownerId: input.ownerId,
      exchangeSlug: input.exchangeSlug,
      adapterId: `direct:${input.exchangeSlug}`,
      adapterVersion:
        input.exchangeSlug === "upbit"
          ? KOREAN_SPOT_HISTORY_VERSION
          : BITHUMB_SPOT_HISTORY_VERSION,
      credentialFingerprint,
      scope: {
        exchangeSlug: input.exchangeSlug,
        symbol: input.symbol,
        startDate: input.startDate,
        endDate: input.endDate,
      },
      requestedRange: range,
      requestedAt,
      fetchedAt: new Date(now()).toISOString(),
      status: "order-page-samples",
      coverage: "unverified",
      permissionVerification: "not-verified",
      connectorValidation: "synthetic-only",
      economicValidation: "unverified",
      taxImport: false,
      numberEncoding: "source-number-text-with-json-pointers",
      discovery,
      orders,
      recordsReceived,
      recordsOutsideRange,
      records,
    });
    if (hasCredential(result, credentials))
      throw new KoreanSpotHistoryReadError("invalid");
    if (
      new TextEncoder().encode(JSON.stringify(result)).byteLength >
      KOREAN_SPOT_HISTORY_MAX_BYTES
    )
      throw new KoreanSpotHistoryReadError("size");
    return result;
  } catch (error) {
    // Errors from fetch/JSON can carry private body or signed header material.
    if (error instanceof KoreanSpotHistoryReadError) throw error;
    throw new KoreanSpotHistoryReadError(
      operation.aborted ? "timeout" : "invalid",
    );
  } finally {
    cancellation.abort();
    input.credentials.apiKey = "";
    input.credentials.secret = "";
    credentials.fill("");
  }
}
