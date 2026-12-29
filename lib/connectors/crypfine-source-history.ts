import { z } from "zod";
export const CRYPFINE_SOURCE_VERSION = "2026-09-16.1";
export const CRYPFINE_SOURCE_PROVIDER = {
  origin: "https://openapi.crypfine.com",
  path: "/backend/exchange/spot/api/v1/spot/closed_order_list",
  signedPath: "/api/v1/spot/closed_order_list",
  authentication:
    "https://www.crypfine.com/openapi-docs/spot/general_info/signature_method/",
  documentation:
    "https://www.crypfine.com/openapi-docs/spot/private/closed_order_list/",
  baseEndpoint:
    "https://www.crypfine.com/openapi-docs/spot/general_info/base_endpoint/",
} as const;
export const CRYPFINE_SOURCE_LIMITS = {
  records: 20,
  requests: 1,
  responseBytes: 1_000_000,
  resultBytes: 2_000_000,
  durationMs: 30_000,
} as const;
export const CRYPFINE_SOURCE_FIELDS = [
  "order_id",
  "base_asset",
  "quote_asset",
  "direction",
  "quantity",
  "filled_quantity",
  "amount",
  "filled_amount",
  "average_price",
  "status",
  "order_time",
  "fee",
  "taker_fee_rate",
  "maker_fee_rate",
  "trade_pair_name",
  "price",
  "order_type",
] as const;
export const CRYPFINE_SOURCE_NOTICE =
  "CrypFine 거래쌍 하나의 종료 주문을 최대 20건 조회해요. 이전 주문 기준 ID로 다음 구간을 직접 조회할 수 있으며 전체 이력은 아니에요. 주문 수량·누적 체결량과 수수료·수수료율을 구분하고 세금 장부에는 반영하지 않아요.";
const currency = z.string().regex(/^[A-Z0-9]{1,20}$/),
  symbol = z
    .string()
    .regex(/^[A-Z0-9]{1,20}\/[A-Z0-9]{1,20}$/)
    .refine((v) => v.split("/")[0] !== v.split("/")[1]);
const id = z.string().regex(/^(?:0|[1-9]\d{0,127})$/),
  scalar = z
    .string()
    .max(256)
    .regex(/^[^\u0000-\u001f\u007f]*$/)
    .nullable();
const decimal = z
  .string()
  .max(256)
  .regex(/^(?:|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?)$/)
  .nullable();
const credential = z
  .string()
  .min(8)
  .max(512)
  .regex(/^[\x21-\x7e]+$/);
export const crypfineSourceHistoryRequestSchema = z
  .object({
    ownerId: z.string().guid(),
    exchangeSlug: z.literal("crypfine"),
    symbol,
    nextOrderId: id.nullable(),
    credentials: z.object({ apiKey: credential, secret: credential }).strict(),
    readOnlyConfirmation: z.literal(true),
  })
  .strict()
  .superRefine((q, c) => {
    if (
      [q.symbol, q.nextOrderId ?? ""].some((v) =>
        [q.credentials.apiKey, q.credentials.secret].some((s) => v.includes(s)),
      )
    )
      c.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Scope contains credentials",
      });
  });
export type CrypfineSourceHistoryRequest = z.infer<
  typeof crypfineSourceHistoryRequestSchema
