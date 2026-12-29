import { z } from "zod";

export const COINW_SOURCE_HISTORY_PROVIDER = {
  id: "coinw",
  name: "CoinW",
  adapterId: "native:coinw",
  adapterVersion: "2026-09-10.1",
  origin: "https://api.coinw.com",
  publicPath: "/api/v1/public?command=returnSymbol",
  privatePath: "/api/v1/private",
  command: "getUserTrades",
  sourceUnit: "order",
  credentials: ["apiKey", "secret"],
  timeUnit: null,
  retentionDays: null,
  documentation: [
    "https://www.coinw.com/api-doc/en/common/certify-code-spot",
    "https://www.coinw.com/api-doc/en/spot-trading/check/get-historical-orders",
    "https://www.coinw.com/api-doc/en/spot-trading/market/get-trading-pair-information",
  ],
} as const;
export const COINW_SOURCE_HISTORY_LIMITS = {
  maxRecords: 100,
  maxRequests: 2,
  maxDurationMs: 30_000,
  requestTimeoutMs: 10_000,
  maxResponseBytes: 1_000_000,
  maxResultBytes: 2_000_000,
} as const;
export const COINW_SOURCE_HISTORY_NOTICE =
  "CoinW 완료 주문을 거래쌍 하나당 최대 100건 확인해요. 주문 수량은 실제 체결 수량과 구분해요. 원문 시각의 단위와 수수료 통화는 확인되지 않아 날짜별 조회와 세금 계산에는 반영하지 않아요. 시장가 주문도 LIMIT로 표시될 수 있어요.";
const symbol = z
  .string()
  .regex(/^[A-Z0-9]{1,20}\/[A-Z0-9]{1,20}$/)
  .refine((value) => {
    const [base, quote] = value.split("/");
    return base !== quote;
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
export const coinwSourceHistoryScopeSchema = z
  .object({ exchangeSlug: z.literal("coinw"), symbol })
  .strict();
export const coinwSourceHistoryRequestSchema = coinwSourceHistoryScopeSchema
  .extend({
    ownerId: z.string().guid(),
    credentials: z.object({ apiKey: credential, secret: credential }).strict(),
    readOnlyConfirmation: z.literal(true),
  })
  .strict();
export type CoinwSourceHistoryRequest = z.infer<
  typeof coinwSourceHistoryRequestSchema
>;
const rawFields = {
  rawJson: z.string().min(2).max(65_536),
  jsonNumberPaths: z.array(z.string().max(1024)).max(2048),
};
const recordSchema = z
  .object({
    sourceId: z.string().regex(/^coinw:order:[0-9a-f]{64}$/),
    sourceUnit: z.literal("order"),
    orderId: text,
    tradeId: text.nullable(),
    symbol,
    side: z.enum(["buy", "sell"]).nullable(),
    sideRaw: text.nullable(),
    orderTypeRaw: text.nullable(),
    orderSize: decimal.nullable(),
    orderSizeCurrency: text,
    orderPrice: decimal.nullable(),
    orderPriceCurrency: text,
    executedAmount: z.null(),
    executedCost: z.null(),
    sourceTimeRaw: text.nullable(),
    timeUnit: z.null(),
    timeBasis: z.literal("unverified"),
    timestamp: z.null(),
    fee: decimal.nullable(),
    feeCurrency: z.null(),
    ...rawFields,
  })
  .strict();
export type CoinwSourceHistoryRecord = z.infer<typeof recordSchema>;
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
export const coinwSourceHistoryResultSchema = z
  .object({
    ownerId: z.string().guid(),
    exchangeSlug: z.literal("coinw"),
    scope: coinwSourceHistoryScopeSchema,
    requestedAt: z.string().datetime(),
    fetchedAt: z.string().datetime(),
    adapterId: z.literal("native:coinw"),
    adapterVersion: z.literal("2026-09-10.1"),
    credentialFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    status: z.literal("unverified"),
    normalization: z.literal("source-fields-unverified"),
    sourceUnit: z.literal("order"),
    taxImport: z.literal(false),
    source: z
      .object({
        origin: z.literal(COINW_SOURCE_HISTORY_PROVIDER.origin),
        method: z.literal("POST"),
        path: z.literal("/api/v1/private"),
        command: z.literal("getUserTrades"),
        symbolBasis: z.literal("request-filter-and-public-market"),
        timeUnit: z.null(),
        feeCurrency: z.null(),
        orderTypeReliable: z.literal(false),
      })
      .strict(),
    market: z
      .object({
        nativeSymbol: text,
        base: text,
        quote: text,
        state: text.nullable(),
        verification: z.literal("public-spot-instrument"),
        ...rawFields,
      })
      .strict(),
    coverage: z
      .object({
        mode: z.literal("single-page"),
        requestedLimit: z.literal(100),
        recordsReceived: z.number().int().min(0).max(100),
        recordsReturned: z.number().int().min(0).max(100),
        atLimit: z.boolean(),
        hasMore: z.null(),
        complete: z.literal(false),
        timeFilter: z.literal("not-applied"),
        timeUnit: z.literal("unverified"),
        retentionDays: z.null(),
      })
      .strict(),
    records: z.array(recordSchema).max(100),
    page: z.object(rawFields).strict(),
    stats: z
      .object({
        requestsMade: z.literal(2),
        responseBytes: z.number().int().min(0).max(2_000_000),
        durationMs: z.number().int().min(0).max(30_000),
      })
      .strict(),
  })
  .strict()
  .superRefine((result, ctx) => {
    const issue = () =>
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Inconsistent CoinW source scope",
      });
    const [base, quote] = result.scope.symbol.split("/");
    const elapsed =
      Date.parse(result.fetchedAt) - Date.parse(result.requestedAt);
    if (
      result.scope.exchangeSlug !== result.exchangeSlug ||
      elapsed < 0 ||
      elapsed > 30_000 ||
      elapsed !== result.stats.durationMs ||
      result.market.nativeSymbol !== `${base}_${quote}` ||
      result.market.base !== base ||
      result.market.quote !== quote ||
      result.coverage.recordsReceived !== result.records.length ||
      result.coverage.recordsReturned !== result.records.length ||
      result.coverage.atLimit !== (result.records.length === 100) ||
      new Set(result.records.map((r) => r.sourceId)).size !==
        result.records.length
    )
      issue();
    const market = rawObject(
      result.market.rawJson,
      result.market.jsonNumberPaths,
    );
    if (
      !market ||
      market.currencyPair !== result.market.nativeSymbol ||
      market.currencyBase !== base ||
      market.currencyQuote !== quote ||
      (market.state ?? null) !== result.market.state ||
      !rawObject(result.page.rawJson, result.page.jsonNumberPaths)
    )
      issue();
    for (const record of result.records) {
      const raw = rawObject(record.rawJson, record.jsonNumberPaths);
      if (
        !raw ||
        record.symbol !== result.scope.symbol ||
        record.orderSizeCurrency !== base ||
        record.orderPriceCurrency !== quote
      ) {
        issue();
        continue;
      }
      for (const [source, field] of [
        ["orderId", "orderId"],
        ["tradeId", "tradeId"],
        ["size", "orderSize"],
        ["price", "orderPrice"],
        ["fee", "fee"],
        ["time", "sourceTimeRaw"],
        ["side", "sideRaw"],
        ["orderType", "orderTypeRaw"],
      ] as const)
        if ((raw[source] ?? null) !== record[field]) issue();
      const side = record.sideRaw?.toUpperCase();
      if (
        record.side !==
        (side === "BUY" ? "buy" : side === "SELL" ? "sell" : null)
      )
        issue();
      for (const key of ["symbol", "currencyPair"])
        if (raw[key] !== undefined && raw[key] !== result.market.nativeSymbol)
          issue();
    }
    if (
      new TextEncoder().encode(JSON.stringify(result)).byteLength >
      COINW_SOURCE_HISTORY_LIMITS.maxResultBytes
    )
      issue();
  });
