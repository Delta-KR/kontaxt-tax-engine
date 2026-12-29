import { z } from "zod";

export const DEXTRADE_SOURCE_VERSION = "2026-09-21.1";
export const DEXTRADE_SOURCE_PROVIDER = {
  origin: "https://api.dex-trade.com",
  path: "/v1/private/history",
  documentation: "https://docs.dex-trade.com/#api-Private_API-Order_History",
  authentication:
    "https://docs.dex-trade.com/#api-Private_API-Create_Signature",
  credentialManagement: "https://dex-trade.com/account/api-management",
} as const;
export const DEXTRADE_SOURCE_LIMITS = {
  records: 100,
  maxPage: 1_000_000,
  requests: 1,
  responseBytes: 1_000_000,
  resultBytes: 2_000_000,
  durationMs: 30_000,
} as const;
export const DEXTRADE_SOURCE_FIELDS = [
  "id",
  "type",
  "status",
  "currency_pair_id",
  "type_trade",
  "pair",
  "volume",
  "volume_done",
  "rate",
  "price",
  "price_done",
  "time_create",
  "time_done",
  "commission",
  "pair_name",
  "currency_main_iso3",
  "currency_second_iso3",
] as const;
export const DEXTRADE_SOURCE_NOTICE =
  "Dex-Trade 거래쌍 하나의 주문을 한 페이지당 최대 100건 조회해요. 페이지를 직접 선택할 수 있으며 전체 이력은 아니에요. 누적 체결량·금액과 수수료율을 원문으로 남기고 세금 장부에는 반영하지 않아요.";
const symbol = z.string().regex(/^[A-Z0-9]{2,40}$/);
const id = z.string().regex(/^(?:0|[1-9]\d{0,127})$/);
const scalar = z
  .string()
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]*$/)
  .nullable();
const decimal = z
  .string()
  .max(256)
  .regex(/^(?:|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?)$/)
  .nullable();
const page = z.number().int().min(1).max(DEXTRADE_SOURCE_LIMITS.maxPage);
const credential = z
  .string()
  .min(8)
  .max(512)
  .regex(/^[\x21-\x7e]+$/);
export const dextradeSourceHistoryRequestSchema = z
  .object({
    ownerId: z.string().guid(),
    exchangeSlug: z.literal("dex-trade"),
    symbol,
    page,
    credentials: z.object({ apiKey: credential, secret: credential }).strict(),
    readOnlyConfirmation: z.literal(true),
  })
  .strict()
  .superRefine((q, ctx) => {
    if (
      [q.credentials.apiKey, q.credentials.secret].some((s) =>
        q.symbol.includes(s),
      )
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Scope contains credentials",
      });
  });
export type DextradeSourceHistoryRequest = z.infer<
  typeof dextradeSourceHistoryRequestSchema
