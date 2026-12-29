import { z } from "zod";

export const HIBT_SOURCE_HISTORY_PROVIDER = {
  id: "hibt",
  name: "Hibt",
  adapterId: "native:hibt",
  adapterVersion: "2026-09-10.1",
  origin: "https://api.hibt0.com",
  basePath: "/user-open-api",
  timePath: "/user-open-api/v1/common/systemTime",
  marketPath: "/user-open-api/v1/common/symbols",
  privatePath: "/user-open-api/v1/trade/history",
  sourceUnit: "order",
  credentials: ["apiKey", "secret"],
  timeUnit: null,
  queryTimeUnit: "milliseconds",
  queryTimeBasis: "unverified",
  historyMonths: 3,
  maxDays: 31,
  allowCurrentDay: false,
  authEligibility:
    "A regular-user Hibt API key with query permission; API keys are created in Hibt app settings. IP allowlisting may apply.",
  documentation: [
    "https://apidoc.hibt.co/hibt-openapi-en",
    "https://apidoc.hibt.co/hibt-openapi-cn",
  ],
} as const;
export const HIBT_SOURCE_HISTORY_LIMITS = {
  maxRecords: 100,
  maxSourceRecords: 10_000,
  maxRequests: 3,
  maxDays: 31,
  maxDurationMs: 30_000,
  requestTimeoutMs: 8_000,
  maxResponseBytes: 1_000_000,
  maxProviderBytes: 2_000_000,
  maxResultBytes: 2_000_000,
} as const;
export const HIBT_SOURCE_HISTORY_NOTICE =
  "Hibt 주문 원자료를 거래쌍 하나당 최대 100건 확인해요. 조회 기간은 거래소에 전달하는 조건이며 체결 발생 기간으로 확인되지 않았어요. 주문 수량과 누적 체결량은 원문대로 구분하고, 수수료와 세금 계산에는 반영하지 않아요.";
const symbol = z
  .string()
  .regex(/^[A-Z0-9]{1,20}\/[A-Z0-9]{1,20}$/)
  .refine((v) => {
    const [a, b] = v.split("/");
    return a !== b;
  });
const text = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
const credential = z
  .string()
  .min(8)
  .max(512)
  .regex(/^[\x21-\x7e]+$/);
const decimal = z
  .string()
  .max(256)
  .regex(/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/);
export const hibtSourceHistoryScopeSchema = z
  .object({
    exchangeSlug: z.literal("hibt"),
    symbol,
    startDate: z.string().date(),
    endDate: z.string().date(),
  })
  .strict();
export const hibtSourceHistoryRequestSchema = hibtSourceHistoryScopeSchema
  .extend({
    ownerId: z.string().guid(),
    credentials: z.object({ apiKey: credential, secret: credential }).strict(),
    readOnlyConfirmation: z.literal(true),
  })
  .strict();
export type HibtSourceHistoryRequest = z.infer<
  typeof hibtSourceHistoryRequestSchema
>;
export type HibtSourceHistoryScope = z.infer<
  typeof hibtSourceHistoryScopeSchema
>;
const DAY = 86_400_000,
  KST = 9 * 3_600_000;
