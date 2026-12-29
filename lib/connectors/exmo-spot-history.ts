import { z } from "zod";

export const EXMO_SPOT_VERSION = "2026-09-09.1";
export const EXMO_SPOT_MAX_RECORDS = 100;
export const EXMO_SPOT_MAX_DAYS = 31;
export const EXMO_SPOT_MAX_RESULT_BYTES = 2 * 1024 * 1024;
export const EXMO_SPOT_PROVIDERS = {
  exmo: {
    name: "EXMO",
    credentials: ["apiKey", "secret"],
    maxDays: 31,
    retentionHours: null,
    allowCurrentDay: false,
    sourceUnit: "execution",
    timeBasis: "trade-executed",
    authEligibility:
      "Read only permission; API key begins K-. Nonce coordination is process-local, so concurrent external use of the same key can fail.",
    constraints: [
      "One latest user_trades page of at most 100 executions; selected full KST dates filter this page locally.",
      "No documented date query, retention or stable full-history traversal; an empty selected range does not prove no trades.",
      "Trade date uses Unix seconds corroborated by the same official order_trades execution schema.",
      "Strictly increasing nonce is coordinated within one process only; use of the same key elsewhere can cause a typed nonce error.",
    ],
    docs: [
      "https://exmo.com/blog/en/notifications/exmo-skills-hub-for-ai-agents",
      "https://github.com/exmo-dev/exmo-skills-hub/blob/01cc0ddde84e8ab105cb8f7e1a5a6f9fd2f8ca91/skills/exmo/SKILL.md",
      "https://github.com/exmo-dev/exmo-skills-hub/blob/01cc0ddde84e8ab105cb8f7e1a5a6f9fd2f8ca91/skills/exmo/references/authentication.md",
    ],
  },
} as const;
const provider = EXMO_SPOT_PROVIDERS.exmo;
const text = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
const credential = z
  .string()
  .min(8)
  .max(4096)
  .regex(/^[\x21-\x7e]+$/);
export const exmoSpotHistoryScopeSchema = z
  .object({
    exchangeSlug: z.literal("exmo"),
    symbol: z
      .string()
      .regex(/^[A-Z0-9]{1,20}\/[A-Z0-9]{1,20}$/)
      .refine((v) => {
        const [base, quote] = v.split("/");
        return base !== quote;
      }),
    startDate: z.string().date(),
    endDate: z.string().date(),
  })
  .strict();
export const exmoSpotHistoryRequestSchema = exmoSpotHistoryScopeSchema
  .extend({
    ownerId: z.string().guid(),
    credentials: z
      .object({
        apiKey: credential.refine((v) => v.startsWith("K-")),
        secret: credential,
      })
      .strict(),
    readOnlyConfirmation: z.literal(true),
  })
  .strict();
export type ExmoSpotHistoryScope = z.infer<typeof exmoSpotHistoryScopeSchema>;
export type ExmoSpotHistoryRequest = z.infer<
  typeof exmoSpotHistoryRequestSchema
>;
const DAY = 86_400_000;
const validNow = (now: number) =>
  Number.isSafeInteger(now) && now > 0 && now < 8_640_000_000_000_000 - DAY;
export function exmoSpotHistoryTimeRange(
  scope: ExmoSpotHistoryScope,
  now = Date.now(),
) {
  if (
    !exmoSpotHistoryScopeSchema.strip().safeParse(scope).success ||
    !validNow(now)
  )
    return null;
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const endTime = Date.parse(`${scope.endDate}T00:00:00+09:00`) + DAY - 1;
  if (
    !Number.isSafeInteger(startTime) ||
    !Number.isSafeInteger(endTime) ||
    startTime < 0 ||
    endTime < startTime ||
    endTime - startTime >= EXMO_SPOT_MAX_DAYS * DAY ||
    endTime >= now
  )
    return null;
  return { startTime, endTime };
}

const decimal = z
  .string()
  .max(256)
  .regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/)
  .nullable();
const recordSchema = z
  .object({
    row: z
      .number()
      .int()
      .min(0)
      .max(EXMO_SPOT_MAX_RECORDS - 1),
    id: text,
    orderId: text.nullable(),
    timestamp: z.number().int().safe().nonnegative(),
    symbol: text,
    side: z.enum(["buy", "sell"]).nullable(),
    price: decimal,
    amount: decimal,
    cost: decimal,
    fees: z
      .array(z.object({ currency: text.nullable(), cost: decimal }).strict())
      .max(1),
    sourceUnit: z.literal("execution"),
    timeBasis: z.literal("trade-executed"),

    normalization: z.literal("source-fields-unverified"),
    rawJson: z.string().max(65_536),
    jsonNumberPaths: z.array(z.string().max(1024)).max(2048),
    rawStatus: z.literal("source-row"),
  })
  .strict();
