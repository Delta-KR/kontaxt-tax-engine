import { z } from "zod";

export const NDAX_SOURCE_PROVIDER = {
  origin: "https://api.ndax.io:8443",
  instrumentsPath: "/AP/GetInstruments",
  historyPath: "/AP/GetAccountTrades",
  documentation: "https://apidoc.ndax.io/#getaccounttrades",
  authentication: "https://github.com/ccxt/ccxt/blob/v4.5.78/ts/src/ndax.ts",
} as const;
export const NDAX_SOURCE_LIMITS = {
  records: 100,
  startIndex: 1_000_000,
  responseBytes: 1_000_000,
  totalBytes: 2_000_000,
  resultBytes: 2_000_000,
  durationMs: 30_000,
} as const;
export const NDAX_SOURCE_FIELDS = [
  "omsId",
  "executionId",
  "tradeId",
  "orderId",
  "accountId",
  "subAccountId",
  "clientOrderId",
  "instrumentId",
  "side",
  "quantity",
  "remainingQuantity",
  "price",
  "value",
  "tradeTime",
  "tradeTimeMS",
  "orderTradeRevision",
  "direction",
  "isBlockTrade",
  "fee",
  "feeProductId",
] as const;
export const NDAX_MARKET_FIELDS = [
  "OMSId",
  "InstrumentId",
  "Symbol",
  "Product1",
  "Product1Symbol",
  "Product2",
  "Product2Symbol",
  "InstrumentType",
] as const;
export const NDAX_SOURCE_NOTICE =
  "NDAX 계정 하나의 최근 체결부터 최대 100건을 조회해요. 시작 위치로 이전 페이지를 선택할 수 있지만 전체 이력을 확인한 것은 아니에요. 수수료 통화와 시각 단위가 확인되지 않은 값은 원문으로 남기고 세금 장부에는 반영하지 않아요.";

const accountId = z
  .string()
  .regex(/^[1-9]\d{0,9}$/)
  .refine((v) => /^[1-9]\d{0,9}$/.test(v) && BigInt(v) <= 2_147_483_647n);
const id = z.string().regex(/^(?:0|[1-9]\d{0,127})$/);
const text = z
  .string()
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]*$/);
const scalar = z.union([text, z.boolean(), z.null()]);
const decimal = z
  .string()
  .max(256)
  .regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/)
  .nullable();
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const credential = z
  .string()
  .min(8)
  .max(512)
  .regex(/^[\x21-\x7e]+$/);
const index = z.number().int().min(0).max(NDAX_SOURCE_LIMITS.startIndex);
export const ndaxSourceHistoryRequestSchema = z
  .object({
    ownerId: z.string().guid(),
    exchangeSlug: z.literal("ndax"),
    accountId,
    startIndex: index,
    credentials: z
      .object({ apiKey: credential, secret: credential, userId: accountId })
      .strict(),
    readOnlyConfirmation: z.literal(true),
  })
  .strict()
  .superRefine((q, ctx) => {
    if (
      [q.accountId, q.credentials.userId].some((value) =>
        [q.credentials.apiKey, q.credentials.secret].some(
          (secret) => secret && value.includes(secret),
        ),
      )
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Account scope must not contain API credentials",
      });
  });
export type NdaxSourceHistoryRequest = z.infer<
  typeof ndaxSourceHistoryRequestSchema
>;
export const ndaxSourceHistoryScopeSchema = z
  .object({
    exchangeSlug: z.literal("ndax"),
    accountId,
    apiUserId: accountId,
    startIndex: index,
    count: z.literal(100),
    omsId: z.literal("1"),
  })
  .strict();
const sourceFields = {
  rawJson: z.string().min(2).max(32_768),
  jsonNumberPaths: z.array(z.string().max(64)).max(32),
  missingFields: z.array(z.string().max(32)).max(32),
  omittedFieldCount: z.number().int().min(0).max(1000),
};

