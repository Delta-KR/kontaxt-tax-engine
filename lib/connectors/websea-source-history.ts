import { z } from "zod";
export const WEBSEA_SOURCE_PROVIDER = {
  origin: "https://oapi.websea.com",
  ordersPath: "/v1/spot/orders/history",
  fillsPath: "/v1/spot/order/trades",
  authentication: "https://webseaex.github.io/en/about/auth/",
  ordersDocumentation:
    "https://webseaex.github.io/en/spot-trade/order-history/",
  fillsDocumentation: "https://webseaex.github.io/en/spot-trade/order-trade/",
} as const;
export const WEBSEA_SOURCE_LIMITS = {
  orders: 100,
  details: 5,
  fills: 100,
  requests: 6,
  responseBytes: 1_000_000,
  totalBytes: 3_000_000,
  resultBytes: 2_000_000,
  durationMs: 30_000,
} as const;
export const WEBSEA_ORDER_FIELDS = [
  "order_id",
  "order_sn",
  "symbol",
  "ctime",
  "type",
  "side",
  "price",
  "number",
  "total_price",
  "deal_number",
  "deal_price",
  "status",
] as const;
export const WEBSEA_FILL_FIELDS = [
  "id",
  "ctime",
  "price",
  "number",
  "total_price",
  "fee",
] as const;
export const WEBSEA_SOURCE_NOTICE =
  "Websea 주문 첫 페이지 최대 100건과 앞 5개 주문의 체결을 주문당 최대 100건까지 조회해요. 전체 이력은 아니에요. 시장가 주문의 0은 자리표시 값일 수 있으며 시각의 시간대와 수수료 통화는 미확인으로 남겨요. 공식 서명 예제의 요청 문자열이 서로 일치하는 키만 조회할 수 있어요.";
const text = z
    .string()
    .max(256)
    .regex(/^[^\u0000-\u001f\u007f]*$/),
  scalar = text.nullable(),
  id = z.string().regex(/^(?:0|[1-9]\d{0,127})$/),
  serial = z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/),
  symbol = z
    .string()
    .regex(/^[A-Z0-9]{1,20}-[A-Z0-9]{1,20}$/)
    .refine((v) => v.split("-")[0] !== v.split("-")[1]),
  credential = z
    .string()
    .min(8)
    .max(512)
    .regex(/^[\x21-\x7e]+$/),
  decimal = z
    .string()
    .max(256)
    .regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/)
    .nullable();
export const webseaSourceHistoryRequestSchema = z
  .object({
    ownerId: z.string().guid(),
    exchangeSlug: z.literal("websea"),
    symbol,
    credentials: z.object({ apiKey: credential, secret: credential }).strict(),
    readOnlyConfirmation: z.literal(true),
  })
  .strict()
  .superRefine((q, ctx) => {
    if (
      [q.credentials.apiKey, q.credentials.secret].some((secret) =>
        q.symbol.includes(secret),
      )
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Scope contains credentials",
      });
  });
export type WebseaSourceHistoryRequest = z.infer<
  typeof webseaSourceHistoryRequestSchema
