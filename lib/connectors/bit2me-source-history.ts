import { z } from "zod";

export const BIT2ME_SOURCE_HISTORY_PROVIDER = {
  id: "bit2me",
  name: "Bit2Me",
  adapterId: "native:bit2me",
  adapterVersion: "2026-09-10.1",
  origin: "https://gateway.bit2me.com",
  privatePath: "/v1/trading/trade",
  sourceUnit: "execution",
  credentials: ["apiKey", "secret"],
  maxDays: 31,
  allowCurrentDay: false,
  retentionDays: null,
  authEligibility:
    "A verified personal Bit2Me account API key with Read permission. Trade and Withdraw permissions are not needed. No session or wallet credentials.",
  documentation: [
    "https://api.bit2me.com/openapi/trading-spot-rest.json",
    "https://github.com/bit2me-devs/trading-spot-samples/blob/a9ebe33cd63af447a906a58e845bfb79a09d0117/node/auth/rest.js",
    "https://github.com/bit2me-devs/bit2me-mcp/blob/b3c6df67fc409f4320f3bf78f6dbbe10391e9ce3/src/services/bit2me-build.ts",
  ],
} as const;
export const BIT2ME_SOURCE_HISTORY_LIMITS = {
  maxRecords: 50,
  maxRequests: 1,
  maxDays: 31,
  maxDurationMs: 30_000,
  requestTimeoutMs: 8_000,
  maxResponseBytes: 1_000_000,
  maxProviderBytes: 1_000_000,
  maxResultBytes: 2_000_000,
} as const;
export const BIT2ME_SOURCE_HISTORY_NOTICE =
  "Bit2Me 체결 원자료를 거래쌍 하나당 첫 페이지의 최대 50건 확인해요. 거래소에 기록된 생성 시각으로 기간을 대조하며, 시각이 없는 항목은 기간을 확인할 수 없어요. 원본 수량·통화·수수료를 보존하고 세금 계산에는 반영하지 않아요.";
const symbol = z
  .string()
  .regex(/^[A-Z0-9]{1,20}\/[A-Z0-9]{1,20}$/)
  .refine((v) => v.split("/")[0] !== v.split("/")[1]);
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
export const bit2meSourceHistoryScopeSchema = z
  .object({
    exchangeSlug: z.literal("bit2me"),
    symbol,
    startDate: z.string().date(),
    endDate: z.string().date(),
  })
  .strict();
export const bit2meSourceHistoryRequestSchema = bit2meSourceHistoryScopeSchema
  .extend({
    ownerId: z.string().guid(),
    credentials: z.object({ apiKey: credential, secret: credential }).strict(),
    readOnlyConfirmation: z.literal(true),
  })
  .strict();
export type Bit2meSourceHistoryScope = z.infer<
  typeof bit2meSourceHistoryScopeSchema
>;
export type Bit2meSourceHistoryRequest = z.infer<
  typeof bit2meSourceHistoryRequestSchema
>;
const DAY = 86_400_000,
  KST = 9 * 3_600_000;
