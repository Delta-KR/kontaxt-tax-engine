import { z } from "zod";

export const PAYMIUM_SOURCE_VERSION = "2026-09-15.1";
export const PAYMIUM_SOURCE_PROVIDER = {
  id: "paymium",
  name: "Paymium",
  adapterId: "native:paymium",
  endpoint: "https://paymium.com/api/v1/user/orders",
  documentation: "https://paymium.github.io/api-documentation/",
  credentials: ["apiKey", "secret"],
  sourceUnit: "order",
} as const;
export const PAYMIUM_SOURCE_LIMITS = {
  maxRecords: 20,
  maxRequests: 1,
  maxDurationMs: 30_000,
  maxResponseBytes: 1_000_000,
  maxResultBytes: 2_000_000,
} as const;
export const PAYMIUM_SOURCE_NOTICE =
  "Paymium 주문의 첫 페이지를 최대 20건 가져와요. 거래쌍·날짜를 지정하지 않으며 전체 체결내역은 아니에요. 금액과 수수료는 원문 항목으로 구분하고 세금 계산에는 반영하지 않아요.";
export const PAYMIUM_SOURCE_FIELDS = [
  "uuid",
  "type",
  "state",
  "currency",
  "amount",
  "currency_amount",
  "traded_btc",
  "traded_currency",
  "btc_fee",
  "currency_fee",
  "price",
  "direction",
  "created_at",
  "updated_at",
] as const;
const scalar = z
  .string()
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]*$/)
  .nullable();
const decimal = z
  .string()
  .max(256)
  .regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/)
  .nullable();
const credential = z
  .string()
  .min(8)
  .max(512)
  .regex(/^[\x21-\x7e]+$/);
const jsonNumber = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
export const paymiumSourceHistoryRequestSchema = z
  .object({
    ownerId: z.string().guid(),
    exchangeSlug: z.literal("paymium"),
    credentials: z.object({ apiKey: credential, secret: credential }).strict(),
    readOnlyConfirmation: z.literal(true),
  })
  .strict();
export type PaymiumSourceHistoryRequest = z.infer<
  typeof paymiumSourceHistoryRequestSchema
>;
export const paymiumSourceHistoryScopeSchema = z
  .object({
    exchangeSlug: z.literal("paymium"),
    page: z.literal(1),
    pageSize: z.literal(20),
    pairFilter: z.literal("none"),
  })
  .strict();
export type PaymiumSourceHistoryScope = z.infer<
  typeof paymiumSourceHistoryScopeSchema