>;
const sourceFields = {
  rawJson: z.string().min(2).max(16_384),
  jsonNumberPaths: z.array(z.string().max(64)).max(32),
  missingFields: z.array(z.string().max(32)).max(32),
  omittedFieldCount: z.number().int().min(0).max(1000),
};
function projection(
  raw: string,
  paths: string[],
  missing: string[],
  fields: readonly string[],
) {
  try {
    const v = JSON.parse(raw);
    if (
      !v ||
      typeof v !== "object" ||
      Array.isArray(v) ||
      Object.keys(v).some(
        (k) => !fields.includes(k) || !scalar.safeParse(v[k]).success,
      ) ||
      JSON.stringify(missing) !==
        JSON.stringify(fields.filter((k) => !Object.hasOwn(v, k))) ||
      new Set(paths).size !== paths.length ||
      paths.some(
        (p) =>
          !Object.hasOwn(v, p.slice(1)) ||
          !p.startsWith("/") ||
          typeof v[p.slice(1)] !== "string" ||
          !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(v[p.slice(1)]),
      )
    )
      return null;
    return v as Record<string, string | null>;
  } catch {
    return null;
  }
}
export const webseaSourceFillSchema = z
  .object({
    row: z.number().int().min(0).max(99),
    sourceId: z.string().max(400),
    sourcePointer: z.string().regex(/^\/result\/trades\/\d{1,2}$/),
    sourceUnit: z.literal("execution"),
    tradeId: id,
    orderSn: serial,
    symbol,
    side: z.enum(["buy", "sell"]).nullable(),
    attribution: z.literal("parent-order"),
    sourceTimeRaw: scalar,
    timestamp: z.null(),
    price: decimal,
    amount: decimal,
    cost: decimal,
    fee: decimal,
    feeCurrency: z.null(),
    sourceAmountUnits: z.literal("unverified"),
    ...sourceFields,
  })
  .strict()
  .superRefine((r, ctx) => {
    const raw = projection(
        r.rawJson,
        r.jsonNumberPaths,
        r.missingFields,
        WEBSEA_FILL_FIELDS,
      ),
      fields = {
        id: r.tradeId,
        ctime: r.sourceTimeRaw,
        price: r.price,
        number: r.amount,
        total_price: r.cost,
        fee: r.fee,
      };
    if (
      !raw ||
      Object.entries(fields).some(([k, v]) => v !== (raw[k] ?? null)) ||
      r.sourcePointer !== `/result/trades/${r.row}`
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Inconsistent Websea fill",
      });
  });
const issue = z
  .enum([
    "scope-limit",
    "signature-conflict",
    "rate",
    "timeout",
    "size",
    "credentials",
    "invalid",
    "unavailable",
  ])
  .nullable();
export const webseaSourceOrderSchema = z
  .object({
    row: z.number().int().min(0).max(99),
    sourceId: z.string().max(300),
    sourcePointer: z.string().regex(/^\/result\/\d{1,2}$/),
    sourceUnit: z.literal("order"),
    orderId: id,
    orderSn: serial,
    symbol,
    sourceTimeRaw: scalar,
    timestamp: z.null(),
    orderTypeRaw: scalar,
    sideRaw: scalar,
    side: z.enum(["buy", "sell"]).nullable(),
    statusRaw: scalar,
    orderPrice: decimal,
    orderAmount: decimal,
    orderCost: decimal,
    filledAmount: decimal,
    averagePrice: decimal,
    sourceAmountUnits: z.literal("unverified"),
    detail: z
      .object({
        status: z.enum(["received", "failed", "not-requested"]),
        issue,
        attempted: z.boolean(),
        fillsReceived: z.number().int().min(0).max(5000).nullable(),
        fillsTruncated: z.boolean(),
      })
      .strict(),
    fills: z.array(webseaSourceFillSchema).max(100).nullable(),
    ...sourceFields,
  })
  .strict()
  .superRefine((r, ctx) => {
    const bad = () =>
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Inconsistent Websea order",
        }),
      raw = projection(
        r.rawJson,
        r.jsonNumberPaths,
        r.missingFields,
        WEBSEA_ORDER_FIELDS,
      ),
      fields = {
        order_id: r.orderId,
        order_sn: r.orderSn,
        symbol: r.symbol,
        ctime: r.sourceTimeRaw,
        type: r.orderTypeRaw,
        side: r.sideRaw,
        price: r.orderPrice,
        number: r.orderAmount,
        total_price: r.orderCost,
        deal_number: r.filledAmount,
        deal_price: r.averagePrice,
        status: r.statusRaw,
      };
    if (
      !raw ||
      Object.entries(fields).some(([k, v]) => v !== (raw[k] ?? null)) ||
      r.sourcePointer !== `/result/${r.row}` ||
      r.side !==
        (r.sideRaw === "buy" || r.sideRaw === "sell" ? r.sideRaw : null)
    )
      bad();
    if (r.detail.status === "received") {
      if (
        !r.detail.attempted ||
        r.detail.issue !== null ||
        r.fills === null ||
        r.detail.fillsReceived === null ||
        r.fills.length !== Math.min(100, r.detail.fillsReceived) ||
        r.detail.fillsTruncated !== r.detail.fillsReceived > 100
      )
        bad();
    } else if (
      r.fills !== null ||
      r.detail.fillsReceived !== null ||
      r.detail.fillsTruncated ||
      r.detail.issue === null ||
      (r.detail.status === "not-requested" && r.detail.attempted)
    )
      bad();
    if (r.fills) {
      if (new Set(r.fills.map((f) => f.tradeId)).size !== r.fills.length) bad();
      r.fills.forEach((f, i) => {
        if (
          f.row !== i ||
          f.orderSn !== r.orderSn ||
          f.symbol !== r.symbol ||
          f.side !== r.side ||
          f.sourceId !== `${r.sourceId}:trade:${f.tradeId}`
        )
          bad();
      });
    }
  });
