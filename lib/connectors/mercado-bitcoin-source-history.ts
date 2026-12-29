import { z } from "zod";

export const MERCADO_BITCOIN_SOURCE_VERSION = "2026-09-21.1";
export const MERCADO_BITCOIN_SOURCE_PROVIDER = {
  origin: "https://api.mercadobitcoin.net",
  path: "/api/v4/accounts/{accountId}/orders",
  accountsPath: "/api/v4/accounts",
  authenticationPath: "/api/v4/oauth2/token",
  documentation: "https://api.mercadobitcoin.net/api/v4/docs",
} as const;
export const MERCADO_BITCOIN_SOURCE_LIMITS = {
  records: 100,
  accounts: 100,
  requests: 3,
  tokenBytes: 16_384,
  accountsBytes: 65_536,
  responseBytes: 1_000_000,
  providerBytes: 1_081_920,
  resultBytes: 2_000_000,
  durationMs: 30_000,
} as const;
export const MERCADO_BITCOIN_SOURCE_FIELDS = [
  "id",
  "instrument",
  "qty",
  "filledQty",
  "side",
  "status",
  "type",
  "limitPrice",
  "stopPrice",
  "created_at",
  "created_at_microseconds",
  "updated_at",
  "updated_at_microseconds",
  "external_id",
] as const;
export const MERCADO_BITCOIN_SOURCE_NUMBER_FIELDS = [
  "limitPrice",
  "stopPrice",
  "created_at",
  "created_at_microseconds",
  "updated_at",
  "updated_at_microseconds",
] as const;
export const MERCADO_BITCOIN_SOURCE_NOTICE =
  "Mercado Bitcoin 계정과 거래쌍 하나에서 체결이 있는 최근 주문을 최대 100건 조회해요. 전체 이력은 아니며 주문별 누적 체결량을 원문으로 남겨요. 개별 체결·수수료를 계산하거나 세금 장부에 반영하지 않아요.";
const symbol = z
  .string()
  .regex(/^[A-Z0-9]{1,40}-[A-Z0-9]{1,40}$/)
  .refine((s) => s.split("-")[0] !== s.split("-")[1]);
const scalar = z
  .string()
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]*$/)
  .nullable();
const identifier = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\u0000-\u001f\u007f]*$/);
// Application path-segment bound, not a provider assertion about ID format.
const accountId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\u0000-\u0020\u007f/\\?#%]+$/)
  .refine((s) => s !== "." && s !== "..");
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
export const mercadoBitcoinSourceHistoryRequestSchema = z
  .object({
    ownerId: z.string().guid(),
    exchangeSlug: z.literal("mercado-bitcoin"),
    symbol,
    accountId: accountId.optional(),
    credentials: z.object({ apiKey: credential, secret: credential }).strict(),
    readOnlyConfirmation: z.literal(true),
  })
  .strict()
  .superRefine((q, ctx) => {
    if (
      [q.symbol, q.accountId ?? ""].some((v) =>
        [q.credentials.apiKey, q.credentials.secret].some((s) => v.includes(s)),
      )
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Scope contains credentials",
      });
  });
export type MercadoBitcoinSourceHistoryRequest = z.infer<
  typeof mercadoBitcoinSourceHistoryRequestSchema