>;
export const dextradeSourceHistoryRecordSchema = z
  .object({
    row: z.number().int().min(0).max(99),
    sourceId: z.string().max(300),
    sourcePointer: z.string().regex(/^\/data\/list\/(?:[0-9]|[1-9][0-9])$/),
    sourceUnit: z.literal("order"),
    orderId: id,
    symbol,
    baseSymbol: z
      .string()
      .regex(/^[A-Z0-9]{1,20}$/)
      .nullable(),
    quoteSymbol: z
      .string()
      .regex(/^[A-Z0-9]{1,20}$/)
      .nullable(),
    sideRaw: scalar,
    side: z.enum(["buy", "sell"]).nullable(),
    statusRaw: scalar,
    orderTypeRaw: scalar,
    orderAmount: decimal,
    filledAmount: decimal,
    orderPrice: decimal,
    orderCost: decimal,
    filledCost: decimal,
    commissionRatePercent: decimal,
    fee: z.null(),
    feeCurrency: z.null(),
    sourceTimeRaw: scalar,
    completedTimeRaw: scalar,
    timestamp: z.null(),
    timeBasis: z.literal("unverified"),
    conversionBasis: z.literal("provider-format-number-unverified"),
    rawJson: z.string().min(2).max(16_384),
    jsonNumberPaths: z
      .array(z.string().max(64))
      .max(DEXTRADE_SOURCE_FIELDS.length),
    missingFields: z
      .array(z.enum(DEXTRADE_SOURCE_FIELDS))
      .max(DEXTRADE_SOURCE_FIELDS.length),
    omittedFieldCount: z.number().int().min(0).max(1000),
  })
  .strict()
  .superRefine((r, ctx) => {
    const bad = () =>
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Inconsistent Dex-Trade order",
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
          !(DEXTRADE_SOURCE_FIELDS as readonly string[]).includes(k) ||
          !scalar.safeParse(v).success,
      )
    ) {
      bad();
      return;
    }
    const fields = {
      id: r.orderId,
      pair: r.symbol,
      currency_main_iso3: r.baseSymbol,
      currency_second_iso3: r.quoteSymbol,
      type: r.sideRaw,
      status: r.statusRaw,
      type_trade: r.orderTypeRaw,
      volume: r.orderAmount,
      volume_done: r.filledAmount,
      rate: r.orderPrice,
      price: r.orderCost,
      price_done: r.filledCost,
      commission: r.commissionRatePercent,
      time_create: r.sourceTimeRaw,
      time_done: r.completedTimeRaw,
    };
    if (
      Object.entries(fields).some(([k, v]) => v !== (raw[k] ?? null)) ||
      r.sourcePointer !== "/data/list/" + r.row ||
      r.side !==
        (r.sideRaw === "0" ? "buy" : r.sideRaw === "1" ? "sell" : null) ||
      (r.baseSymbol !== null &&
        r.quoteSymbol !== null &&
        (r.baseSymbol === r.quoteSymbol ||
          r.baseSymbol + r.quoteSymbol !== r.symbol)) ||
      JSON.stringify(r.missingFields) !==
        JSON.stringify(
          DEXTRADE_SOURCE_FIELDS.filter((k) => !Object.hasOwn(raw, k)),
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
export type DextradeSourceHistoryRecord = z.infer<
  typeof dextradeSourceHistoryRecordSchema
>;
export const dextradeSourceHistoryResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    adapterVersion: z.literal(DEXTRADE_SOURCE_VERSION),
    adapterId: z.literal("native:dex-trade"),
    ownerId: z.string().guid(),
    exchangeSlug: z.literal("dex-trade"),
    credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    scope: z
      .object({
        exchangeSlug: z.literal("dex-trade"),
        symbol,
        page,
        limit: z.literal(100),
        formatNumber: z.literal(1),
      })
      .strict(),
    requestedAt: z.string().datetime(),
    fetchedAt: z.string().datetime(),
    source: z
      .object({
        origin: z.literal(DEXTRADE_SOURCE_PROVIDER.origin),
        path: z.literal(DEXTRADE_SOURCE_PROVIDER.path),
        documentation: z.literal(DEXTRADE_SOURCE_PROVIDER.documentation),
        authentication: z.literal(DEXTRADE_SOURCE_PROVIDER.authentication),
        credentialManagement: z.literal(
          DEXTRADE_SOURCE_PROVIDER.credentialManagement,
        ),
        method: z.literal("POST"),
        signatureBasis: z.literal(
          "sha256-alphabetical-scalar-values-plus-secret",
        ),
        authenticationBasis: z.literal("header-table-and-history-curl"),
        authenticationCaveat: z.literal(
          "overview-x-auth-token-conflicts-with-login-token",
        ),
        nonceBasis: z.literal("process-monotonic-milliseconds-times-1000"),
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
    pagination: z
      .object({
        page,
        totalCountPage: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      })
      .strict()
      .nullable(),
    providerHasMore: z.boolean().nullable(),
    nextPage: page.nullable(),
    pageLimitReached: z.boolean(),
    recordsTruncated: z.literal(false),
    recordsReceived: z.number().int().min(0).max(100),
    requestsMade: z.literal(1),
    providerBytes: z
      .number()
      .int()
      .min(0)
      .max(DEXTRADE_SOURCE_LIMITS.responseBytes),
    durationMs: z.number().int().min(0).max(DEXTRADE_SOURCE_LIMITS.durationMs),
    numberEncoding: z.literal("source-number-text-with-json-pointers"),
    records: z.array(dextradeSourceHistoryRecordSchema).max(100),
  })
  .strict()
  .superRefine((r, ctx) => {
    const bad = () =>
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Inconsistent Dex-Trade scope",
      });
    const more =
      r.pagination === null
        ? null
        : r.pagination.page < r.pagination.totalCountPage;
    if (
      r.recordsReceived !== r.records.length ||
      r.pageLimitReached !== (r.records.length === 100) ||
      Date.parse(r.fetchedAt) - Date.parse(r.requestedAt) !== r.durationMs ||
      new Set(r.records.map((x) => x.orderId)).size !== r.records.length ||
      r.providerHasMore !== more ||
      r.nextPage !==
        (more === true && r.scope.page < DEXTRADE_SOURCE_LIMITS.maxPage
          ? r.scope.page + 1
          : null) ||
      (r.pagination !== null &&
        (r.pagination.page !== r.scope.page ||
          (r.pagination.totalCountPage === 0
            ? r.records.length !== 0 || r.scope.page !== 1
            : r.pagination.page > r.pagination.totalCountPage)))
    )
      bad();
    r.records.forEach((x, i) => {
      if (
        x.row !== i ||
        x.symbol !== r.scope.symbol ||
        x.sourceId !==
          `dex-trade:${r.credentialFingerprint}:${x.symbol}:order:${x.orderId}`
      )
        bad();
    });
  });