export type WebseaSourceOrder = z.infer<typeof webseaSourceOrderSchema>;
export type WebseaSourceFill = z.infer<typeof webseaSourceFillSchema>;
export const webseaSourceHistoryResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    adapterId: z.literal("native:websea"),
    adapterVersion: z.literal("2026-09-16.1"),
    exchangeSlug: z.literal("websea"),
    ownerId: z.string().guid(),
    credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    scope: z
      .object({
        exchangeSlug: z.literal("websea"),
        symbol,
        limit: z.literal(100),
        detailsLimit: z.literal(5),
        fillsLimit: z.literal(100),
      })
      .strict(),
    requestedAt: z.string().datetime(),
    fetchedAt: z.string().datetime(),
    completedAt: z.string().datetime(),
    timestampBasis: z.literal("last-successful-source-response"),
    source: z
      .object({
        origin: z.literal(WEBSEA_SOURCE_PROVIDER.origin),
        ordersPath: z.literal(WEBSEA_SOURCE_PROVIDER.ordersPath),
        fillsPath: z.literal(WEBSEA_SOURCE_PROVIDER.fillsPath),
        authentication: z.literal(WEBSEA_SOURCE_PROVIDER.authentication),
        ordersDocumentation: z.literal(
          WEBSEA_SOURCE_PROVIDER.ordersDocumentation,
        ),
        fillsDocumentation: z.literal(
          WEBSEA_SOURCE_PROVIDER.fillsDocumentation,
        ),
        method: z.literal("GET"),
        signatureBasis: z.literal("ascii-official-preimages-agree"),
        accountOwnership: z.literal(
          "api-token-authenticated-not-independently-verified",
        ),
      })
      .strict(),
    sourceUnit: z.literal("order"),
    status: z.literal("single-page"),
    dateFilter: z.literal("not-applied"),
    permissionVerification: z.literal("not-verified"),
    connectorValidation: z.literal("synthetic-only"),
    economicValidation: z.literal("unverified"),
    taxImport: z.literal(false),
    retention: z.null(),
    numberEncoding: z.literal("source-number-text-with-json-pointers"),
    coverage: z
      .object({
        complete: z.literal(false),
        ordersReceived: z.number().int().min(0).max(100),
        pageLimitReached: z.boolean(),
        detailsRequested: z.number().int().min(0).max(5),
        detailsRead: z.number().int().min(0).max(5),
        detailsFailed: z.number().int().min(0).max(5),
        detailsNotRequested: z.number().int().min(0).max(100),
        fillsReceived: z.number().int().min(0).max(25000),
        fillsReturned: z.number().int().min(0).max(500),
        fillsTruncated: z.boolean(),
        providerHasMore: z.null(),
      })
      .strict(),
    requestsMade: z.number().int().min(1).max(6),
    providerBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    durationMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    records: z.array(webseaSourceOrderSchema).max(100),
  })
  .strict()
  .superRefine((r, ctx) => {
    const bad = () =>
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Inconsistent Websea result",
        }),
      c = r.coverage;
    if (
      c.ordersReceived !== r.records.length ||
      c.pageLimitReached !== (r.records.length === 100) ||
      c.detailsRequested !==
        r.records.filter((x) => x.detail.attempted).length ||
      r.requestsMade !== 1 + c.detailsRequested ||
      c.detailsRead !==
        r.records.filter((x) => x.detail.status === "received").length ||
      c.detailsFailed !==
        r.records.filter((x) => x.detail.status === "failed").length ||
      c.detailsNotRequested !==
        r.records.filter((x) => x.detail.status === "not-requested").length ||
      c.fillsReceived !==
        r.records.reduce((n, x) => n + (x.detail.fillsReceived ?? 0), 0) ||
      c.fillsReturned !==
        r.records.reduce((n, x) => n + (x.fills?.length ?? 0), 0) ||
      c.fillsTruncated !== c.fillsReceived > c.fillsReturned ||
      new Set(r.records.map((x) => x.orderSn)).size !== r.records.length ||
      new Set(r.records.map((x) => x.orderId)).size !== r.records.length ||
      Date.parse(r.completedAt) - Date.parse(r.requestedAt) !== r.durationMs ||
      Date.parse(r.fetchedAt) < Date.parse(r.requestedAt) ||
      Date.parse(r.fetchedAt) > Date.parse(r.completedAt)
    )
      bad();
    r.records.forEach((row, i) => {
      if (
        row.row !== i ||
        row.symbol !== r.scope.symbol ||
        row.sourceId !==
          `websea:${r.credentialFingerprint}:order:${row.orderSn}` ||
        (i >= 5 &&
          (row.detail.status !== "not-requested" ||
            row.detail.issue !== "scope-limit"))
      )
        bad();
    });
  });