export type ExmoSpotHistoryRecord = z.infer<typeof recordSchema>;
export const exmoSpotHistoryResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    ownerId: z.string().guid(),
    exchangeSlug: z.literal("exmo"),
    adapterId: z.literal("native:exmo"),
    adapterVersion: z.literal(EXMO_SPOT_VERSION),
    credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    scope: exmoSpotHistoryScopeSchema,
    requestedRange: z
      .object({
        startTime: z.number().int().safe(),
        endTime: z.number().int().safe(),
      })
      .strict(),
    requestedAt: z.string().datetime(),
    fetchedAt: z.string().datetime(),
    status: z.literal("single-page"),
    rangeStatus: z.literal("full-kst-days"),
    sourceUnit: z.literal("execution"),
    timeBasis: z.literal("trade-executed"),
    coverage: z.literal("unverified"),
    permissionVerification: z.literal("not-verified"),
    connectorValidation: z.literal("synthetic-only"),
    economicValidation: z.literal("unverified"),
    taxImport: z.literal(false),
    numberEncoding: z.literal("source-number-text-with-json-pointers"),
    requestsMade: z.number().int().min(1).max(1),
    providerBytes: z
      .number()
      .int()
      .nonnegative()
      .max(2 * EXMO_SPOT_MAX_RESULT_BYTES),
    constraints: z.array(z.string().max(256)).max(8),
    recordsReceived: z.number().int().min(0).max(EXMO_SPOT_MAX_RECORDS),
    recordsOutsideRange: z.number().int().min(0).max(EXMO_SPOT_MAX_RECORDS),
    pageLimitReached: z.boolean(),
    records: z.array(recordSchema).max(EXMO_SPOT_MAX_RECORDS),
  })
  .strict()
  .superRefine((result, ctx) => {
    const range = exmoSpotHistoryTimeRange(
      result.scope,
      Date.parse(result.requestedAt),
    );
    if (
      !range ||
      range.startTime !== result.requestedRange.startTime ||
      range.endTime !== result.requestedRange.endTime ||
      Date.parse(result.fetchedAt) < Date.parse(result.requestedAt) ||
      JSON.stringify(result.constraints) !==
        JSON.stringify(provider.constraints) ||
      result.records.length + result.recordsOutsideRange !==
        result.recordsReceived ||
      new Set(result.records.map((row) => row.row)).size !==
        result.records.length ||
      result.records.some(
        (row) =>
          row.row >= result.recordsReceived ||
          row.symbol !== result.scope.symbol ||
          row.timestamp < range.startTime ||
          row.timestamp > range.endTime,
      ) ||
      result.pageLimitReached !== (result.recordsReceived === 100)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Invalid evidence scope.",
      });
    }
  });
export type ExmoSpotHistoryResult = z.infer<typeof exmoSpotHistoryResultSchema>;
export type ExmoSpotHistoryActionResult =
  | { ok: true; result: ExmoSpotHistoryResult }
  | { ok: false; error: string; retryAt?: number };
export function exmoSpotHistoryJson(result: ExmoSpotHistoryResult) {
  return JSON.stringify(exmoSpotHistoryResultSchema.parse(result), null, 2);
}
function cell(value: unknown) {
  const raw =
    value == null
      ? ""
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
  const prefix =
    /^\s*[=+@-]/.test(raw) || /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)
      ? "'"
      : "";
  return `"${(prefix + raw).replace(/"/g, '""')}"`;
}
export function exmoSpotHistoryCsv(result: ExmoSpotHistoryResult) {
  const checked = exmoSpotHistoryResultSchema.parse(result);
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
    "sourceUnit",
    "timeBasis",
    "rawJson",
    "jsonNumberPaths",
  ] as const;
  const rows: unknown[][] = [
    ["exchange", checked.exchangeSlug],
    ["symbol", checked.scope.symbol],
    ["start_date_kst", checked.scope.startDate],
    ["end_date_kst", checked.scope.endDate],
    ["source_unit", checked.sourceUnit],
    ["time_basis", checked.timeBasis],
    ["pagination", checked.status],
    ["coverage", checked.coverage],
    ["tax_import", false],
    ["credential_fingerprint", checked.credentialFingerprint],
    ["constraints", checked.constraints],
    [
      "scope_notice",
      "Bounded source pages filtered locally; no complete-history or verified exchange-account claim.",
    ],
    [
      "spreadsheet_notice",
      "Numeric/formula cells have a leading apostrophe. Use JSON for exact programmatic import.",
    ],
    [],
    [...columns],
    ...checked.records.map((row) => columns.map((key) => row[key])),
  ];
  return "\uFEFF" + rows.map((row) => row.map(cell).join(",")).join("\r\n");
}
