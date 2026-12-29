import { z } from "zod";
import { spotApiCapability } from "@/lib/exchanges/spot-api-capabilities";

export const SPOT_HISTORY_MAX_RECORDS = 100;
export const SPOT_HISTORY_MAX_DAYS = 31;
export const SPOT_HISTORY_MAX_RESULT_BYTES = 2 * 1024 * 1024;
const DAY = 86_400_000;
// Exchange /fills cursors are native trade IDs. Keep them as exact text.
const coinbaseCursor = z.string().regex(/^(?:0|[1-9]\d{0,255})$/);
// HTX pagination uses native match-record id, not trade-id. IDs are not ordered.
const htxCursor = z.string().regex(/^(?:0|[1-9]\d{0,255})$/);
/** Provider endpoint limits, independent of whether native fields can enter a ledger. */
export function spotHistoryLimits(exchangeSlug: string): { maxDays: number; historyDays?: number; historyMonths?: number } {
  return exchangeSlug === "bitvavo" ? { maxDays: 1 }
    : exchangeSlug === "bingx" ? { maxDays: 7, historyDays: 7 }
    : exchangeSlug === "gate" ? { maxDays: 30 }
    : exchangeSlug === "htx" ? { maxDays: 2, historyDays: 120 }
    : exchangeSlug === "crypto-com-exchange" ? { maxDays: SPOT_HISTORY_MAX_DAYS, historyMonths: 6 }
    : exchangeSlug === "bitopro" ? { maxDays: SPOT_HISTORY_MAX_DAYS, historyDays: 90 }
      : { maxDays: SPOT_HISTORY_MAX_DAYS };
}
export function spotHistoryProviderTimeFilter(adapterId: string) {
  if (["bitopro", "whitebit", "bitvavo", "coinbaseexchange", "gate", "htx", "cryptocom", "bitfinex", "bingx", "tokocrypto"].includes(adapterId)) return "from-to-requested-unverified" as const;
  return ["bitso", "coincheck"].includes(adapterId)
    ? "none-local-filter-only" as const : "since-requested-unverified" as const;
}
const identifier = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => !/[\u0000-\u001f\u007f]/.test(s));
const credential = z
  .string()
  .min(1)
  .max(4096)
  .refine((s) => !s.includes("\u0000"));
export const spotHistoryScopeSchema = z
  .object({
    exchangeSlug: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9-]+$/),
    symbol: z.string().regex(/^[A-Z0-9._-]{1,32}\/[A-Z0-9._-]{1,32}$/),
    startDate: z.string().date(),
    endDate: z.string().date(),
  })
  .strict();
export const spotHistoryRequestSchema = spotHistoryScopeSchema
  .extend({
    ownerId: z.string().guid(),
    credentials: z
      .object({
        apiKey: credential.optional(),
        secret: credential.optional(),
        password: credential.optional(),
        uid: credential.optional(),
      })
      .strict(),
    // User acknowledgement, never evidence of granted API-key scopes.
    readOnlyConfirmation: z.literal(true),
    coinbaseAfter: coinbaseCursor.optional(),
    htxFrom: htxCursor.optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (input.coinbaseAfter !== undefined && input.exchangeSlug !== "coinbase-exchange")
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "This cursor belongs to Coinbase Exchange." });
    if (input.htxFrom !== undefined && input.exchangeSlug !== "htx")
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "This cursor belongs to HTX." });
    const capability = spotApiCapability(input.exchangeSlug);
    if (capability.status !== "experimental") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Use a supported experimental provider.",
      });
      return;
    }
    if (
      capability.credentials.some((key) => !input.credentials[key]) ||
      Object.keys(input.credentials).some(
        (key) =>
          !capability.credentials.includes(
            key as keyof typeof input.credentials,
          ),
      )
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Credential fields do not match the provider.",
      });
    }
    for (const [key, value] of Object.entries(input.credentials)) {
      if (value === undefined) continue;
      const apiPem = capability.secretFormat === "api-ec-pem" && key === "secret";
      if (apiPem) {
        if (!/^-----BEGIN[ ]EC PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END EC PRIVATE KEY-----\r?\n?$/.test(value))
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Use a Coinbase ECDSA API signing key in PEM format." });
      } else if (/[\r\n]/.test(value) || /-----BEGIN .*PRIVATE KEY-----/.test(value)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "This provider requires an opaque API credential." });
      }
    }
    if (capability.secretFormat === "api-ec-pem" &&
        !/^organizations\/[A-Za-z0-9-]+\/apiKeys\/[A-Za-z0-9-]+$/.test(input.credentials.apiKey ?? ""))
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Use the Coinbase CDP API key name." });
  });