>;
export const mercadoBitcoinSourceHistoryRecordSchema = z
  .object({
    row: z.number().int().min(0).max(99),
    sourceId: z.string().max(400),
    sourcePointer: z.string().regex(/^\/items\/(?:[0-9]|[1-9][0-9])$/),
    sourceUnit: z.literal("order"),
    orderId: identifier,
    symbol,
    sideRaw: scalar,
    side: z.enum(["buy", "sell"]).nullable(),
    statusRaw: scalar,
    orderTypeRaw: scalar,
    orderAmount: decimal,
    filledAmount: decimal,
    limitPrice: decimal,
    stopPrice: decimal,
    sourceTimeRaw: decimal,
    updatedTimeRaw: decimal,
    createdAtMicrosecondsRaw: decimal,
    updatedAtMicrosecondsRaw: decimal,
    externalId: scalar,
    timestamp: z.null(),
    timeBasis: z.literal("raw-utc-order-timestamps"),
    fee: z.null(),
    feeCurrency: z.null(),
    rawJson: z.string().min(2).max(16_384),
    jsonNumberPaths: z
      .array(z.string().max(64))
      .max(MERCADO_BITCOIN_SOURCE_FIELDS.length),
    missingFields: z
      .array(z.enum(MERCADO_BITCOIN_SOURCE_FIELDS))
      .max(MERCADO_BITCOIN_SOURCE_FIELDS.length),
    omittedFieldCount: z.number().int().min(0).max(1000),
  })
  .strict()
  .superRefine((r, ctx) => {
    const bad = () =>
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Inconsistent Mercado Bitcoin order",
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
          !(MERCADO_BITCOIN_SOURCE_FIELDS as readonly string[]).includes(k) ||
          !scalar.safeParse(v).success,
      )
    ) {
      bad();
      return;
    }
    const fields = {
      id: r.orderId,
      instrument: r.symbol,
      side: r.sideRaw,
      status: r.statusRaw,
      type: r.orderTypeRaw,
      qty: r.orderAmount,
      filledQty: r.filledAmount,
      limitPrice: r.limitPrice,
      stopPrice: r.stopPrice,
      created_at: r.sourceTimeRaw,
      updated_at: r.updatedTimeRaw,
      created_at_microseconds: r.createdAtMicrosecondsRaw,
      updated_at_microseconds: r.updatedAtMicrosecondsRaw,
      external_id: r.externalId,
    };
    const expectedNumberPaths = MERCADO_BITCOIN_SOURCE_NUMBER_FIELDS.filter(
      (key) => typeof raw[key] === "string",
    ).map((key) => "/" + key);
    if (
      Object.entries(fields).some(([k, v]) => v !== (raw[k] ?? null)) ||
      r.sourcePointer !== "/items/" + r.row ||
      r.side !==
        (r.sideRaw === "buy" || r.sideRaw === "sell" ? r.sideRaw : null) ||
      JSON.stringify(r.missingFields) !==
        JSON.stringify(
          MERCADO_BITCOIN_SOURCE_FIELDS.filter((k) => !Object.hasOwn(raw, k)),
        ) ||
      JSON.stringify(r.jsonNumberPaths) !==
        JSON.stringify(expectedNumberPaths) ||
      r.jsonNumberPaths.some(
        (p) =>
          !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(
            raw[p.slice(1)]!,
          ),
      )
    )
      bad();
  });
export type MercadoBitcoinSourceHistoryRecord = z.infer<
  typeof mercadoBitcoinSourceHistoryRecordSchema
>;
export const mercadoBitcoinSourceHistoryResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    adapterVersion: z.literal(MERCADO_BITCOIN_SOURCE_VERSION),
    adapterId: z.literal("native:mercado-bitcoin"),
    ownerId: z.string().guid(),
    exchangeSlug: z.literal("mercado-bitcoin"),
    credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    scope: z
      .object({
        exchangeSlug: z.literal("mercado-bitcoin"),
        symbol,
        accountId,
        requestedAccountId: accountId.nullable(),
        hasExecutions: z.literal(true),
        limit: z.literal(100),
      })
      .strict(),
    requestedAt: z.string().datetime(),
    fetchedAt: z.string().datetime(),
    source: z
      .object({
        origin: z.literal(MERCADO_BITCOIN_SOURCE_PROVIDER.origin),
        path: z.literal(MERCADO_BITCOIN_SOURCE_PROVIDER.path),
        accountsPath: z.literal(MERCADO_BITCOIN_SOURCE_PROVIDER.accountsPath),
        authenticationPath: z.literal(
          MERCADO_BITCOIN_SOURCE_PROVIDER.authenticationPath,
        ),
        documentation: z.literal(MERCADO_BITCOIN_SOURCE_PROVIDER.documentation),
        method: z.literal("GET"),
        authenticationBasis: z.literal(
          "specific-generated-authorize-operation",
        ),
        authenticationCaveat: z.literal(
          "overview-excludes-oauth2-token-from-api-v4",
        ),
        accountOwnership: z.literal(
          "returned-by-authenticated-accounts-endpoint",
        ),
        accountSelection: z.enum([
          "only-returned-account",
          "explicit-returned-account",
        ]),
        accountCount: z
          .number()
          .int()
          .min(1)
          .max(MERCADO_BITCOIN_SOURCE_LIMITS.accounts),
        ordering: z.literal("most-recent-first"),
      })
      .strict(),
    sourceUnit: z.literal("order"),
    status: z.literal("single-response"),
    coverage: z.literal("incomplete"),
    dateFilter: z.literal("not-applied"),
    permissionVerification: z.literal("not-verified"),
    connectorValidation: z.literal("synthetic-only"),
    economicValidation: z.literal("unverified"),
    taxImport: z.literal(false),
    retention: z.null(),
    pagination: z.null(),
    providerHasMore: z.null(),
    nextPage: z.null(),
    recordLimitReached: z.boolean(),
    recordsTruncated: z.literal(false),
    recordsReceived: z.number().int().min(0).max(100),
    requestsMade: z.literal(3),
    providerBytes: z
      .number()
      .int()
      .min(0)
      .max(MERCADO_BITCOIN_SOURCE_LIMITS.providerBytes),
    durationMs: z
      .number()
      .int()
      .min(0)
      .max(MERCADO_BITCOIN_SOURCE_LIMITS.durationMs),
    numberEncoding: z.literal("source-number-text-with-json-pointers"),
    records: z.array(mercadoBitcoinSourceHistoryRecordSchema).max(100),
  })
  .strict()
  .superRefine((r, ctx) => {
    const bad = () =>
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Inconsistent Mercado Bitcoin scope",
      });
    if (
      r.recordsReceived !== r.records.length ||
      r.recordLimitReached !== (r.records.length === 100) ||
      Date.parse(r.fetchedAt) - Date.parse(r.requestedAt) !== r.durationMs ||
      new Set(r.records.map((x) => x.orderId)).size !== r.records.length ||
      (r.source.accountSelection === "only-returned-account"
        ? r.source.accountCount !== 1 || r.scope.requestedAccountId !== null
        : r.scope.requestedAccountId !== r.scope.accountId)
    )
      bad();
    r.records.forEach((x, i) => {
      if (
        x.row !== i ||
        x.symbol !== r.scope.symbol ||
        x.sourceId !==
          `mercado-bitcoin:${r.credentialFingerprint}:${x.symbol}:order:${x.orderId}`
      )
        bad();
    });
  });
