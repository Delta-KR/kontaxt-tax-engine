import { z } from "zod";
import { ParseError } from "./parser.interface";
import { readMappedSpotCsvRows } from "./mapped-spot-csv.types";

export const BITFINEX_CSV_MAX_BYTES = 3_000_000;
export const BITFINEX_CSV_MAX_ROWS = 10_000;
export const BITFINEX_CSV_FIELDS = [
  "#",
  "PAIR",
  "AMOUNT",
  "PRICE",
  "FEE",
  "FEE PERC",
  "FEE CURRENCY",
  "DATE",
  "ORDER ID",
] as const;
export const BITFINEX_CSV_SPEC =
  "https://github.com/bitfinexcom/bfx-report/blob/69c7bb9f7a08ff46d1da2e4693af1012cfd2b4ab/workers/loc.api/generate-report-file/report.file.job.data.js";
export const BITFINEX_CSV_GUIDE =
  "https://support.bitfinex.com/hc/en-us/articles/115003361173-What-are-my-Trades-Reports";
const field = z.enum(BITFINEX_CSV_FIELDS);
const text = z
  .string()
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]*$/);
const fileName = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^\u0000-\u001f\u007f]+\.csv$/i);
const required = BITFINEX_CSV_FIELDS.filter((x) => x !== "FEE PERC");
function matchesHeaders(headers: readonly string[]) {
  return (
    headers.length >= 8 &&
    headers.length <= 9 &&
    new Set(headers).size === headers.length &&
    required.every((x) => headers.includes(x)) &&
    headers.every((x) => field.safeParse(x).success)
  );
}
/** Source-only recognition: these columns do not establish product type or timezone. */
export const bitfinexSourceCsvResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    ownerId: z.string().guid(),
    requestId: z.string().guid(),
    exchangeId: z.literal("bitfinex"),
    formatId: z.literal("bitfinex-trades-source-csv"),
    filename: fileName,
    fileBytes: z.number().int().min(1).max(BITFINEX_CSV_MAX_BYTES),
    documentSha256: z.string().regex(/^[a-f0-9]{64}$/),
    readAt: z.string().datetime(),
    specification: z.literal(BITFINEX_CSV_SPEC),
    guide: z.literal(BITFINEX_CSV_GUIDE),
    parserValidation: z.literal("official-source-specification"),
    fileCoverage: z.literal("all-rows"),
    accountHistoryCoverage: z.literal("unknown"),
    productClassification: z.literal("unverified"),
    timezone: z.literal("unverified"),
    economicValidation: z.literal("unverified"),
    taxImport: z.literal(false),
    headers: z.array(field).min(8).max(9),
    rows: z.array(z.array(text).min(8).max(9)).max(BITFINEX_CSV_MAX_ROWS),
    count: z.number().int().min(0).max(BITFINEX_CSV_MAX_ROWS),
  })
  .strict()
  .superRefine((r, c) => {
    if (
      !matchesHeaders(r.headers) ||
      r.count !== r.rows.length ||
      r.rows.some((row) => row.length !== r.headers.length)
    )
      c.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Invalid Bitfinex CSV shape",
      });
  });
export type BitfinexSourceCsvResult = z.infer<
  typeof bitfinexSourceCsvResultSchema
>;
export type BitfinexSourceCsvRequest = {
  ownerId: string;
  requestId: string;
  file: File;
};
export type BitfinexSourceCsvReadResult =
  | { ok: true; result: BitfinexSourceCsvResult }
  | { ok: false; error: string };