function cutoff(now: number): number | null {
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    now > 8_640_000_000_000_000 - 100 * DAY
  )
    return null;
  const local = new Date(now + KST),
    day = local.getUTCDate();
  local.setUTCDate(1);
  local.setUTCMonth(local.getUTCMonth() - 3);
  const lastDay = new Date(
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 0),
  ).getUTCDate();
  local.setUTCDate(Math.min(day, lastDay));
  return local.getTime() - KST;
}
export function hibtSourceHistoryEarliestStartDate(
  now = Date.now(),
): string | null {
  const earliest = cutoff(now);
  if (earliest === null) return null;
  return new Date(Math.ceil((earliest + KST) / DAY) * DAY)
    .toISOString()
    .slice(0, 10);
}
export function hibtSourceHistoryTimeRange(
  scope: HibtSourceHistoryScope,
  now = Date.now(),
) {
  const earliest = cutoff(now);
  if (
    earliest === null ||
    !hibtSourceHistoryScopeSchema.strip().safeParse(scope).success
  )
    return null;
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`),
    endTime = Date.parse(`${scope.endDate}T00:00:00+09:00`) + DAY - 1;
  const today = Math.floor((now + KST) / DAY) * DAY - KST;
  if (
    !Number.isSafeInteger(startTime) ||
    !Number.isSafeInteger(endTime) ||
    startTime < earliest ||
    endTime < startTime ||
    endTime - startTime >= 31 * DAY ||
    endTime >= today
  )
    return null;
  return { startTime, endTime };
}
const rawFields = {
  rawJson: z.string().min(2).max(65_536),
  jsonNumberPaths: z.array(z.string().max(1024)).max(2048),
};
const recordSchema = z
  .object({
    sourceId: z.string().regex(/^hibt:order:[0-9a-f]{64}$/),
    sourceUnit: z.literal("order"),
    orderId: text,
    symbol,
    side: z.enum(["buy", "sell"]).nullable(),
    sideRaw: text.nullable(),
    orderTypeRaw: text.nullable(),
    statusRaw: text.nullable(),
    orderSize: decimal.nullable(),
    orderSizeCurrency: z.null(),
    orderPrice: decimal.nullable(),
    averagePrice: decimal.nullable(),
    sourceExecutedQuantity: decimal.nullable(),
    sourceTurnover: decimal.nullable(),
    sourceQuantityUnit: z.null(),
    sourceTurnoverUnit: z.null(),
    nativeBaseSymbol: text.nullable(),
    nativeCoinSymbol: text.nullable(),
    executedAmount: z.null(),
    executedCost: z.null(),
    sourceTimeRaw: text.nullable(),
    canceledTimeRaw: text.nullable(),
    createdTimeRaw: text.nullable(),
    timeBasis: z.literal("order-completed"),
    timeUnit: z.null(),
    timestamp: z.null(),
    fee: z.null(),
    feeCurrency: z.null(),
    ...rawFields,
  })
  .strict();
export type HibtSourceHistoryRecord = z.infer<typeof recordSchema>;
function rawObject(
  rawJson: string,
  paths: string[],
): Record<string, unknown> | null {
  try {
    const object: unknown = JSON.parse(rawJson);
    if (
      !object ||
      typeof object !== "object" ||
      Array.isArray(object) ||
      new Set(paths).size !== paths.length
    )
      return null;
    let count = 0;
    const safe = (value: unknown, depth: number): boolean => {
      if (++count > 4096 || depth > 12 || typeof value === "number")
        return false;
      if (Array.isArray(value))
        return value.every((item) => safe(item, depth + 1));
      if (value && typeof value === "object")
        return Object.entries(value).every(
          ([key, item]) =>
            !["__proto__", "constructor", "prototype"].includes(key) &&
            safe(item, depth + 1),
        );
      return true;
    };
    if (!safe(object, 0)) return null;
    for (const path of paths) {
      if (!path.startsWith("/")) return null;
      let value: unknown = object;
      for (const key of path
        .slice(1)
        .split("/")
        .map((v) => v.replace(/~1/g, "/").replace(/~0/g, "~"))) {
        if (!value || typeof value !== "object" || !Object.hasOwn(value, key))
          return null;
        value = (value as Record<string, unknown>)[key];
      }
      if (
        typeof value !== "string" ||
        !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)
      )
        return null;
    }
    return object as Record<string, unknown>;
  } catch {
    return null;
  }
}

export const hibtSourceHistoryResultSchema = z
  .object({
    ownerId: z.string().guid(),
    exchangeSlug: z.literal("hibt"),
    scope: hibtSourceHistoryScopeSchema,
    requestedAt: z.string().datetime(),
    fetchedAt: z.string().datetime(),
    adapterId: z.literal("native:hibt"),
    adapterVersion: z.literal("2026-09-10.1"),
    credentialFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    status: z.literal("unverified"),
    normalization: z.literal("source-fields-unverified"),
    sourceUnit: z.literal("order"),
    taxImport: z.literal(false),
    source: z
      .object({
        origin: z.literal(HIBT_SOURCE_HISTORY_PROVIDER.origin),
        method: z.literal("POST"),
        path: z.literal(HIBT_SOURCE_HISTORY_PROVIDER.privatePath),
        symbolBasis: z.literal("request-filter-and-public-market"),
        queryTimeUnit: z.literal("milliseconds"),
        queryTimeBasis: z.literal("unverified"),
        startTime: z.number().int().safe().nonnegative(),
        endTime: z.number().int().safe().nonnegative(),
        timeUnit: z.null(),
        feeCurrency: z.null(),
      })
      .strict(),
    market: z
      .object({
        nativeSymbol: symbol,
        verification: z.literal("public-spot-instrument"),
        ...rawFields,
      })
      .strict(),
    coverage: z
      .object({
        mode: z.literal("single-response"),
        upstreamLimit: z.null(),
        recordsReceived: z.number().int().min(0).max(10_000),
        recordsReturned: z.number().int().min(0).max(100),
        truncated: z.boolean(),
        hasMore: z.null(),
        complete: z.literal(false),
        timeFilter: z.literal("provider-query-only"),
        queryTimeBasis: z.literal("unverified"),
        historyMonths: z.literal(3),
        pagination: z.literal("undocumented"),
      })
      .strict(),
    records: z.array(recordSchema).max(100),
    page: z.object(rawFields).strict(),
    stats: z
      .object({
        requestsMade: z.literal(3),
        responseBytes: z.number().int().min(0).max(2_000_000),
        durationMs: z.number().int().min(0).max(30_000),
      })
      .strict(),
  })
  .strict()
  .superRefine((r, ctx) => {
    const issue = () =>
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Inconsistent Hibt source scope",
      });
    const elapsed = Date.parse(r.fetchedAt) - Date.parse(r.requestedAt);
    const range = hibtSourceHistoryTimeRange(
      r.scope,
      Date.parse(r.requestedAt),
    );
    if (
      !range ||
      range.startTime !== r.source.startTime ||
      range.endTime !== r.source.endTime ||
      elapsed < 0 ||
      elapsed > 30_000 ||
      elapsed !== r.stats.durationMs ||
      r.coverage.recordsReturned !== r.records.length ||
      r.records.length !== Math.min(r.coverage.recordsReceived, 100) ||
      r.coverage.truncated !== r.coverage.recordsReceived > 100 ||
      r.market.nativeSymbol !== r.scope.symbol ||
      new Set(r.records.map((x) => x.sourceId)).size !== r.records.length ||
      new Set(r.records.map((x) => x.orderId)).size !== r.records.length
    )
      issue();
    const market = rawObject(r.market.rawJson, r.market.jsonNumberPaths),
      page = rawObject(r.page.rawJson, r.page.jsonNumberPaths);
    if (
      !market ||
      market.symbol !== r.scope.symbol ||
      !page ||
      page.code !== "0" ||
      Object.hasOwn(page, "data")
    )
      issue();
    for (const record of r.records) {
      const raw = rawObject(record.rawJson, record.jsonNumberPaths);
      if (
        !raw ||
        record.symbol !== r.scope.symbol ||
        raw.symbol !== record.symbol
      ) {
        issue();
        continue;
      }
      for (const [source, field] of [
        ["orderId", "orderId"],
        ["direction", "sideRaw"],
        ["type", "orderTypeRaw"],
        ["status", "statusRaw"],
        ["amount", "orderSize"],
        ["price", "orderPrice"],
        ["avgPrice", "averagePrice"],
        ["tradedAmount", "sourceExecutedQuantity"],
        ["turnover", "sourceTurnover"],
        ["baseSymbol", "nativeBaseSymbol"],
        ["coinSymbol", "nativeCoinSymbol"],
        ["completedTime", "sourceTimeRaw"],
        ["canceledTime", "canceledTimeRaw"],
        ["time", "createdTimeRaw"],
      ] as const)
        if ((raw[source] ?? null) !== record[field]) issue();
      if (
        record.side !==
        (record.sideRaw === "0"
          ? "buy"
          : record.sideRaw === "1"
            ? "sell"
            : null)
      )
        issue();
    }
    if (
      new TextEncoder().encode(JSON.stringify(r)).byteLength >
      HIBT_SOURCE_HISTORY_LIMITS.maxResultBytes
    )
      issue();
  });
export type HibtSourceHistoryResult = z.infer<
  typeof hibtSourceHistoryResultSchema
>;
export type HibtSourceHistoryActionResult =
  | { ok: true; result: HibtSourceHistoryResult }
  | { ok: false; error: string; retryAt?: number };
export function hibtSourceHistoryMatchesRequest(
  r: HibtSourceHistoryResult,
  q: HibtSourceHistoryRequest,
) {
  return (
    r.ownerId === q.ownerId &&
    r.exchangeSlug === q.exchangeSlug &&
    r.scope.symbol === q.symbol &&
    r.scope.startDate === q.startDate &&
    r.scope.endDate === q.endDate
  );
}
export function hibtSourceHistoryJson(r: HibtSourceHistoryResult): string {
  return JSON.stringify(hibtSourceHistoryResultSchema.parse(r), null, 2);
}
function cell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  // Spreadsheet formulas and automatic decimal/ID conversion must not alter source values.
  const safe = /^[=+\-@\t\r\n]|^\d|^\.\d/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function hibtSourceHistoryCsv(value: HibtSourceHistoryResult): string {
  const r = hibtSourceHistoryResultSchema.parse(value);
  const rows: unknown[][] = [
    ["owner_id", r.ownerId],
    ["exchange", r.exchangeSlug],
    ["symbol", r.scope.symbol],
    ["query_start_date_kst", r.scope.startDate],
    ["query_end_date_kst", r.scope.endDate],
    ["source_unit", "order"],
    ["query_time_basis", "unverified"],
    ["tax_import", "false"],
    ["coverage", JSON.stringify(r.coverage)],
    ["notice", HIBT_SOURCE_HISTORY_NOTICE],
    [],
    [
      "source_id",
      "order_id",
      "side_raw",
      "order_type_raw",
      "status_raw",
      "order_size",
      "order_size_currency",
      "order_price",
      "average_price",
      "source_executed_quantity",
      "source_turnover",
      "quantity_unit",
      "turnover_unit",
      "native_base_symbol",
      "native_coin_symbol",
      "completed_time_raw",
      "canceled_time_raw",
      "created_time_raw",
      "time_unit",
      "fee",
      "fee_currency",
      "raw_json",
      "json_number_paths",
    ],
    ...r.records.map((x) => [
      x.sourceId,
      x.orderId,
      x.sideRaw,
      x.orderTypeRaw,
      x.statusRaw,
      x.orderSize,
      null,
      x.orderPrice,
      x.averagePrice,
      x.sourceExecutedQuantity,
      x.sourceTurnover,
      null,
      null,
      x.nativeBaseSymbol,
      x.nativeCoinSymbol,
      x.sourceTimeRaw,
      x.canceledTimeRaw,
      x.createdTimeRaw,
      null,
      null,
      null,
      x.rawJson,
      JSON.stringify(x.jsonNumberPaths),
    ]),
  ];
  return rows.map((row) => row.map(cell).join(",")).join("\r\n");
}