>;
export const paymiumSourceHistoryRecordSchema = z
  .object({
    row: z.number().int().min(0).max(19),
    sourceId: z.string().max(180),
    sourcePointer: z.string().regex(/^\/(?:[0-9]|1[0-9])$/),
    sourceUnit: z.literal("order"),
    uuid: z.string().guid(),
    orderTypeRaw: z.enum(["LimitOrder", "MarketOrder"]),
    stateRaw: scalar,
    currencyRaw: scalar,
    sideRaw: scalar,
    side: z.enum(["buy", "sell"]).nullable(),
    orderAmount: decimal,
    currencyAmount: decimal,
    tradedBtc: decimal,
    tradedCurrency: decimal,
    btcFee: decimal,
    currencyFee: decimal,
    orderPrice: decimal,
    sourceAmountUnits: z.literal("unverified"),
    executedAmount: z.null(),
    executedCost: z.null(),
    fee: z.null(),
    feeCurrency: z.null(),
    sourceTimeRaw: scalar,
    updatedAtRaw: scalar,
    timeBasis: z.literal("source-order-times"),
    timestamp: z.null(),
    normalization: z.literal("source-fields-unverified"),
    rawJson: z.string().min(2).max(65_536),
    jsonNumberPaths: z
      .array(z.string().max(64))
      .max(PAYMIUM_SOURCE_FIELDS.length),
    missingFields: z
      .array(z.enum(PAYMIUM_SOURCE_FIELDS))
      .max(PAYMIUM_SOURCE_FIELDS.length),
    omittedFieldCount: z.number().int().min(0).max(1000),
  })
  .strict()
  .superRefine((record, ctx) => {
    const bad = () =>
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Inconsistent Paymium source record",
      });
    let raw: Record<string, string | null>;
    try {
      raw = JSON.parse(record.rawJson);
    } catch {
      bad();
      return;
    }
    if (
      !raw ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      Object.entries(raw).some(
        ([field, value]) =>
          !(PAYMIUM_SOURCE_FIELDS as readonly string[]).includes(field) ||
          !scalar.safeParse(value).success,
      )
    ) {
      bad();
      return;
    }
    const projection = {
      uuid: record.uuid,
      type: record.orderTypeRaw,
      state: record.stateRaw,
      currency: record.currencyRaw,
      direction: record.sideRaw,
      amount: record.orderAmount,
      currency_amount: record.currencyAmount,
      traded_btc: record.tradedBtc,
      traded_currency: record.tradedCurrency,
      btc_fee: record.btcFee,
      currency_fee: record.currencyFee,
      price: record.orderPrice,
      created_at: record.sourceTimeRaw,
      updated_at: record.updatedAtRaw,
    };
    if (
      Object.entries(projection).some(
        ([field, value]) => value !== (raw[field] ?? null),
      ) ||
      record.sourcePointer !== `/${record.row}` ||
      record.side !==
        (record.sideRaw === "buy" || record.sideRaw === "sell"
          ? record.sideRaw
          : null) ||
      JSON.stringify(record.missingFields) !==
        JSON.stringify(
          PAYMIUM_SOURCE_FIELDS.filter((field) => !Object.hasOwn(raw, field)),
        ) ||
      new Set(record.jsonNumberPaths).size !== record.jsonNumberPaths.length ||
      record.jsonNumberPaths.some(
        (path) =>
          !path.startsWith("/") ||
          !Object.hasOwn(raw, path.slice(1)) ||
          typeof raw[path.slice(1)] !== "string" ||
          !jsonNumber.test(raw[path.slice(1)] as string),
      )
    )
      bad();
  });
export type PaymiumSourceHistoryRecord = z.infer<
  typeof paymiumSourceHistoryRecordSchema
>;
export const paymiumSourceHistoryResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    adapterVersion: z.literal(PAYMIUM_SOURCE_VERSION),
    adapterId: z.literal("native:paymium"),
    ownerId: z.string().guid(),
    exchangeSlug: z.literal("paymium"),
    credentialFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    scope: paymiumSourceHistoryScopeSchema,
    requestedAt: z.string().datetime(),
    fetchedAt: z.string().datetime(),
    source: z
      .object({
        endpoint: z.literal(PAYMIUM_SOURCE_PROVIDER.endpoint),
        method: z.literal("GET"),
        documentation: z.literal(PAYMIUM_SOURCE_PROVIDER.documentation),
        accountOwnership: z.literal(
          "api-key-authenticated-not-independently-verified",
        ),
        nonceCoordination: z.literal("single-process-only"),
        query: z.literal("none-provider-default-page"),
        orderTypes: z.literal("market-and-limit-orders"),
      })
      .strict(),
    status: z.literal("single-page"),
    sourceUnit: z.literal("order"),
    coverage: z.literal("incomplete"),
    dateFilter: z.literal("not-applied"),
    activeFilter: z.literal("not-applied"),
    timeBasis: z.literal("source-order-times"),
    permissionVerification: z.literal("not-verified"),
    requiredPermission: z.literal("activity"),
    connectorValidation: z.literal("synthetic-only"),
    economicValidation: z.literal("unverified"),
    taxImport: z.literal(false),
    retention: z.null(),
    providerHasMore: z.null(),
    pageLimitReached: z.boolean(),
    recordsReceived: z.number().int().min(0).max(20),
    requestsMade: z.literal(1),
    providerBytes: z
      .number()
      .int()
      .min(0)
      .max(PAYMIUM_SOURCE_LIMITS.maxResponseBytes),
    durationMs: z
      .number()
      .int()
      .min(0)
      .max(PAYMIUM_SOURCE_LIMITS.maxDurationMs),
    numberEncoding: z.literal("source-number-text-with-json-pointers"),
    records: z.array(paymiumSourceHistoryRecordSchema).max(20),
  })
  .strict()
  .superRefine((result, ctx) => {
    const bad = () =>
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Inconsistent Paymium account scope",
      });
    const duration =
      Date.parse(result.fetchedAt) - Date.parse(result.requestedAt);
    if (
      duration < 0 ||
      duration > PAYMIUM_SOURCE_LIMITS.maxDurationMs ||
      duration !== result.durationMs ||
      result.recordsReceived !== result.records.length ||
      result.pageLimitReached !== (result.records.length === 20) ||
      new Set(result.records.map((record) => record.uuid.toLowerCase()))
        .size !== result.records.length
    )
      bad();
    result.records.forEach((record, index) => {
      if (
        record.row !== index ||
        record.sourceId !==
          `paymium:${result.credentialFingerprint}:order:${record.uuid.toLowerCase()}`
      )
        bad();
    });
  });