export type MercadoBitcoinSourceHistoryResult = z.infer<
  typeof mercadoBitcoinSourceHistoryResultSchema
>;
export function mercadoBitcoinSourceHistoryMatchesRequest(
  r: MercadoBitcoinSourceHistoryResult,
  q: MercadoBitcoinSourceHistoryRequest,
) {
  return (
    r.ownerId === q.ownerId &&
    r.exchangeSlug === q.exchangeSlug &&
    r.scope.symbol === q.symbol &&
    r.scope.requestedAccountId === (q.accountId ?? null) &&
    (q.accountId === undefined
      ? r.source.accountSelection === "only-returned-account" &&
        r.source.accountCount === 1
      : r.scope.accountId === q.accountId &&
        r.source.accountSelection === "explicit-returned-account")
  );
}
export function mercadoBitcoinSourceHistoryJson(
  r: MercadoBitcoinSourceHistoryResult,
) {
  return JSON.stringify(
    mercadoBitcoinSourceHistoryResultSchema.parse(r),
    null,
    2,
  );
}
export function mercadoBitcoinSourceHistoryCsv(
  input: MercadoBitcoinSourceHistoryResult,
) {
  const r = mercadoBitcoinSourceHistoryResultSchema.parse(input);
  const rows: unknown[][] = [
    ["exchange", r.exchangeSlug],
    ["owner_id", r.ownerId],
    ["scope", JSON.stringify(r.scope)],
    ["requested_at", r.requestedAt],
    ["fetched_at", r.fetchedAt],
    ["source", JSON.stringify(r.source)],
    ["coverage", r.coverage],
    ["date_filter", r.dateFilter],
    ["record_limit_reached", r.recordLimitReached],
    ["provider_has_more", "unknown"],
    ["connector_validation", r.connectorValidation],
    ["permission_verification", r.permissionVerification],
    ["economic_validation", r.economicValidation],
    ["tax_import", false],
    ["retention", "unknown"],
    ["notice", MERCADO_BITCOIN_SOURCE_NOTICE],
    [],
    [
      "source_id",
      "order_id",
      "symbol",
      "side",
      "status",
      "order_amount",
      "filled_amount",
      "limit_price",
      "stop_price",
      "created_at_raw",
      "updated_at_raw",
      "created_at_microseconds_raw",
      "updated_at_microseconds_raw",
      "source_json",
    ],
    ...r.records.map((x) => [
      x.sourceId,
      x.orderId,
      x.symbol,
      x.sideRaw,
      x.statusRaw,
      x.orderAmount,
      x.filledAmount,
      x.limitPrice,
      x.stopPrice,
      x.sourceTimeRaw,
      x.updatedTimeRaw,
      x.createdAtMicrosecondsRaw,
      x.updatedAtMicrosecondsRaw,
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