/** Case variants in NDAX's documented and returned keys are retained, never merged. */
export function ndaxSourceProjection(
  raw: string,
  paths: string[],
  missing: string[],
  fields: readonly string[],
): Record<string, string | boolean | null> | null {
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value))
      return null;
    const entries = Object.entries(value),
      lookup: Record<string, string | boolean | null> = Object.create(null);
    for (const [key, item] of entries) {
      const canonical = fields.find(
        (field) => field.toLowerCase() === key.toLowerCase(),
      );
      if (
        !canonical ||
        Object.hasOwn(lookup, canonical) ||
        !scalar.safeParse(item).success
      )
        return null;
      lookup[canonical] = item as string | boolean | null;
    }
    if (
      JSON.stringify(missing) !==
        JSON.stringify(
          fields.filter((field) => !Object.hasOwn(lookup, field)),
        ) ||
      new Set(paths).size !== paths.length
    )
      return null;
    if (
      paths.some(
        (path) =>
          !/^\/[A-Za-z0-9]+$/.test(path) ||
          typeof value[path.slice(1)] !== "string" ||
          !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(
            value[path.slice(1)],
          ),
      )
    )
      return null;
    return lookup;
  } catch {
    return null;
  }
}
export const ndaxSourceMarketSchema = z
  .object({
    omsId: z.literal("1"),
    instrumentId: id,
    symbol: text.min(1),
    base: text.min(1),
    quote: text.min(1),
    product1: id,
    product2: id,
    providerSymbol: text.min(1),
    instrumentType: z.literal("Standard"),
    ...sourceFields,
  })
  .strict()
  .superRefine((m, ctx) => {
    const raw = ndaxSourceProjection(
      m.rawJson,
      m.jsonNumberPaths,
      m.missingFields,
      NDAX_MARKET_FIELDS,
    );
    if (
      !raw ||
      m.base === m.quote ||
      m.product1 === m.product2 ||
      m.symbol !== `${m.base}/${m.quote}` ||
      Object.entries({
        OMSId: m.omsId,
        InstrumentId: m.instrumentId,
        Symbol: m.providerSymbol,
        Product1: m.product1,
        Product1Symbol: m.base,
        Product2: m.product2,
        Product2Symbol: m.quote,
        InstrumentType: m.instrumentType,
      }).some(([key, value]) => raw[key] !== value)
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Inconsistent NDAX market source",
      });
  });
export type NdaxSourceMarket = z.infer<typeof ndaxSourceMarketSchema>;
export const ndaxSourceHistoryRecordSchema = z
  .object({
    row: z.number().int().min(0).max(99),
    sourceId: z.string().max(350),
    sourcePointer: z.string().regex(/^\/\d{1,2}$/),
    sourceUnit: z.literal("execution"),
    omsId: z.literal("1"),
    accountId,
    executionId: id,
    tradeId: id.nullable(),
    orderId: id.nullable(),
    instrumentId: id,
    subAccountId: id.nullable(),
    clientOrderId: id.nullable(),
    sideRaw: text.nullable(),
    side: z.enum(["buy", "sell"]).nullable(),
    amount: decimal,
    remainingAmount: decimal,
    price: decimal,
    cost: decimal,
    fee: decimal,
    feeProductId: id.nullable(),
    feeCurrency: z.null(),
    sourceTimeRaw: text.nullable(),
    tradeTimeMsRaw: text.nullable(),
    timestamp: z.null(),
    orderTradeRevision: id.nullable(),
    directionRaw: text.nullable(),
    isBlockTrade: z.boolean().nullable(),
    market: ndaxSourceMarketSchema.nullable(),
    sourceAmountUnits: z.literal("unverified"),
    timeBasis: z.literal("source-fields-unverified"),
    ...sourceFields,
  })
  .strict()
  .superRefine((r, ctx) => {
    const raw = ndaxSourceProjection(
      r.rawJson,
      r.jsonNumberPaths,
      r.missingFields,
      NDAX_SOURCE_FIELDS,
    );
    const projected = {
      omsId: r.omsId,
      accountId: r.accountId,
      executionId: r.executionId,
      tradeId: r.tradeId,
      orderId: r.orderId,
      instrumentId: r.instrumentId,
      subAccountId: r.subAccountId,
      clientOrderId: r.clientOrderId,
      side: r.sideRaw,
      quantity: r.amount,
      remainingQuantity: r.remainingAmount,
      price: r.price,
      value: r.cost,
      fee: r.fee,
      feeProductId: r.feeProductId,
      tradeTime: r.sourceTimeRaw,
      tradeTimeMS: r.tradeTimeMsRaw,
      orderTradeRevision: r.orderTradeRevision,
      direction: r.directionRaw,
      isBlockTrade: r.isBlockTrade,
    };
    if (
      !raw ||
      Object.entries(projected).some(
        ([key, value]) => value !== (raw[key] ?? null),
      ) ||
      r.sourcePointer !== `/${r.row}` ||
      r.side !==
        (r.sideRaw === "Buy" || r.sideRaw === "0"
          ? "buy"
          : r.sideRaw === "Sell" || r.sideRaw === "1"
            ? "sell"
            : null) ||
      (r.market !== null && r.market.instrumentId !== r.instrumentId)
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Inconsistent NDAX execution source",
      });
  });
export type NdaxSourceHistoryRecord = z.infer<
  typeof ndaxSourceHistoryRecordSchema
