import { z } from "zod";

export const KOREAN_SPOT_HISTORY_VERSION = "2026-09-09.1";
export const BITHUMB_SPOT_HISTORY_VERSION = "2026-09-22.1";
export const BITHUMB_SPOT_HISTORY_MAX_CLOSED_PAGES = 2;
export const KOREAN_SPOT_HISTORY_MAX_DAYS = 7;
export const KOREAN_SPOT_HISTORY_PAGE_SIZE = 5;
export const KOREAN_SPOT_HISTORY_MAX_ORDERS = 15;
export const KOREAN_SPOT_HISTORY_MAX_FILLS = 100;
export const KOREAN_SPOT_HISTORY_MAX_BYTES = 2 * 1024 * 1024;
export const KOREAN_SPOT_EXCHANGES = ["upbit", "bithumb"] as const;
export const KOREAN_SPOT_DISCOVERY_STATES = ["done", "cancel", "wait"] as const;
const DAY = 86_400_000;
const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
const decimal = z
  .string()
  .max(256)
  .regex(/^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d{1,4})?$/);
const count = z.string().regex(/^\d{1,12}$/);
const date = z.string().datetime({ offset: true });
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const state = z.enum(["done", "cancel", "wait", "watch"]);

export const koreanSpotHistoryScopeSchema = z
  .object({
    exchangeSlug: z.enum(KOREAN_SPOT_EXCHANGES),
    symbol: z.string().regex(/^[A-Z0-9]{1,24}\/[A-Z0-9]{1,24}$/),
    startDate: z.string().date(),
    endDate: z.string().date(),
  })
  .strict();
export const koreanSpotHistoryRequestSchema = koreanSpotHistoryScopeSchema
  .extend({
    ownerId: z.string().guid(),
    credentials: z
      .object({
        apiKey: z
          .string()
          .min(8)
          .max(256)
          .regex(/^[A-Za-z0-9_-]+$/),
        secret: z
          .string()
          .min(8)
          .max(256)
          .regex(/^[A-Za-z0-9_+/=-]+$/),
      })
      .strict(),
    readOnlyConfirmation: z.literal(true),
  })
  .strict();
export type KoreanSpotHistoryScope = z.infer<
  typeof koreanSpotHistoryScopeSchema
>;
export type KoreanSpotHistoryRequest = z.infer<
  typeof koreanSpotHistoryRequestSchema
>;
export function koreanSpotHistoryTimeRange(
  scope: KoreanSpotHistoryScope,
  now = Date.now(),
) {
  if (
    !koreanSpotHistoryScopeSchema.strip().safeParse(scope).success ||
    !Number.isSafeInteger(now)
  )
    return null;
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const endTime = Date.parse(`${scope.endDate}T00:00:00+09:00`) + DAY - 1;
  if (
    !Number.isSafeInteger(startTime) ||
    !Number.isSafeInteger(endTime) ||
    startTime < 0 ||
    endTime < startTime ||
    endTime - startTime >= KOREAN_SPOT_HISTORY_MAX_DAYS * DAY ||
    endTime >= now
  )
    return null;
  return { startTime, endTime };
}
export function koreanSpotMarket(symbol: string) {
  const [base, quote] = symbol.split("/");
  return `${quote}-${base}`;
}

const source = {
  rawJson: z.string().min(2).max(65_536),
  jsonNumberPaths: z.array(z.string().max(256)).max(128),
  rawStatus: z.literal("source-row"),
};
export const koreanSpotHistoryRecordSchema = z
  .object({
    row: z
      .number()
      .int()
      .min(0)
      .max(KOREAN_SPOT_HISTORY_MAX_FILLS - 1),
    id,
    orderId: id,
    timestamp: z.number().int().safe().nonnegative(),
    symbol: z.string().max(64),
    side: z.enum(["buy", "sell"]),
    price: decimal,
    amount: decimal,
    cost: decimal,
    // No per-fill fee exists in either official trade schema. An empty list
    // means unavailable, never zero. paid_fee stays on its containing order.
    fees: z.tuple([]),
    feeStatus: z.literal("order-only-not-allocated"),
    normalization: z.literal("source-fields-unverified"),
    ...source,
  })
  .strict();