/** Reads in browser memory only. No API request, storage, or tax-ledger conversion. */
export async function readBitfinexSourceCsv(
  q: BitfinexSourceCsvRequest,
): Promise<BitfinexSourceCsvReadResult> {
  try {
    if (
      !z.string().guid().safeParse(q.ownerId).success ||
      !z.string().guid().safeParse(q.requestId).success
    )
      throw new ParseError(
        "로그인 계정을 확인한 뒤 파일을 다시 선택해 주세요.",
      );
    if (
      !(q.file instanceof File) ||
      !fileName.safeParse(q.file.name).success ||
      q.file.size === 0 ||
      q.file.size > BITFINEX_CSV_MAX_BYTES
    )
      throw new ParseError(
        "Bitfinex에서 받은 3MB 이하의 Trades CSV 파일 1개를 선택해 주세요.",
      );
    const bytes = new Uint8Array(await q.file.arrayBuffer());
    if (
      bytes.byteLength !== q.file.size ||
      bytes.byteLength > BITFINEX_CSV_MAX_BYTES
    )
      throw new ParseError(
        "파일 크기가 달라졌어요. 원본 CSV를 다시 선택해 주세요.",
      );
    let input: string;
    try {
      input = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new ParseError("UTF-8 형식의 Bitfinex 원본 CSV를 선택해 주세요.");
    }
    const data = readMappedSpotCsvRows(input, ",");
    if (!matchesHeaders(data.headers))
      throw new ParseError(
        "Bitfinex Trades 형식의 열을 찾지 못했어요. 주문·입출금 파일과 구분해 원본 CSV를 확인해 주세요.",
      );
    if (
      data.rows.some((row) =>
        row.cells.some((cell) => !text.safeParse(cell).success),
      )
    )
      throw new ParseError(
        "Bitfinex CSV에 너무 긴 값이나 줄바꿈이 있는 셀이 있어요. 원본 파일을 확인해 주세요.",
      );
    const documentSha256 = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
    const result = bitfinexSourceCsvResultSchema.parse({
      schemaVersion: 1,
      ownerId: q.ownerId,
      requestId: q.requestId,
      exchangeId: "bitfinex",
      formatId: "bitfinex-trades-source-csv",
      filename: q.file.name,
      fileBytes: q.file.size,
      documentSha256,
      readAt: new Date().toISOString(),
      specification: BITFINEX_CSV_SPEC,
      guide: BITFINEX_CSV_GUIDE,
      parserValidation: "official-source-specification",
      fileCoverage: "all-rows",
      accountHistoryCoverage: "unknown",
      productClassification: "unverified",
      timezone: "unverified",
      economicValidation: "unverified",
      taxImport: false,
      headers: data.headers,
      rows: data.rows.map((row) => row.cells),
      count: data.rows.length,
    });
    return { ok: true, result };
  } catch (e) {
    return {
      ok: false,
      error:
        e instanceof ParseError
          ? e.message
          : "Bitfinex CSV를 읽지 못했어요. 원본 파일을 다시 확인해 주세요.",
    };
  }
}
export function validateBitfinexSourceCsv(
  result: unknown,
  q: BitfinexSourceCsvRequest,
) {
  const parsed = bitfinexSourceCsvResultSchema.safeParse(result);
  return parsed.success &&
    parsed.data.ownerId === q.ownerId &&
    parsed.data.requestId === q.requestId &&
    parsed.data.filename === q.file.name &&
    parsed.data.fileBytes === q.file.size
    ? parsed.data
    : null;
}
export function bitfinexSourceCsvJson(result: BitfinexSourceCsvResult) {
  return JSON.stringify(bitfinexSourceCsvResultSchema.parse(result), null, 2);
}
/** Annotated CSV protects formulas/numeric precision; JSON preserves exact cell strings. */
export function bitfinexSourceCsvExport(input: BitfinexSourceCsvResult) {
  const r = bitfinexSourceCsvResultSchema.parse(input);
  const { rows: _rows, ...metadata } = r;
  const rows: unknown[][] = [
    ["metadata", JSON.stringify(metadata)],
    [],
    [...r.headers],
    ...r.rows,
  ];
  return (
    "\uFEFF" +
    rows
      .map((row) =>
        row
          .map((value) => {
            let s = String(value ?? "");
            if (/^\s*[=+@\d.-]/.test(s)) s = "'" + s;
            return '"' + s.replace(/"/g, '""') + '"';
          })
          .join(","),
      )
      .join("\r\n")
  );
}