export type WebseaSourceHistoryResult = z.infer<
  typeof webseaSourceHistoryResultSchema
>;
export function webseaSourceHistoryMatchesRequest(
  r: WebseaSourceHistoryResult,
  q: WebseaSourceHistoryRequest,
) {
  return r.ownerId === q.ownerId && r.scope.symbol === q.symbol;
}
export function webseaSourceHistoryJson(r: WebseaSourceHistoryResult) {
  return JSON.stringify(webseaSourceHistoryResultSchema.parse(r), null, 2);
}
export function webseaSourceHistoryCsv(input: WebseaSourceHistoryResult) {
  const r = webseaSourceHistoryResultSchema.parse(input),
    rows: unknown[][] = [
      ["exchange", "websea"],
      ["symbol", r.scope.symbol],
      ["owner_id", r.ownerId],
      ["requested_at", r.requestedAt],
      ["fetched_at", r.fetchedAt],
      ["completed_at", r.completedAt],
      ["timestamp_basis", r.timestampBasis],
      ["scope", JSON.stringify(r.scope)],
      ["source", JSON.stringify(r.source)],
      ["permission_verification", r.permissionVerification],
      ["connector_validation", r.connectorValidation],
      ["economic_validation", r.economicValidation],
      ["tax_import", r.taxImport],
      ["retention", "unknown"],
      ["coverage", JSON.stringify(r.coverage)],
      ["notice", WEBSEA_SOURCE_NOTICE],
      [],
      [
        "source_unit",
        "order_sn",
        "trade_id",
        "symbol",
        "side",
        "source_time",
        "quantity",
        "price",
        "total_price",
        "fee",
        "source_json",
      ],
    ];
  for (const order of r.records) {
    rows.push([
      "order",
      order.orderSn,
      null,
      order.symbol,
      order.side,
      order.sourceTimeRaw,
      order.orderAmount,
      order.orderPrice,
      order.orderCost,
      null,
      JSON.stringify(order),
    ]);
    for (const fill of order.fills ?? [])
      rows.push([
        "execution",
        order.orderSn,
        fill.tradeId,
        fill.symbol,
        fill.side,
        fill.sourceTimeRaw,
        fill.amount,
        fill.price,
        fill.cost,
        fill.fee,
        JSON.stringify(fill),
      ]);
  }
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