export type SpotHistoryScope = z.infer<typeof spotHistoryScopeSchema>;
export type SpotHistoryRequest = z.infer<typeof spotHistoryRequestSchema>;

/** Calendar-month retention, clamped at month end in the selected KST calendar.
 * Six months is not a constant 180-day interval. Only complete dates are offered. */
export function spotHistoryRetentionStart(exchangeSlug: string, now = Date.now()): number | null {
  const limits = spotHistoryLimits(exchangeSlug);
  if (limits.historyDays !== undefined) return now - limits.historyDays * DAY;
  if (limits.historyMonths === undefined) return null;
  const date = new Date(now + 9 * 3_600_000), day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() - limits.historyMonths);
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return date.getTime() - 9 * 3_600_000;
}
export function spotHistoryEarliestStartDate(exchangeSlug: string, now = Date.now()): string | undefined {
  const start = spotHistoryRetentionStart(exchangeSlug, now);
  return start === null ? undefined : new Date(Math.ceil((start + 9 * 3_600_000) / DAY) * DAY).toISOString().slice(0, 10);
}

export function spotHistoryTimeRange(
  scope: SpotHistoryScope,
  now = Date.now(),
) {
  if (
    !spotHistoryScopeSchema.strip().safeParse(scope).success ||
    !Number.isSafeInteger(now)
  )
    return null;
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const endTime = Date.parse(`${scope.endDate}T00:00:00+09:00`) + DAY - 1;
  const limits = spotHistoryLimits(scope.exchangeSlug);
  const retentionStart = spotHistoryRetentionStart(scope.exchangeSlug, now);
  if (
    !Number.isSafeInteger(startTime) ||
    !Number.isSafeInteger(endTime) ||
    startTime < 0 ||
    endTime < startTime ||
    endTime - startTime >= limits.maxDays * DAY ||
    (retentionStart !== null && startTime < retentionStart) ||
    endTime >= now
  )
    return null;
  return { startTime, endTime };
}

const decimalText = z
  .string()
  .max(256)
  .regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/)
  .nullable();
const optionalText = identifier.nullable();
export const spotHistoryRecordSchema = z
  .object({
    // Page position preserves duplicate fills. No guessed account or trade identity.
    row: z
      .number()
      .int()
      .min(0)
      .max(SPOT_HISTORY_MAX_RECORDS - 1),
    id: optionalText,
    orderId: optionalText,
    timestamp: z.number().int().safe().nonnegative(),
    symbol: identifier,
    side: z.enum(["buy", "sell"]).nullable(),
    price: decimalText,
    amount: decimalText,
    cost: decimalText,
    fees: z
      .array(z.object({ currency: optionalText, cost: decimalText }).strict())
      .max(20),
    normalization: z.literal("ccxt-unverified"),
    // Selected original trade row, encoded as JSON. Every JSON numeric token is
    // stored as exact text; JSON pointers identify which strings were numbers.
    rawJson: z.string().max(65_536).nullable(),
    jsonNumberPaths: z.array(z.string().max(1024)).max(2048),
    rawStatus: z.enum(["source-row", "unavailable"]),
    // Bitvavo's GET /order proves the user's direction without changing the
    // original /trades row. The signed receipt binds this complete source too.
    orderEvidence: z.object({
      rawJson: z.string().min(2).max(65_536),
      jsonNumberPaths: z.array(z.string().max(1024)).max(2048),
    }).strict().optional(),
  })
  .strict()
  .refine((row) =>
    row.rawStatus === "source-row"
      ? row.rawJson !== null
      : row.rawJson === null && row.jsonNumberPaths.length === 0,
  );