>;
export const ndaxSourceHistoryResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    adapterVersion: z.literal("2026-09-15.1"),
    adapterId: z.literal("native:ndax"),
    exchangeSlug: z.literal("ndax"),
    ownerId: z.string().guid(),
    credentialFingerprint: hash,
    scope: ndaxSourceHistoryScopeSchema,
    requestedAt: z.string().datetime(),
    fetchedAt: z.string().datetime(),
    source: z
      .object({
        origin: z.literal(NDAX_SOURCE_PROVIDER.origin),
        historyPath: z.literal(NDAX_SOURCE_PROVIDER.historyPath),
        instrumentsPath: z.literal(NDAX_SOURCE_PROVIDER.instrumentsPath),
        documentation: z.literal(NDAX_SOURCE_PROVIDER.documentation),
        authentication: z.literal(NDAX_SOURCE_PROVIDER.authentication),
        method: z.literal("GET"),
        accountOwnership: z.literal(
          "api-key-authenticated-not-independently-verified",
        ),
        nonceCoordination: z.literal("single-process-only"),
      })
      .strict(),
    sourceUnit: z.literal("execution"),
    status: z.literal("single-page"),
    coverage: z.literal("incomplete"),
    dateFilter: z.literal("not-applied"),
    ordering: z.literal("reverse-chronological-provider-index"),
    providerHasMore: z.null(),
    pageLimitReached: z.boolean(),
    requiredPermission: z.literal("AccountReadOnly"),
    permissionVerification: z.literal("not-verified"),
    connectorValidation: z.literal("synthetic-only"),
    economicValidation: z.literal("unverified"),
    taxImport: z.literal(false),
    retention: z.null(),
    recordsReceived: z.number().int().min(0).max(100),
    unmatchedInstruments: z.number().int().min(0).max(100),
    requestsMade: z.literal(2),
    providerBytes: z.number().int().min(0).max(2_000_000),
    durationMs: z.number().int().min(0).max(30_000),
    numberEncoding: z.literal("source-number-text-with-json-pointers"),
    records: z.array(ndaxSourceHistoryRecordSchema).max(100),
  })
  .strict()
  .superRefine((r, ctx) => {
    const bad = () =>
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Inconsistent NDAX result scope",
      });
    if (
      r.recordsReceived !== r.records.length ||
      r.pageLimitReached !== (r.records.length === 100) ||
      r.unmatchedInstruments !==
        r.records.filter((row) => row.market === null).length ||
      Date.parse(r.fetchedAt) - Date.parse(r.requestedAt) !== r.durationMs ||
      new Set(r.records.map((row) => row.executionId)).size !== r.records.length
    )
      bad();
    r.records.forEach((row, i) => {
      if (
        row.row !== i ||
        row.accountId !== r.scope.accountId ||
        row.sourceId !==
          `ndax:${r.credentialFingerprint}:account:${row.accountId}:execution:${row.executionId}`
      )
        bad();
    });
  });
export type NdaxSourceHistoryResult = z.infer<
  typeof ndaxSourceHistoryResultSchema
>;
export function ndaxSourceHistoryMatchesRequest(
  r: NdaxSourceHistoryResult,
  q: NdaxSourceHistoryRequest,
) {
  return (
    r.ownerId === q.ownerId &&
    r.scope.accountId === q.accountId &&
    r.scope.apiUserId === q.credentials.userId &&
    r.scope.startIndex === q.startIndex
  );
}
export function ndaxSourceHistoryJson(r: NdaxSourceHistoryResult) {
  return JSON.stringify(ndaxSourceHistoryResultSchema.parse(r), null, 2);
}
export function ndaxSourceHistoryCsv(input: NdaxSourceHistoryResult) {
  const r = ndaxSourceHistoryResultSchema.parse(input),
    rows: unknown[][] = [
      ["exchange", "ndax"],
      ["owner_id", r.ownerId],
      ["account_id", r.scope.accountId],
      ["api_user_id", r.scope.apiUserId],
      ["start_index", r.scope.startIndex],
      ["count", 100],
      ["fetched_at", r.fetchedAt],
      ["coverage", r.coverage],
      ["page_limit_reached", r.pageLimitReached],
      ["provider_has_more", "unverified"],
      ["notice", NDAX_SOURCE_NOTICE],
      [],
      [
        "execution_id",
        "trade_id",
        "order_id",
        "instrument_id",
        "market",
        "side",
        "quantity",
        "price",
        "value",
        "fee",
        "fee_product_id",
        "trade_time",
        "trade_time_ms",
        "source_json",
      ],
    ];
  for (const row of r.records)
    rows.push([
      row.executionId,
      row.tradeId,
      row.orderId,
      row.instrumentId,
      row.market?.symbol,
      row.side,
      row.amount,
      row.price,
      row.cost,
      row.fee,
      row.feeProductId,
      row.sourceTimeRaw,
      row.tradeTimeMsRaw,
      JSON.stringify(row),
    ]);
  return rows
    .map((row) =>
      row
        .map((value) => {
          let s = value == null ? "" : String(value);
          if (/^[\s]*[=+@-]/.test(s) || /^[\d.]/.test(s)) s = `'${s}`;
          return `"${s.replace(/"/g, '""')}"`;
        })
        .join(","),
    )
    .join("\r\n");
}