export function bit2meSourceHistoryTimeRange(
  scope: Bit2meSourceHistoryScope,
  now = Date.now(),
) {
  if (
    !Number.isSafeInteger(now) ||
    now <= 0 ||
    now > 8_640_000_000_000_000 - 100 * DAY ||
    !bit2meSourceHistoryScopeSchema.strip().safeParse(scope).success
  )
    return null;
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`),
    endTime = Date.parse(`${scope.endDate}T00:00:00+09:00`) + DAY - 1;
  const today = Math.floor((now + KST) / DAY) * DAY - KST;
  if (
    !Number.isSafeInteger(startTime) ||
    !Number.isSafeInteger(endTime) ||
    startTime < 0 ||
    endTime < startTime ||
    endTime - startTime >= 31 * DAY ||
    endTime >= today
  )
    return null;
  return { startTime, endTime };
}
/** ISO calendar/time validation, with explicit zone; never interprets bare numeric timestamps. */
export function bit2meSourceTimestamp(value: string): number | null {
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value,
    ) ||
    !z.string().datetime({ offset: true, precision: null }).safeParse(value)
      .success
  )
    return null;
  const timestamp = Date.parse(value);
  return Number.isSafeInteger(timestamp) && timestamp >= 0 ? timestamp : null;
}
const rawFields = {
  rawJson: z.string().min(2).max(65_536),
  jsonNumberPaths: z.array(z.string().max(1024)).max(2048),
};
const recordSchema = z
  .object({
    sourceId: z.string().regex(/^bit2me:execution:[0-9a-f]{64}$/),
    sourceUnit: z.literal("execution"),
    tradeId: z.string().guid(),
    orderId: z.string().guid().nullable(),
    symbol,
    side: z.enum(["buy", "sell"]).nullable(),
    orderTypeRaw: text.nullable(),
    clientOrderId: text.nullable(),
    sourceTimeRaw: text.nullable(),
    timestamp: z.number().int().safe().nonnegative().nullable(),
    timeBasis: z.literal("trade-created-at"),
    price: decimal.nullable(),
    priceCurrency: text.nullable(),
    amount: decimal.nullable(),
    amountCurrency: text.nullable(),
    cost: decimal.nullable(),
    costCurrency: text.nullable(),
    costCurrencyBasis: z.literal("documented-quote-currency"),
    fee: decimal.nullable(),
    feeCurrency: text.nullable(),
    isMaker: z.boolean().nullable(),
    ...rawFields,
  })
  .strict();
export type Bit2meSourceHistoryRecord = z.infer<typeof recordSchema>;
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
            !/(?:^|[_-])(?:api[_-]?key|secret|secret[_-]?key|sign|signature|authorization|cookie|password|passphrase|private[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token)$/i.test(
              key,
            ) &&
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

export const bit2meSourceHistoryResultSchema = z
  .object({
    ownerId: z.string().guid(),
    exchangeSlug: z.literal("bit2me"),
    scope: bit2meSourceHistoryScopeSchema,
    requestedAt: z.string().datetime(),
    fetchedAt: z.string().datetime(),
    adapterId: z.literal("native:bit2me"),
    adapterVersion: z.literal("2026-09-10.1"),
    credentialFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    status: z.literal("unverified"),
    normalization: z.literal("source-fields-unverified"),
    sourceUnit: z.literal("execution"),
    taxImport: z.literal(false),
    source: z
      .object({
        origin: z.literal(BIT2ME_SOURCE_HISTORY_PROVIDER.origin),
        method: z.literal("GET"),
        path: z.literal(BIT2ME_SOURCE_HISTORY_PROVIDER.privatePath),
        symbolBasis: z.literal("request-filter-and-source-symbol"),
        queryTimeUnit: z.literal("ISO8601"),
        timeBasis: z.literal("trade-created-at"),
        startTime: z.number().int().safe().nonnegative(),
        endTime: z.number().int().safe().nonnegative(),
      })
      .strict(),
    coverage: z
      .object({
        mode: z.literal("first-page"),
        upstreamLimit: z.literal(50),
        offset: z.literal(0),
        reportedCount: z
          .string()
          .max(256)
          .regex(/^(?:0|[1-9]\d*)$/)
          .nullable(),
        recordsReceived: z.number().int().min(0).max(50),
        recordsReturned: z.number().int().min(0).max(50),
        recordsOutsideRange: z.number().int().min(0).max(50),
        recordsUnknownTime: z.number().int().min(0).max(50),
        truncated: z.boolean(),
        hasMore: z.boolean().nullable(),
        complete: z.literal(false),
        timeFilter: z.literal("provider-query-and-local-known-time"),
        ordering: z.literal("unspecified"),
        retentionDays: z.null(),
        pagination: z.literal("offset-not-followed"),
      })
      .strict(),
    records: z.array(recordSchema).max(50),
    page: z.object(rawFields).strict(),
    stats: z
      .object({
        requestsMade: z.literal(1),
        responseBytes: z.number().int().min(0).max(1_000_000),
        durationMs: z.number().int().min(0).max(30_000),
      })
      .strict(),
  })
  .strict()
  .superRefine((r, ctx) => {
    const issue = () =>
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Inconsistent Bit2Me source scope",
      });
    const range = bit2meSourceHistoryTimeRange(
        r.scope,
        Date.parse(r.requestedAt),
      ),
      elapsed = Date.parse(r.fetchedAt) - Date.parse(r.requestedAt);
    const c = r.coverage,
      count = c.reportedCount === null ? null : BigInt(c.reportedCount),
      hasMore = count === null ? null : count > BigInt(c.recordsReceived);
    if (
      !range ||
      range.startTime !== r.source.startTime ||
      range.endTime !== r.source.endTime ||
      elapsed < 0 ||
      elapsed > 30_000 ||
      elapsed !== r.stats.durationMs ||
      c.recordsReturned !== r.records.length ||
      c.recordsReceived !== c.recordsReturned + c.recordsOutsideRange ||
      c.recordsUnknownTime !==
        r.records.filter((x) => x.timestamp === null).length ||
      (count !== null && count < BigInt(c.recordsReceived)) ||
      c.hasMore !== hasMore ||
      c.truncated !==
        (hasMore === true || (hasMore === null && c.recordsReceived === 50)) ||
      new Set(r.records.map((x) => x.sourceId)).size !== r.records.length ||
      new Set(r.records.map((x) => x.tradeId.toLowerCase())).size !==
        r.records.length
    )
      issue();
    const page = rawObject(r.page.rawJson, r.page.jsonNumberPaths);
    if (
      !page ||
      Object.hasOwn(page, "data") ||
      (page.count ?? null) !== c.reportedCount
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
        ["id", "tradeId"],
        ["orderId", "orderId"],
        ["side", "side"],
        ["orderType", "orderTypeRaw"],
        ["clientOrderId", "clientOrderId"],
        ["createdAt", "sourceTimeRaw"],
        ["price", "price"],
        ["priceCurrency", "priceCurrency"],
        ["amount", "amount"],
        ["amountCurrency", "amountCurrency"],
        ["cost", "cost"],
        ["feeAmount", "fee"],
        ["feeCurrency", "feeCurrency"],
        ["isMaker", "isMaker"],
      ] as const)
        if ((raw[source] ?? null) !== record[field]) issue();
      const timestamp =
        record.sourceTimeRaw === null
          ? null
          : bit2meSourceTimestamp(record.sourceTimeRaw);
      if (
        (record.sourceTimeRaw !== null && timestamp === null) ||
        timestamp !== record.timestamp ||
        (timestamp !== null &&
          (timestamp < r.source.startTime || timestamp > r.source.endTime)) ||
        record.costCurrency !==
          (record.cost === null ? null : record.symbol.split("/")[1])
      )
        issue();
    }
    if (
      new TextEncoder().encode(JSON.stringify(r)).byteLength >
      BIT2ME_SOURCE_HISTORY_LIMITS.maxResultBytes
    )
      issue();
  });
export type Bit2meSourceHistoryResult = z.infer<
  typeof bit2meSourceHistoryResultSchema
>;
export type Bit2meSourceHistoryActionResult =
  | { ok: true; result: Bit2meSourceHistoryResult }
  | { ok: false; error: string; retryAt?: number };
export function bit2meSourceHistoryMatchesRequest(
  r: Bit2meSourceHistoryResult,
  q: Bit2meSourceHistoryRequest,
) {
  return (
    r.ownerId === q.ownerId &&
    r.exchangeSlug === q.exchangeSlug &&
    r.scope.symbol === q.symbol &&
    r.scope.startDate === q.startDate &&
    r.scope.endDate === q.endDate
  );
}
export function bit2meSourceHistoryJson(r: Bit2meSourceHistoryResult): string {
  return JSON.stringify(bit2meSourceHistoryResultSchema.parse(r), null, 2);
}
function cell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  const safe = /^[=+\-@\t\r\n]|^\d|^\.\d/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}
export function bit2meSourceHistoryCsv(
  value: Bit2meSourceHistoryResult,
): string {
  const r = bit2meSourceHistoryResultSchema.parse(value);
  const rows: unknown[][] = [
    ["owner_id", r.ownerId],
    ["exchange", r.exchangeSlug],
    ["symbol", r.scope.symbol],
    ["query_start_date_kst", r.scope.startDate],
    ["query_end_date_kst", r.scope.endDate],
    ["source_unit", "execution"],
    ["time_basis", "trade-created-at"],
    ["tax_import", "false"],
    ["coverage", JSON.stringify(r.coverage)],
    ["notice", BIT2ME_SOURCE_HISTORY_NOTICE],
    [],
    [
      "source_id",
      "trade_id",
      "order_id",
      "side",
      "order_type",
      "client_order_id",
      "source_time_raw",
      "timestamp_ms",
      "time_basis",
      "price",
      "price_currency",
      "amount",
      "amount_currency",
      "cost",
      "cost_currency",
      "cost_currency_basis",
      "fee",
      "fee_currency",
      "is_maker",
      "raw_json",
      "json_number_paths",
    ],
    ...r.records.map((x) => [
      x.sourceId,
      x.tradeId,
      x.orderId,
      x.side,
      x.orderTypeRaw,
      x.clientOrderId,
      x.sourceTimeRaw,
      x.timestamp,
      x.timeBasis,
      x.price,
      x.priceCurrency,
      x.amount,
      x.amountCurrency,
      x.cost,
      x.costCurrency,
      x.costCurrencyBasis,
      x.fee,
      x.feeCurrency,
      x.isMaker,
      x.rawJson,
      JSON.stringify(x.jsonNumberPaths),
    ]),
  ];
  return rows.map((row) => row.map(cell).join(",")).join("\r\n");
}