export type CoinwSourceHistoryResult = z.infer<
  typeof coinwSourceHistoryResultSchema
>;
export type CoinwSourceHistoryActionResult =
  | { ok: true; result: CoinwSourceHistoryResult }
  | { ok: false; error: string; retryAt?: number };
export function coinwSourceHistoryMatchesRequest(
  result: CoinwSourceHistoryResult,
  request: CoinwSourceHistoryRequest,
) {
  return (
    result.ownerId === request.ownerId &&
    result.exchangeSlug === request.exchangeSlug &&
    result.scope.symbol === request.symbol
  );
}
export function coinwSourceHistoryJson(
  result: CoinwSourceHistoryResult,
): string {
  return JSON.stringify(coinwSourceHistoryResultSchema.parse(result), null, 2);
}
function cell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  // Spreadsheet formulas and automatic decimal/ID conversion must not alter source values.
  const safe = /^[=+\-@\t\r\n]|^\d|^\.\d/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}
export function coinwSourceHistoryCsv(raw: CoinwSourceHistoryResult): string {
  const r = coinwSourceHistoryResultSchema.parse(raw);
  const rows: unknown[][] = [
    ["owner_id", r.ownerId],
    ["exchange", r.exchangeSlug],
    ["symbol", r.scope.symbol],
    ["source_unit", r.sourceUnit],
    ["tax_import", "false"],
    ["coverage", JSON.stringify(r.coverage)],
    ["notice", COINW_SOURCE_HISTORY_NOTICE],
    [],
    [
      "source_id",
      "order_id",
      "trade_id",
      "side_raw",
      "order_size",
      "order_size_currency",
      "executed_amount",
      "order_price",
      "order_price_currency",
      "source_time_raw",
      "time_unit",
      "fee",
      "fee_currency",
      "raw_json",
      "json_number_paths",
    ],
    ...r.records.map((x) => [
      x.sourceId,
      x.orderId,
      x.tradeId,
      x.sideRaw,
      x.orderSize,
      x.orderSizeCurrency,
      null,
      x.orderPrice,
      x.orderPriceCurrency,
      x.sourceTimeRaw,
      null,
      x.fee,
      null,
      x.rawJson,
      JSON.stringify(x.jsonNumberPaths),
    ]),
  ];
  return rows.map((row) => row.map(cell).join(",")).join("\r\n");
}