>;
export const crypfineSourceHistoryRecordSchema = z
  .object({
    row: z.number().int().min(0).max(19),
    sourceId: z.string().max(340),
    sourcePointer: z.string().regex(/^\/data\/(?:[0-9]|1[0-9])$/),
    sourceUnit: z.literal("order"),
    orderId: id,
    symbol,
    baseSymbol: currency,
    quoteSymbol: currency,
    sideRaw: scalar,
    side: z.enum(["buy", "sell"]).nullable(),
    statusRaw: scalar,
    orderTypeRaw: scalar,
    orderAmount: decimal,
    orderCost: decimal,
    orderPrice: decimal,
    filledAmount: decimal,
    filledCost: decimal,
    averagePrice: decimal,
    fee: decimal,
    feeCurrency: z.null(),
    makerFeeRate: decimal,
    takerFeeRate: decimal,
    sourceTimeRaw: scalar,
    timestamp: z.null(),
    timeBasis: z.literal("order-time-not-execution"),
    sourceAmountUnits: z.literal("unverified"),
    rawJson: z.string().min(2).max(16_384),
    jsonNumberPaths: z.array(z.string().max(64)).max(32),
    missingFields: z
      .array(z.enum(CRYPFINE_SOURCE_FIELDS))
      .max(CRYPFINE_SOURCE_FIELDS.length),
    omittedFieldCount: z.number().int().min(0).max(1000),
  })
  .strict()
  .superRefine((r, c) => {
    const bad = () =>
      c.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Inconsistent Crypfine order",
      });
    let raw: Record<string, string | null>;
    try {
      raw = JSON.parse(r.rawJson);
    } catch {
      bad();
      return;
    }
    if (
      !raw ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      Object.entries(raw).some(
        ([k, v]) =>
          !(CRYPFINE_SOURCE_FIELDS as readonly string[]).includes(k) ||
          !scalar.safeParse(v).success,
      )
    ) {
      bad();
      return;
    }
    const fields = {
      order_id: r.orderId,
      base_asset: r.baseSymbol,
      quote_asset: r.quoteSymbol,
      direction: r.sideRaw,
      quantity: r.orderAmount,
      filled_quantity: r.filledAmount,
      amount: r.orderCost,
      filled_amount: r.filledCost,
      average_price: r.averagePrice,
      status: r.statusRaw,
      order_time: r.sourceTimeRaw,
      fee: r.fee,
      taker_fee_rate: r.takerFeeRate,
      maker_fee_rate: r.makerFeeRate,
      trade_pair_name: r.symbol,
      price: r.orderPrice,
      order_type: r.orderTypeRaw,
    };
    if (
      Object.entries(fields).some(([k, v]) => v !== (raw[k] ?? null)) ||
      r.symbol !== r.baseSymbol + "/" + r.quoteSymbol ||
      r.sourcePointer !== "/data/" + r.row ||
      r.side !==
        (r.sideRaw === "buy" || r.sideRaw === "sell" ? r.sideRaw : null) ||
      JSON.stringify(r.missingFields) !==
        JSON.stringify(
          CRYPFINE_SOURCE_FIELDS.filter((k) => !Object.hasOwn(raw, k)),
        ) ||
      new Set(r.jsonNumberPaths).size !== r.jsonNumberPaths.length ||
      r.jsonNumberPaths.some(
        (p) =>
          !p.startsWith("/") ||
          typeof raw[p.slice(1)] !== "string" ||
          !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(
            raw[p.slice(1)]!,
          ),
      )
    )
      bad();
  });
export type CrypfineSourceHistoryRecord = z.infer<
  typeof crypfineSourceHistoryRecordSchema
>;
export const crypfineSourceHistoryResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    adapterVersion: z.literal(CRYPFINE_SOURCE_VERSION),
    adapterId: z.literal("native:crypfine"),
    ownerId: z.string().guid(),
    exchangeSlug: z.literal("crypfine"),
    credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    scope: z
      .object({
        exchangeSlug: z.literal("crypfine"),
        symbol,
        nextOrderId: id.nullable(),
        limit: z.literal(20),
      })
      .strict(),
    requestedAt: z.string().datetime(),
    fetchedAt: z.string().datetime(),
    source: z
      .object({
        origin: z.literal(CRYPFINE_SOURCE_PROVIDER.origin),
        path: z.literal(CRYPFINE_SOURCE_PROVIDER.path),
        signedPath: z.literal(CRYPFINE_SOURCE_PROVIDER.signedPath),
        authentication: z.literal(CRYPFINE_SOURCE_PROVIDER.authentication),
        documentation: z.literal(CRYPFINE_SOURCE_PROVIDER.documentation),
        baseEndpoint: z.literal(CRYPFINE_SOURCE_PROVIDER.baseEndpoint),
        method: z.literal("GET"),
        signatureBasis: z.literal("official-request-interface-path"),
        accountOwnership: z.literal(
          "api-key-authenticated-not-independently-verified",
        ),
      })
      .strict(),
    sourceUnit: z.literal("order"),
    status: z.literal("single-page"),
    coverage: z.literal("incomplete"),
    dateFilter: z.literal("not-applied"),
    permissionVerification: z.literal("not-verified"),
    connectorValidation: z.literal("synthetic-only"),
    economicValidation: z.literal("unverified"),
    taxImport: z.literal(false),
    retention: z.null(),
    providerHasMore: z.null(),
    pageLimitReached: z.boolean(),
    nextOrderId: id.nullable(),
    recordsReceived: z.number().int().min(0).max(20),
    requestsMade: z.literal(1),
    providerBytes: z
      .number()
      .int()
      .min(0)
      .max(CRYPFINE_SOURCE_LIMITS.responseBytes),
    durationMs: z.number().int().min(0).max(CRYPFINE_SOURCE_LIMITS.durationMs),
    numberEncoding: z.literal("source-number-text-with-json-pointers"),
    records: z.array(crypfineSourceHistoryRecordSchema).max(20),
  })
  .strict()
  .superRefine((r, c) => {
    const bad = () =>
      c.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Inconsistent Crypfine scope",
      });
    // A refinement can run even after another regex refinement has failed.
    if (
      !id.nullable().safeParse(r.scope.nextOrderId).success ||
      r.records.some((x) => !id.safeParse(x.orderId).success)
    ) {
      bad();
      return;
    }
    const last = r.records.at(-1)?.orderId,
      expectedNext =
        r.records.length === 20 && last && BigInt(last) > 0n
          ? String(BigInt(last) - 1n)
          : null;
    if (
      r.recordsReceived !== r.records.length ||
      r.pageLimitReached !== (r.records.length === 20) ||
      r.nextOrderId !== expectedNext ||
      Date.parse(r.fetchedAt) - Date.parse(r.requestedAt) !== r.durationMs ||
      new Set(r.records.map((x) => x.orderId)).size !== r.records.length
    )
      bad();
    r.records.forEach((x, i) => {
      if (
        x.row !== i ||
        x.symbol !== r.scope.symbol ||
        x.sourceId !==
          `crypfine:${r.credentialFingerprint}:${x.symbol}:order:${x.orderId}` ||
        (i > 0 && BigInt(x.orderId) >= BigInt(r.records[i - 1].orderId)) ||
        (r.scope.nextOrderId !== null &&
          BigInt(x.orderId) > BigInt(r.scope.nextOrderId))
      )
        bad();
    });
  });