export type PaymiumSourceHistoryResult = z.infer<
  typeof paymiumSourceHistoryResultSchema
>;
export type PaymiumSourceHistoryActionResult =
  | { ok: true; result: PaymiumSourceHistoryResult }
  | { ok: false; error: string };
export function paymiumSourceHistoryMatchesRequest(
  result: PaymiumSourceHistoryResult,
  request: PaymiumSourceHistoryRequest,
): boolean {
  return (
    paymiumSourceHistoryResultSchema.safeParse(result).success &&
    paymiumSourceHistoryRequestSchema.safeParse(request).success &&
    result.ownerId === request.ownerId &&
    result.exchangeSlug === request.exchangeSlug &&
    result.scope.exchangeSlug === request.exchangeSlug
  );
}
export function paymiumSourceHistoryJson(
  result: PaymiumSourceHistoryResult,
): string {
  return JSON.stringify(
    paymiumSourceHistoryResultSchema.parse(result),
    null,
    2,
  );
}
export function paymiumSourceHistoryCsv(
  input: PaymiumSourceHistoryResult,
): string {
  const result = paymiumSourceHistoryResultSchema.parse(input);
  const rows: unknown[][] = [
    ["owner_id", result.ownerId],
    ["exchange", result.exchangeSlug],
    ["requested_at", result.requestedAt],
    ["fetched_at", result.fetchedAt],
    ["page", result.scope.page],
    ["page_size", result.scope.pageSize],
    ["pair_filter", result.scope.pairFilter],
    ["date_filter", result.dateFilter],
    ["coverage", result.coverage],
    ["source_unit", result.sourceUnit],
    ["page_limit_reached", result.pageLimitReached],
    ["time_basis", result.timeBasis],
    ["source_amount_units", "unverified"],
    ["tax_import", result.taxImport],
    ["source_endpoint", result.source.endpoint],
    ["notice", PAYMIUM_SOURCE_NOTICE],
    [],
    [
      "source_id",
      "order_uuid",
      "order_type_raw",
      "state_raw",
      "currency_raw",
      "side_raw",
      "order_amount",
      "currency_amount",
      "traded_btc",
      "traded_currency",
      "btc_fee",
      "currency_fee",
      "order_price",
      "created_at_raw",
      "updated_at_raw",
      "source_json",
    ],
    ...result.records.map((record) => [
      record.sourceId,
      record.uuid,
      record.orderTypeRaw,
      record.stateRaw,
      record.currencyRaw,
      record.sideRaw,
      record.orderAmount,
      record.currencyAmount,
      record.tradedBtc,
      record.tradedCurrency,
      record.btcFee,
      record.currencyFee,
      record.orderPrice,
      record.sourceTimeRaw,
      record.updatedAtRaw,
      JSON.stringify(record),
    ]),
  ];
  const cell = (value: unknown) => {
    let text = String(value ?? "");
    if (/^\s*[=+@\d.-]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  };
  return "\uFEFF" + rows.map((row) => row.map(cell).join(",")).join("\r\n");
}