export type DextradeSourceHistoryResult = z.infer<
  typeof dextradeSourceHistoryResultSchema
>;
export function dextradeSourceHistoryMatchesRequest(
  r: DextradeSourceHistoryResult,
  q: DextradeSourceHistoryRequest,
) {
  return (
    r.ownerId === q.ownerId &&
    r.exchangeSlug === q.exchangeSlug &&
    r.scope.symbol === q.symbol &&
    r.scope.page === q.page
  );
}
export function dextradeSourceHistoryJson(r: DextradeSourceHistoryResult) {
  return JSON.stringify(dextradeSourceHistoryResultSchema.parse(r), null, 2);
}
export function dextradeSourceHistoryCsv(input: DextradeSourceHistoryResult) {
  const r = dextradeSourceHistoryResultSchema.parse(input),
    rows: unknown[][] = [
      ["exchange", r.exchangeSlug],
      ["owner_id", r.ownerId],
      ["scope", JSON.stringify(r.scope)],
      ["requested_at", r.requestedAt],
      ["fetched_at", r.fetchedAt],
      ["source", JSON.stringify(r.source)],
      ["coverage", r.coverage],
      ["provider_pagination", JSON.stringify(r.pagination)],
      ["provider_has_more", r.providerHasMore],
      ["page_limit_reached", r.pageLimitReached],
      ["next_page", r.nextPage],
      ["connector_validation", r.connectorValidation],
      ["economic_validation", r.economicValidation],
      ["permission_verification", r.permissionVerification],
      ["tax_import", false],
      ["retention", "unknown"],
      ["notice", DEXTRADE_SOURCE_NOTICE],
      [],
      [
        "source_id",
        "order_id",
        "symbol",
        "side",
        "status",
        "order_time_raw",
        "completed_time_raw",
        "order_amount",
        "filled_amount",
        "order_price",
        "order_cost",
        "filled_cost",
        "commission_rate_percent",
        "fee_amount",
        "fee_currency",
        "conversion_basis",
        "source_json",
      ],
      ...r.records.map((x) => [
        x.sourceId,
        x.orderId,
        x.symbol,
        x.sideRaw,
        x.statusRaw,
        x.sourceTimeRaw,
        x.completedTimeRaw,
        x.orderAmount,
        x.filledAmount,
        x.orderPrice,
        x.orderCost,
        x.filledCost,
        x.commissionRatePercent,
        null,
        null,
        x.conversionBasis,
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