export type KoreanSpotHistoryRecord = z.infer<
  typeof koreanSpotHistoryRecordSchema
>;
export const koreanSpotHistoryOrderSchema = z
  .object({
    orderId: id,
    market: z.string().max(64),
    createdAt: date,
    discoveredStates: z
      .array(z.enum(KOREAN_SPOT_DISCOVERY_STATES))
      .min(1)
      .max(3),
    observedState: state,
    reportedTradesCount: count,
    returnedTradesCount: z
      .number()
      .int()
      .min(0)
      .max(KOREAN_SPOT_HISTORY_MAX_FILLS),
    paidFee: decimal.nullable(),
    feeCurrency: z.null(),
    feeScope: z.literal("entire-order-not-allocated"),
    recordRows: z
      .array(
        z
          .number()
          .int()
          .min(0)
          .max(KOREAN_SPOT_HISTORY_MAX_FILLS - 1),
      )
      .max(KOREAN_SPOT_HISTORY_MAX_FILLS),
    // This selects original order fields; trades are exported separately.
    ...source,
  })
  .strict();
export type KoreanSpotHistoryOrder = z.infer<
  typeof koreanSpotHistoryOrderSchema
>;
const page = z
  .object({
    state: z.enum(KOREAN_SPOT_DISCOVERY_STATES),
    recordsReceived: z.number().int().min(0).max(KOREAN_SPOT_HISTORY_PAGE_SIZE),
    saturated: z.boolean(),
  })
  .strict();
const discoveryCommon = {
  pageSize: z.literal(KOREAN_SPOT_HISTORY_PAGE_SIZE),
  openTimeBasis: z.literal("latest-order-pages"),
  excludedStates: z.tuple([z.literal("watch")]),
  snapshots: z.literal("non-atomic"),
};
const upbitDiscovery = z
  .object({
    ...discoveryCommon,
    orderPages: z.tuple([page, page, page]),
    closedTimeBasis: z.literal("order-created-at"),
    closedOrdersCreatedBeforeRangeExcluded: z.literal(true),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.orderPages.some(
        (p, i) =>
          p.state !== KOREAN_SPOT_DISCOVERY_STATES[i] ||
          p.saturated !== (p.recordsReceived === KOREAN_SPOT_HISTORY_PAGE_SIZE),
      )
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Invalid Upbit discovery pages.",
      });
    }
  });
const bithumbDiscovery = z
  .object({
    ...discoveryCommon,
    strategy: z.literal("bithumb-v2-history-cursor"),
    closedPages: z
      .array(
        z
          .object({
            pageIndex: z
              .number()
              .int()
              .min(1)
              .max(BITHUMB_SPOT_HISTORY_MAX_CLOSED_PAGES),
            recordsReceived: z
              .number()
              .int()
              .min(0)
              .max(KOREAN_SPOT_HISTORY_PAGE_SIZE),
            hasNext: z.boolean(),
          })
          .strict(),
      )
      .min(1)
      .max(BITHUMB_SPOT_HISTORY_MAX_CLOSED_PAGES),
    closedStopReason: z.enum(["provider-end", "page-limit"]),
    waitPage: page.extend({ state: z.literal("wait") }),
    // The provider documents the window but not which order timestamp it indexes.
    closedTimeBasis: z.literal("provider-window-requested-unverified"),
    closedOrdersCreatedBeforeRangeExcluded: z.null(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const last = value.closedPages.at(-1);
    if (!last) return; // min(1) already reports an issue; refinements can see dirty arrays.
    if (
      value.closedPages.some(
        (p, i) =>
          p.pageIndex !== i + 1 ||
          (i < value.closedPages.length - 1 && !p.hasNext),
      ) ||
      value.waitPage.saturated !==
        (value.waitPage.recordsReceived === KOREAN_SPOT_HISTORY_PAGE_SIZE) ||
      (last.hasNext
        ? value.closedStopReason !== "page-limit" ||
          value.closedPages.length !== BITHUMB_SPOT_HISTORY_MAX_CLOSED_PAGES
        : value.closedStopReason !== "provider-end")
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Invalid Bithumb discovery pages.",
      });
    }
  });