export type SpotHistoryRecord = z.infer<typeof spotHistoryRecordSchema>;

export const spotHistoryResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    ownerId: z.string().guid(),
    exchangeSlug: z.string().min(1).max(64),
    adapterId: identifier,
    adapterVersion: z.literal("4.5.78"),
    credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    scope: spotHistoryScopeSchema,
    requestedRange: z
      .object({
        startTime: z.number().int().safe(),
        endTime: z.number().int().safe(),
      })
      .strict(),
    requestedAt: z.string().datetime(),
    fetchedAt: z.string().datetime(),
    status: z.literal("single-page"),
    providerTimeFilter: z.enum(["since-requested-unverified", "none-local-filter-only", "from-to-requested-unverified"]),
    coverage: z.literal("unverified"),
    permissionVerification: z.enum(["not-verified", "read-only-verified"]),
    connectorValidation: z.literal("synthetic-only"),
    economicValidation: z.literal("unverified"),
    taxImport: z.literal(false),
    numberEncoding: z.literal("source-number-text-with-json-pointers"),
    tokocryptoEvidence: z.object({
      market: z.object({ symbol: identifier, base: identifier, quote: identifier,
        rawJson: z.string().min(2).max(65_536).nullable(),
        jsonNumberPaths: z.array(z.string().max(1024)).max(2048) }).strict(),
      request: z.object({ method: z.literal("GET"), path: z.literal("/open/v1/orders/trades"),
        symbol: identifier, startTime: z.number().int().safe().nonnegative(), endTime: z.number().int().safe().nonnegative(), limit: z.literal(100) }).strict(),
      pageTradeIds: z.array(z.string().regex(/^(?:0|[1-9]\d{0,255})$/)).max(SPOT_HISTORY_MAX_RECORDS),
    }).strict().optional(),
    bingxEvidence: z.object({
      market: z.object({ symbol: identifier, rawJson: z.string().min(2).max(65_536).nullable(),
        jsonNumberPaths: z.array(z.string().max(1024)).max(2048) }).strict(),
      request: z.object({ method: z.literal("GET"), path: z.literal("/openApi/spot/v1/trade/myTrades"),
        symbol: identifier, startTime: z.number().int().safe().nonnegative(), endTime: z.number().int().safe().nonnegative(), limit: z.literal(100) }).strict(),
      pageTradeIds: z.array(z.string().regex(/^(?:0|[1-9]\d{0,255})$/)).max(SPOT_HISTORY_MAX_RECORDS),
      accountBefore: z.object({ id: z.string().regex(/^(?:0|[1-9]\d{0,255})$/) }).strict(),
      accountAfter: z.object({ id: z.string().regex(/^(?:0|[1-9]\d{0,255})$/) }).strict(),
      permissionsBefore: z.tuple([z.literal("2")]),
      permissionsAfter: z.tuple([z.literal("2")]),
    }).strict().optional(),
    bitfinexEvidence: z.object({
      market: z.object({
        config: z.literal("pub:list:pair:exchange,pub:list:pair:futures,pub:list:pair:securities,pub:map:currency:sym,pub:map:currency:unit"),
        rawJson: z.string().min(2).max(524_288), jsonNumberPaths: z.array(z.string().max(1024)).max(16_384),
      }).strict(),
      request: z.object({ method: z.literal("POST"), path: z.string().regex(/^\/v2\/auth\/r\/trades\/t[A-Za-z0-9:._-]{1,128}\/hist$/),
        symbol: z.string().regex(/^t[A-Za-z0-9:._-]{1,128}$/), startTime: z.number().int().safe().nonnegative(),
        endTime: z.number().int().safe().nonnegative(), limit: z.literal(100), sort: z.literal(-1),
      }).strict(),
      pageTradeIds: z.array(z.string().regex(/^(?:0|[1-9]\d{0,255})$/)).max(SPOT_HISTORY_MAX_RECORDS),
      accountBefore: z.object({ id: z.string().regex(/^(?:0|[1-9]\d{0,255})$/), paperTrading: z.literal(false) }).strict(),
      accountAfter: z.object({ id: z.string().regex(/^(?:0|[1-9]\d{0,255})$/), paperTrading: z.literal(false) }).strict(),
      permissionsBefore: z.array(z.tuple([z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), z.enum(["0", "1"]), z.literal("0")])).min(1).max(64),
      permissionsAfter: z.array(z.tuple([z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), z.enum(["0", "1"]), z.literal("0")])).min(1).max(64),
    }).strict().optional(),
    cryptoComEvidence: z.object({
      market: z.object({ rawJson: z.string().min(2).max(65_536), jsonNumberPaths: z.array(z.string().max(1024)).max(2048) }).strict(),
      request: z.object({ method: z.literal("POST"), path: z.literal("/exchange/v1/private/get-trades"), instrumentName: identifier,
        startTime: z.number().int().safe().nonnegative(), endTime: z.number().int().safe().nonnegative(), limit: z.literal(100) }).strict(),
      pageTradeIds: z.array(z.string().regex(/^(?:0|[1-9]\d{0,255})$/)).max(SPOT_HISTORY_MAX_RECORDS),
      accountId: identifier.nullable(),
    }).strict().optional(),
    htxEvidence: z.object({
      market: z.object({ rawJson: z.string().min(2).max(65_536), jsonNumberPaths: z.array(z.string().max(1024)).max(2048) }).strict(),
      request: z.object({ method: z.literal("GET"), path: z.literal("/v1/order/matchresults"), symbol: identifier,
        startTime: z.number().int().safe().nonnegative(), endTime: z.number().int().safe().nonnegative(), size: z.literal(100), direct: z.literal("next"), from: htxCursor.optional() }).strict(),
      pageRecordIds: z.array(htxCursor).max(SPOT_HISTORY_MAX_RECORDS),
      pagination: z.object({ nextFrom: htxCursor.nullable(), state: z.enum(["next-page-available", "empty-page", "stalled"]) }).strict(),
    }).strict().optional(),
    gateEvidence: z.object({
      market: z.object({ rawJson: z.string().min(2).max(65_536), jsonNumberPaths: z.array(z.string().max(1024)).max(2048) }).strict(),
      request: z.object({ method: z.literal("GET"), path: z.literal("/api/v4/spot/my_trades"), currencyPair: identifier,
        from: z.number().int().safe().nonnegative(), to: z.number().int().safe().nonnegative(), page: z.literal(1), limit: z.literal(100) }).strict(),
    }).strict().optional(),
    coinbaseExchangeEvidence: z.object({
      product: z.object({ rawJson: z.string().min(2).max(65_536), jsonNumberPaths: z.array(z.string().max(1024)).max(2048) }).strict(),
      request: z.object({ method: z.literal("GET"), path: z.literal("/fills"), productId: identifier,
        marketType: z.literal("spot"), startDate: z.string().datetime(), endDate: z.string().datetime(), limit: z.literal(100), after: coinbaseCursor.optional() }).strict(),
      pagination: z.object({ nextAfter: coinbaseCursor.nullable(), state: z.enum(["more", "empty-page", "cursor-unavailable"]) }).strict().optional(),
    }).strict().optional(),
    recordsReceived: z.number().int().min(0).max(SPOT_HISTORY_MAX_RECORDS),
    recordsOutsideRange: z.number().int().min(0).max(SPOT_HISTORY_MAX_RECORDS),
    records: z.array(spotHistoryRecordSchema).max(SPOT_HISTORY_MAX_RECORDS),
  })
  .strict()
  .superRefine((result, ctx) => {
    const tokocrypto = result.tokocryptoEvidence;
    if (tokocrypto && (result.exchangeSlug !== "tokocrypto" || result.adapterId !== "tokocrypto" || result.permissionVerification !== "not-verified" ||
        tokocrypto.request.startTime !== result.requestedRange.startTime || tokocrypto.request.endTime !== result.requestedRange.endTime ||
        tokocrypto.request.symbol !== `${tokocrypto.market.base}_${tokocrypto.market.quote}` || tokocrypto.market.symbol !== tokocrypto.request.symbol ||
        result.scope.symbol !== `${tokocrypto.market.base}/${tokocrypto.market.quote}` ||
        tokocrypto.pageTradeIds.length !== result.recordsReceived || new Set(tokocrypto.pageTradeIds).size !== tokocrypto.pageTradeIds.length ||
        result.records.some(row => row.id !== tokocrypto.pageTradeIds[row.row]) ||
        (tokocrypto.market.rawJson === null && tokocrypto.market.jsonNumberPaths.length !== 0)))
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid Tokocrypto native evidence." });
    const bingx = result.bingxEvidence;
    if (bingx && (result.exchangeSlug !== "bingx" || result.adapterId !== "bingx" || result.permissionVerification !== "read-only-verified" ||
        bingx.request.startTime !== result.requestedRange.startTime || bingx.request.endTime !== result.requestedRange.endTime ||
        bingx.request.symbol !== result.scope.symbol.replace("/", "-") || bingx.market.symbol !== bingx.request.symbol ||
        bingx.accountBefore.id !== bingx.accountAfter.id ||
        bingx.pageTradeIds.length !== result.recordsReceived || new Set(bingx.pageTradeIds).size !== bingx.pageTradeIds.length ||
        result.records.some(row => row.id !== bingx.pageTradeIds[row.row]) ||
        (bingx.market.rawJson === null && bingx.market.jsonNumberPaths.length !== 0)))
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid BingX native evidence." });
    const bitfinex = result.bitfinexEvidence;
    if (bitfinex) {
      const permissionKey = (rows: typeof bitfinex.permissionsBefore) => JSON.stringify([...rows].sort(([a], [b]) => a.localeCompare(b)));
      if (result.exchangeSlug !== "bitfinex" || result.adapterId !== "bitfinex" || result.permissionVerification !== "read-only-verified" ||
          bitfinex.request.startTime !== result.requestedRange.startTime || bitfinex.request.endTime !== result.requestedRange.endTime ||
          bitfinex.request.path !== `/v2/auth/r/trades/${bitfinex.request.symbol}/hist` ||
          bitfinex.accountBefore.id !== bitfinex.accountAfter.id ||
          bitfinex.pageTradeIds.length !== result.recordsReceived || new Set(bitfinex.pageTradeIds).size !== bitfinex.pageTradeIds.length ||
          result.records.some(row => row.id !== bitfinex.pageTradeIds[row.row]) ||
          [bitfinex.permissionsBefore, bitfinex.permissionsAfter].some(rows => new Set(rows.map(row => row[0])).size !== rows.length || !rows.some(row => row[1] === "1")) ||
          permissionKey(bitfinex.permissionsBefore) !== permissionKey(bitfinex.permissionsAfter))
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid Bitfinex native evidence." });
    } else if (!bingx && result.permissionVerification !== "not-verified") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Missing native permission evidence." });
    }
    const cryptoCom = result.cryptoComEvidence;
    if (cryptoCom && (result.exchangeSlug !== "crypto-com-exchange" || result.adapterId !== "cryptocom" ||
        cryptoCom.request.startTime !== result.requestedRange.startTime || cryptoCom.request.endTime !== result.requestedRange.endTime + 1 ||
        cryptoCom.request.instrumentName !== result.scope.symbol.replace("/", "_") ||
        cryptoCom.pageTradeIds.length !== result.recordsReceived || new Set(cryptoCom.pageTradeIds).size !== cryptoCom.pageTradeIds.length ||
        (cryptoCom.accountId === null) !== (result.recordsReceived === 0) ||
        result.records.some(row => row.id !== cryptoCom.pageTradeIds[row.row])))
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid Crypto.com native evidence." });
    const htx = result.htxEvidence;
    if (htx) {
      const last = htx.pageRecordIds.at(-1) ?? null;
      const next = last !== htx.request.from ? last : null;
      const state = last === null ? "empty-page" : next === null ? "stalled" : "next-page-available";
      if (result.exchangeSlug !== "htx" || result.adapterId !== "htx" ||
          htx.request.startTime !== result.requestedRange.startTime || htx.request.endTime !== result.requestedRange.endTime ||
          htx.request.symbol !== result.scope.symbol.replace("/", "").toLowerCase() ||
          htx.pageRecordIds.length !== result.recordsReceived || new Set(htx.pageRecordIds).size !== htx.pageRecordIds.length ||
          result.records.some(row => row.id !== htx.pageRecordIds[row.row]) ||
          htx.pagination.nextFrom !== next || htx.pagination.state !== state)
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid HTX page evidence." });
    }
    const pagination = result.coinbaseExchangeEvidence?.pagination;
    const after = result.coinbaseExchangeEvidence?.request.after;
    if ((after !== undefined && !pagination) || (pagination && (
      (pagination.state === "more" ? pagination.nextAfter === null || result.recordsReceived === 0 ||
        (after !== undefined && coinbaseCursor.safeParse(after).success && coinbaseCursor.safeParse(pagination.nextAfter).success &&
          BigInt(pagination.nextAfter) >= BigInt(after)) : pagination.nextAfter !== null) ||
      (pagination.state === "empty-page" ? result.recordsReceived !== 0 : result.recordsReceived === 0)
    ))) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid Coinbase pagination evidence." });
    const range = spotHistoryTimeRange(
      result.scope,
      Date.parse(result.requestedAt),
    );
    const capability = spotApiCapability(result.exchangeSlug);
    if (
      !range ||
      range.startTime !== result.requestedRange.startTime ||
      range.endTime !== result.requestedRange.endTime ||
      (result.gateEvidence !== undefined && (result.exchangeSlug !== "gate" || result.adapterId !== "gate" ||
        result.gateEvidence.request.from !== Math.floor(result.requestedRange.startTime / 1000) ||
        result.gateEvidence.request.to !== Math.floor(result.requestedRange.endTime / 1000))) ||
      (result.coinbaseExchangeEvidence !== undefined && (result.adapterId !== "coinbaseexchange" ||
        result.coinbaseExchangeEvidence.request.startDate !== new Date(result.requestedRange.startTime).toISOString() ||
        result.coinbaseExchangeEvidence.request.endDate !== new Date(result.requestedRange.endTime + 1).toISOString())) ||
      result.scope.exchangeSlug !== result.exchangeSlug ||
      capability.status !== "experimental" ||
      capability.adapterId !== result.adapterId ||
      result.providerTimeFilter !== spotHistoryProviderTimeFilter(result.adapterId) ||
      Date.parse(result.fetchedAt) < Date.parse(result.requestedAt) ||
      result.records.length + result.recordsOutsideRange !==
        result.recordsReceived ||
      new Set(result.records.map((row) => row.row)).size !==
        result.records.length ||
      result.records.some(
        (row) =>
          (row.orderEvidence !== undefined && result.adapterId !== "bitvavo") ||
          row.symbol !== result.scope.symbol ||
          row.timestamp < result.requestedRange.startTime ||
          row.timestamp > result.requestedRange.endTime,
      )
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Invalid evidence scope.",
      });
    }
  });