export type CrypfineSourceHistoryResult = z.infer<
  typeof crypfineSourceHistoryResultSchema
>;
export function crypfineSourceHistoryMatchesRequest(
  r: CrypfineSourceHistoryResult,
  q: CrypfineSourceHistoryRequest,
) {
  return (
    r.ownerId === q.ownerId &&
    r.scope.symbol === q.symbol &&
    r.scope.nextOrderId === q.nextOrderId
  );
}
export function crypfineSourceHistoryJson(r: CrypfineSourceHistoryResult) {
  return JSON.stringify(crypfineSourceHistoryResultSchema.parse(r), null, 2);
}
export function crypfineSourceHistoryCsv(input: CrypfineSourceHistoryResult) {
  const r = crypfineSourceHistoryResultSchema.parse(input),
    rows: unknown[][] = [
      ["exchange", r.exchangeSlug],
      ["owner_id", r.ownerId],
      ["scope", JSON.stringify(r.scope)],
      ["requested_at", r.requestedAt],
      ["fetched_at", r.fetchedAt],
      ["source", JSON.stringify(r.source)],
      ["coverage", r.coverage],
      ["page_limit_reached", r.pageLimitReached],
      ["next_order_id", r.nextOrderId],
      ["connector_validation", r.connectorValidation],
      ["economic_validation", r.economicValidation],
      ["permission_verification", r.permissionVerification],
      ["tax_import", r.taxImport],
      ["retention", "unknown"],
      ["notice", CRYPFINE_SOURCE_NOTICE],
      [],
      [
        "source_id",
        "order_id",
        "symbol",
        "side",
        "status",
        "order_time",
        "order_quantity",
        "order_amount",
        "order_price",
        "filled_quantity",
        "filled_amount",
        "average_price",
        "fee",
        "fee_currency",
        "maker_fee_rate",
        "taker_fee_rate",
        "source_json",
      ],
      ...r.records.map((x) => [
        x.sourceId,
        x.orderId,
        x.symbol,
        x.sideRaw,
        x.statusRaw,
        x.sourceTimeRaw,
        x.orderAmount,
        x.orderCost,
        x.orderPrice,
        x.filledAmount,
        x.filledCost,
        x.averagePrice,
        x.fee,
        null,
        x.makerFeeRate,
        x.takerFeeRate,
        JSON.stringify(x),
      ]),
    ];
  return (
    "\uFEFF" +
    rows
      .map((row) =>
        row
          .map((v) => {
            let s = v == null ? "" : String(v);
            if (/^\s*[=+@\d.-]/.test(s)) s = "'" + s;
            return '"' + s.replace(/"/g, '""') + '"';
          })
          .join(","),
      )
      .join("\r\n")
  );
}