export type BithumbSpotHistoryDiscovery = z.infer<typeof bithumbDiscovery>;
export const koreanSpotHistoryResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    ownerId: z.string().guid(),
    exchangeSlug: z.enum(KOREAN_SPOT_EXCHANGES),
    adapterId: z.enum(["direct:upbit", "direct:bithumb"]),
    adapterVersion: z.enum([
      KOREAN_SPOT_HISTORY_VERSION,
      BITHUMB_SPOT_HISTORY_VERSION,
    ]),
    credentialFingerprint: hash,
    scope: koreanSpotHistoryScopeSchema,
    requestedRange: z
      .object({
        startTime: z.number().int().safe(),
        endTime: z.number().int().safe(),
      })
      .strict(),
    requestedAt: z.string().datetime(),
    fetchedAt: z.string().datetime(),
    status: z.literal("order-page-samples"),
    coverage: z.literal("unverified"),
    permissionVerification: z.literal("not-verified"),
    connectorValidation: z.literal("synthetic-only"),
    economicValidation: z.literal("unverified"),
    taxImport: z.literal(false),
    numberEncoding: z.literal("source-number-text-with-json-pointers"),
    discovery: z.union([upbitDiscovery, bithumbDiscovery]),
    orders: z
      .array(koreanSpotHistoryOrderSchema)
      .max(KOREAN_SPOT_HISTORY_MAX_ORDERS),
    recordsReceived: z.number().int().min(0).max(KOREAN_SPOT_HISTORY_MAX_FILLS),
    recordsOutsideRange: z
      .number()
      .int()
      .min(0)
      .max(KOREAN_SPOT_HISTORY_MAX_FILLS),
    records: z
      .array(koreanSpotHistoryRecordSchema)
      .max(KOREAN_SPOT_HISTORY_MAX_FILLS),
  })
  .strict()
  .superRefine((value, ctx) => {
    const range = koreanSpotHistoryTimeRange(
      value.scope,
      Date.parse(value.requestedAt),
    );
    const rowNumbers = value.records.map((row) => row.row);
    const orderIds = value.orders.map((order) => order.orderId);
    const linkedRows = value.orders.flatMap((order) => order.recordRows);
    if (
      !range ||
      range.startTime !== value.requestedRange.startTime ||
      range.endTime !== value.requestedRange.endTime ||
      value.scope.exchangeSlug !== value.exchangeSlug ||
      value.adapterId !== `direct:${value.exchangeSlug}` ||
      Date.parse(value.fetchedAt) < Date.parse(value.requestedAt) ||
      (value.exchangeSlug === "upbit"
        ? value.adapterVersion !== KOREAN_SPOT_HISTORY_VERSION ||
          value.discovery.closedTimeBasis !== "order-created-at"
        : value.adapterVersion !== BITHUMB_SPOT_HISTORY_VERSION ||
          value.discovery.closedTimeBasis !==
            "provider-window-requested-unverified") ||
      value.records.length + value.recordsOutsideRange !==
        value.recordsReceived ||
      value.orders.reduce((n, order) => n + order.returnedTradesCount, 0) !==
        value.recordsReceived ||
      new Set(orderIds).size !== orderIds.length ||
      (value.exchangeSlug === "bithumb" &&
        new Set(value.records.map((r) => r.id)).size !==
          value.records.length) ||
      new Set(rowNumbers).size !== rowNumbers.length ||
      linkedRows.length !== rowNumbers.length ||
      new Set(linkedRows).size !== rowNumbers.length ||
      value.records.some(
        (r) =>
          !linkedRows.includes(r.row) ||
          r.symbol !== value.scope.symbol ||
          r.timestamp < range.startTime ||
          r.timestamp > range.endTime ||
          !value.orders.some(
            (order) =>
              order.orderId === r.orderId && order.recordRows.includes(r.row),
          ),
      ) ||
      value.orders.some(
        (order) =>
          order.market !== koreanSpotMarket(value.scope.symbol) ||
          new Set(order.discoveredStates).size !==
            order.discoveredStates.length,
      )
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Invalid order evidence scope.",
      });
    }
  });