export type SpotHistoryResult = z.infer<typeof spotHistoryResultSchema>;
export type SpotHistoryActionResult =
  | { ok: true; result: SpotHistoryResult }
  | { ok: false; error: string; retryAt?: number };

export function spotHistoryJson(result: SpotHistoryResult) {
  return JSON.stringify(spotHistoryResultSchema.parse(result), null, 2);
}
function csvCell(value: unknown) {
  const raw = value == null ? "" : String(value);
  const protectedValue =
    /^\s*[=+@-]/.test(raw) || /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw);
  return `"${(protectedValue ? `'${raw}` : raw).replace(/"/g, '""')}"`;
}
export function spotHistoryCsv(result: SpotHistoryResult) {
  const checked = spotHistoryResultSchema.parse(result);
  const metadata = [
    ["exchange", checked.exchangeSlug],
    ["symbol", checked.scope.symbol],
    ["start_date_kst", checked.scope.startDate],
    ["end_date_kst", checked.scope.endDate],
    ["pagination", checked.status],
    ["provider_time_filter", checked.providerTimeFilter],
    ["coverage", checked.coverage],
    ["permission_verification", checked.permissionVerification],
    ["connector_validation", checked.connectorValidation],
    ["economic_validation", checked.economicValidation],
    ["tax_import", "false"],
    ["credential_fingerprint", checked.credentialFingerprint],
    ...(checked.tokocryptoEvidence ? [["tokocrypto_evidence", JSON.stringify(checked.tokocryptoEvidence)]] : []),
    ...(checked.bingxEvidence ? [["bingx_evidence", JSON.stringify(checked.bingxEvidence)]] : []),
    ...(checked.bitfinexEvidence ? [["bitfinex_evidence", JSON.stringify(checked.bitfinexEvidence)]] : []),
    ...(checked.htxEvidence ? [["htx_evidence", JSON.stringify(checked.htxEvidence)]] : []),
    ...(checked.cryptoComEvidence ? [["cryptocom_evidence", JSON.stringify(checked.cryptoComEvidence)]] : []),
    ...(checked.gateEvidence ? [["gate_evidence", JSON.stringify(checked.gateEvidence)]] : []),
    ...(checked.coinbaseExchangeEvidence ? [["coinbase_exchange_evidence", JSON.stringify(checked.coinbaseExchangeEvidence)]] : []),
    [
      "fingerprint_notice",
      checked.bitfinexEvidence || checked.bingxEvidence
        ? "Credential fingerprint identifies the key; native account identity and read-only permissions were checked before and after this read."
        : "Credential scope only; not verified exchange account identity.",
    ],
    [
      "scope_notice",
      "One returned page only; no complete-history claim. Trades only; deposits, withdrawals and other activity excluded.",
    ],
    [
      "numeric_notice",
      checked.tokocryptoEvidence
        ? "Tokocrypto price, amount, cost and fees use native fields only. Missing fields remain null. rawJson and jsonNumberPaths preserve source values, including tax and rebate fields; fee/tax/ICEx accounting remains unverified."
        : "Normalized price, amount, cost and fees may be calculated by CCXT. rawJson and jsonNumberPaths preserve the selected source row when available.",
    ],
    [
      "spreadsheet_notice",
      "Numeric and formula-looking cells have one leading apostrophe. Use JSON for lossless programmatic import.",
    ],
  ];
  const columns = [
    "row",
    "id",
    "orderId",
    "timestamp",
    "symbol",
    "side",
    "price",
    "amount",
    "cost",
    "fees",
    "rawStatus",
    "rawJson",
    "jsonNumberPaths",
    "orderEvidence",
  ] as const;
  const rows = checked.records.map((row) =>
    columns.map((key) =>
      key === "fees" || key === "jsonNumberPaths" || key === "orderEvidence"
        ? JSON.stringify(row[key])
        : row[key],
    ),
  );
  return (
    "\uFEFF" +
    [...metadata, [], [...columns], ...rows]
      .map((row) => row.map(csvCell).join(","))
      .join("\r\n")
  );
}