export type KoreanSpotHistoryResult = z.infer<
  typeof koreanSpotHistoryResultSchema
>;
export type KoreanSpotHistoryActionResult =
  | { ok: true; result: KoreanSpotHistoryResult }
  | { ok: false; error: string; retryAt?: number };

export const KOREAN_SPOT_HISTORY_LIMITATIONS = {
  upbit:
    "완료·취소 주문은 선택한 7일 이내에 생성된 주문에서 조회해요. 이전에 생성된 종료 주문의 체결과 대기 주문 첫 페이지 밖의 체결은 빠질 수 있어요.",
  bithumb:
    "선택 기간을 요청해 완료·취소 주문을 5개씩 최대 2페이지, 최신 대기 주문을 5개까지 읽어요. 주문 조회에 적용되는 시각 기준은 확인되지 않았고, 조회한 주문 밖의 체결은 빠질 수 있어요.",
  fees: "체결별 수수료는 제공되지 않아요. 주문 전체 수수료를 주문 자료에 한 번만 보관하고 체결에 나누어 넣지 않아요.",
} as const;
export function koreanSpotHistoryJson(result: KoreanSpotHistoryResult) {
  return JSON.stringify(koreanSpotHistoryResultSchema.parse(result), null, 2);
}
function cell(value: unknown) {
  const text = value == null ? "" : String(value);
  const protectedText =
    /^\s*[=+@-]/.test(text) ||
    /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text);
  return `"${(protectedText ? `'${text}` : text).replace(/"/g, '""')}"`;
}
export function koreanSpotHistoryCsv(result: KoreanSpotHistoryResult) {
  const value = koreanSpotHistoryResultSchema.parse(result);
  const metadata: unknown[][] = [
    ["exchange", value.exchangeSlug],
    ["symbol", value.scope.symbol],
    ["start_date_kst", value.scope.startDate],
    ["end_date_kst", value.scope.endDate],
    ["status", value.status],
    ["coverage", value.coverage],
    ["permissions", value.permissionVerification],
    ["validation", value.connectorValidation],
    ["tax_import", "false"],
    ["credential_fingerprint", value.credentialFingerprint],
    ["closed_time_basis", value.discovery.closedTimeBasis],
    ["open_time_basis", value.discovery.openTimeBasis],
    ["discovery", JSON.stringify(value.discovery)],
    ["discovery_notice", KOREAN_SPOT_HISTORY_LIMITATIONS[value.exchangeSlug]],
    ["fee_notice", KOREAN_SPOT_HISTORY_LIMITATIONS.fees],
    [
      "snapshot_notice",
      "Order lists/details were read at different times. Watch orders and undiscovered pages are excluded.",
    ],
    [
      "spreadsheet_notice",
      "Numeric and formula-looking cells have one leading apostrophe. JSON is the lossless machine-readable export.",
    ],
  ];
  const headers = [
    "kind",
    "row",
    "orderId",
    "tradeId",
    "timestamp",
    "symbol",
    "side",
    "price",
    "amount",
    "cost",
    "paidFeeOrderTotal",
    "rawJson",
    "jsonNumberPaths",
  ];
  const orderRows = value.orders.map((order) => [
    "order",
    "",
    order.orderId,
    "",
    order.createdAt,
    order.market,
    "",
    "",
    "",
    "",
    order.paidFee,
    order.rawJson,
    JSON.stringify(order.jsonNumberPaths),
  ]);
  const tradeRows = value.records.map((r) => [
    "fill",
    r.row,
    r.orderId,
    r.id,
    r.timestamp,
    r.symbol,
    r.side,
    r.price,
    r.amount,
    r.cost,
    "",
    r.rawJson,
    JSON.stringify(r.jsonNumberPaths),
  ]);
  return (
    "\uFEFF" +
    [...metadata, [], headers, ...orderRows, ...tradeRows]
      .map((row) => row.map(cell).join(","))
      .join("\r\n")
  );
}
