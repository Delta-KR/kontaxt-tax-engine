import "server-only";
import { createHash, createHmac, createPrivateKey } from "node:crypto";
import { createRequire } from "node:module";
import {
  fetchSourceHttps,
  HttpsSourceTransportError,
} from "./https-source-transport.server";
import { checkRateLimit, getExchangeRequestRateLimit, getCryptoComTradesRateLimit, getBitfinexRequestRateLimit, getBingxRequestRateLimit } from "@/lib/rate-limit";
import {
  SPOT_API_CCXT_VERSION,
  spotApiCapability,
  type SpotApiCapability,
} from "@/lib/exchanges/spot-api-capabilities";
import {
  SPOT_HISTORY_MAX_RECORDS,
  SPOT_HISTORY_MAX_RESULT_BYTES,
  spotHistoryRequestSchema,
  spotHistoryResultSchema,
  spotHistoryProviderTimeFilter,
  spotHistoryTimeRange,
  type SpotHistoryRequest,
  type SpotHistoryResult,
  type SpotHistoryRecord,
} from "./spot-history";

import { assertUniqueJsonKeys } from "./json-unique-keys";
import { COINBASE_EXCHANGE_TRADE_ID, COINBASE_EXCHANGE_UUID, COINBASE_EXCHANGE_USER_ID, coinbaseExchangeTimestamp } from "./coinbase-exchange-spot-ledger";
import { GATE_TRADE_ID, gateTradeTimestamp } from "./gate-spot-ledger";
import { HTX_RECORD_ID, htxRecordTimestamp } from "./htx-spot-ledger";
import { CRYPTO_COM_TRADE_ID, cryptoComRecordTimestamp } from "./cryptocom-spot-ledger";
import { BITFINEX_CONFIG_KEYS, BITFINEX_TRADE_ID, bitfinexTradeTimestamp, resolveBitfinexMarket, resolveBitfinexCurrency } from "./bitfinex-spot-ledger";
import { BINGX_TRADE_ID, bingxRecordTimestamp } from "./bingx-spot-ledger";
import { fillProduct } from "./spot-ledger-values";
import type { SpotLedgerSource } from "./spot-ledger-records";

const DEADLINE_MS = 30_000;
const MAX_REQUESTS = 12;
const MAX_BODY_BYTES = 3 * 1024 * 1024;
const MAX_TOTAL_BYTES = 6 * 1024 * 1024;
const errors = {
  input: "거래소·거래쌍·조회 기간과 API 키 입력을 확인해 주세요.",
  unsupported:
    "이 거래소의 현물 체결 API는 아직 연결할 수 없어요. 거래내역 파일로 준비해 주세요.",
  version: "거래소 연결 버전을 확인하지 못했어요. 잠시 후 다시 조회해 주세요.",
  market:
    "선택한 거래소의 현물 거래쌍을 확인하지 못했어요. 거래쌍을 확인해 주세요.",
  invalid:
    "거래소 응답을 확인하지 못했어요. 이번 조회 결과는 반영하지 않았어요.",
  transport:
    "허용된 거래소 API 주소나 조회 방식을 확인하지 못했어요. 이번 조회를 중단했어요.",
  limit:
    "거래소 조회 요청이 많아 잠시 멈췄어요. 잠시 뒤 직접 다시 조회해 주세요.",
  size: "거래소 응답이 이번 조회 한도를 넘었어요. 거래내역 파일로 준비해 주세요.",
  timeout:
    "30초 안에 거래소 조회를 끝내지 못했어요. 잠시 뒤 직접 다시 조회해 주세요.",
  credentials: "거래소 API 키의 읽기 권한·입력값·IP 허용 설정을 확인해 주세요.",
  unavailable:
    "거래소 체결 내역을 받지 못했어요. 이번 조회 결과는 반영하지 않았어요.",
} as const;
export class SpotHistoryReadError extends Error {
  constructor(
    readonly code: keyof typeof errors,
    readonly retryAt?: number,
  ) {
    super(errors[code]);
    this.name = "SpotHistoryReadError";
  }
}

export interface SpotHistoryAdapter {
  has: Record<string, unknown>;
  requiredCredentials: Record<string, unknown>;
  options: Record<string, unknown>;
  apiKey?: string;
  secret?: string;
  password?: string;
  uid?: string;
  number?: unknown;
  verbose?: boolean;
  enableLastHttpResponse?: boolean;
  enableLastJsonResponse?: boolean;
  enableLastResponseHeaders?: boolean;
  last_http_response?: unknown;
  last_json_response?: unknown;
  last_request_headers?: unknown;
  last_request_body?: unknown;
  last_request_url?: unknown;
  fetch: (
    url: string,
    method?: string,
    headers?: Record<string, string>,
    body?: string,
  ) => Promise<unknown>;
  parseJson: (body: string) => unknown;
  nonce?: () => number;
  publicGetOpenV1CommonSymbols?: (params?: Record<string, never>) => Promise<unknown>;
  privateGetOpenV1OrdersTrades?: (params: { symbol: string; startTime: number; endTime: number; limit: 100; recvWindow: 5000 }) => Promise<unknown>;
  publicGetConfConfig?: (params: { config: string }) => Promise<unknown>;
  privatePostAuthRInfoUser?: (params?: Record<string, never>) => Promise<unknown>;
  privatePostAuthRPermissions?: (params?: Record<string, never>) => Promise<unknown>;
  privatePostAuthRTradesSymbolHist?: (params: { symbol: string; start: number; end: number; limit: 100; sort: -1 }) => Promise<unknown>;
  spotV1PublicGetCommonSymbols?: (params: { symbol: string }) => Promise<unknown>;
  spotV1PrivateGetTradeMyTrades?: (params: { symbol: string; startTime: number; endTime: number; limit: 100 }) => Promise<unknown>;
  accountV1PrivateGetUid?: (params?: Record<string, never>) => Promise<unknown>;
  accountV1PrivateGetAccountApiPermissions?: (params?: Record<string, never>) => Promise<unknown>;
  parseTrade?: (trade: unknown, market?: unknown) => unknown;
  privateGetOrder?: (params: { market: string; orderId: string }) => Promise<unknown>;
  publicSpotGetCurrencyPairsCurrencyPair?: (params: { currency_pair: string }) => Promise<unknown>;
  privateSpotGetMyTrades?: (params: { currency_pair: string; from: number; to: number; page: 1; limit: 100 }) => Promise<unknown>;
  v1PublicGetPublicGetInstruments?: () => Promise<unknown>;
  v1PrivatePostPrivateGetTrades?: (params: { instrument_name: string; start_time: number; end_time: number; limit: 100 }) => Promise<unknown>;
  spotPublicGetV1CommonSymbols?: () => Promise<unknown>;
  spotPrivateGetV1OrderMatchresults?: (params: { symbol: string; "start-time": number; "end-time": number; size: 100; direct: "next"; from?: string }) => Promise<unknown>;
  handleRestResponse: (
    response: Response,
    url: string,
    method: string,
    headers?: Record<string, string>,
    body?: string,
  ) => Promise<unknown>;
  loadMarkets: (
    reload?: boolean,
    params?: Record<string, unknown>,
  ) => Promise<unknown>;
  market: (symbol: string) => unknown;
  fetchMyTrades: (
    symbol: string,
    since: number | undefined,
    limit: number,
    params: Record<string, unknown>,
  ) => Promise<unknown>;
}
export interface SpotHistoryDependencies {
  // Injection is server code only. None of these fields exist in the request schema.
  createAdapter?: (
    adapterId: string,
    request: SpotHistoryRequest,
  ) => Promise<SpotHistoryAdapter>;
  fetch?: typeof globalThis.fetch;
  requestBudget?: (
    adapterId: string,
  ) => Promise<{ ok: boolean; reset?: number }>;
  now?: () => number;
  // Monotonic pacing clock, independent of provider signing timestamps.
  requestClock?: () => number;
  signal?: AbortSignal;
}

async function createAdapter(
  id: string,
  input: SpotHistoryRequest,
): Promise<SpotHistoryAdapter> {
  // 4.5.78's ESM entry reports 4.5.77; the frozen source audit uses its CJS
  // entry, which reports 4.5.78. Keep the inspected build explicit.
  const library = createRequire(import.meta.url)(
    "ccxt",
  ) as typeof import("ccxt").default;
  if (library.version !== SPOT_API_CCXT_VERSION)
    throw new SpotHistoryReadError("version");
  const Constructor = (
    library as unknown as Record<
      string,
      new (config: Record<string, unknown>) => SpotHistoryAdapter
    >
  )[id];
  if (typeof Constructor !== "function")
    throw new SpotHistoryReadError("unsupported");
  return new Constructor({
    ...input.credentials,
    enableRateLimit: true,
    timeout: 8_000,
    verbose: false,
    options: { defaultType: "spot" },
  });
}
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new SpotHistoryReadError("timeout"));
    if (signal.aborted) {
      void promise.catch(() => undefined);
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (result) => {
        signal.removeEventListener("abort", abort);
        resolve(result);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}
function requestPause(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new SpotHistoryReadError("timeout")); return; }
    const abort = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(new SpotHistoryReadError("timeout")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, milliseconds);
    signal.addEventListener("abort", abort, { once: true });
  });
}
class ExactNumber {
  constructor(readonly source: string) {}
}
function exactJson(body: string): unknown {
  let tokens = 0;
  return JSON.parse(
    body,
    (key: string, value: unknown, context?: { source?: string }) => {
      if (
        ++tokens > 200_000 ||
        ["__proto__", "constructor", "prototype"].includes(key)
      )
        throw new SpotHistoryReadError("invalid");
      if (typeof value !== "number") return value;
      if (!context?.source || context.source.length > 256)
        throw new SpotHistoryReadError("invalid");
      return new ExactNumber(context.source);
    },
  );
}
function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function pairOriginal(
  normal: unknown,
  exact: unknown,
  records: WeakMap<object, unknown>,
  depth = 0,
) {
  if (depth > 30) throw new SpotHistoryReadError("invalid");
  if (
    !normal ||
    typeof normal !== "object" ||
    !exact ||
    typeof exact !== "object" ||
    exact instanceof ExactNumber
  )
    return;
  records.set(normal, exact);
  for (const key of Object.keys(normal)) {
    pairOriginal(
      (normal as Record<string, unknown>)[key],
      (exact as Record<string, unknown>)[key],
      records,
      depth + 1,
    );
  }
}
/** BitoPro deprecated timestamp in favor of createdTimestamp. Read the exact
 * source before CCXT's date filter, without adding fields to provider evidence.
 * https://github.com/bitoex/bitopro-official-api-docs/blob/f435340d9a64e1bd9d0a5084364c9f33d23e6134/api/v3/private/get_trades_data.md */
function bitoproTradeTimestamp(raw: unknown, requestedAt: number): number {
  if (!isObject(raw)) throw new SpotHistoryReadError("invalid");
  const read = (key: string): number | undefined => {
    if (!Object.hasOwn(raw, key)) return undefined;
    const source = raw[key] instanceof ExactNumber ? raw[key].source : raw[key];
    if (typeof source !== "string" || !/^\d{1,16}$/.test(source))
      throw new SpotHistoryReadError("invalid");
    const time = Number(source);
    if (!Number.isSafeInteger(time) || time < 0 || time > requestedAt || !Number.isFinite(new Date(time).getTime()))
      throw new SpotHistoryReadError("invalid");
    return time;
  };
  const created = read("createdTimestamp"), legacy = read("timestamp");
  if ((created === undefined && legacy === undefined) ||
      (created !== undefined && legacy !== undefined && created !== legacy))
    throw new SpotHistoryReadError("invalid");
  return created ?? legacy!;
}
function ledgerPageTimestamp(provider: "gemini" | "whitebit" | "bitvavo", raw: unknown, requestedAt: number): number {
  if (!isObject(raw)) throw new SpotHistoryReadError("invalid");
  const field = provider === "gemini" ? "timestampms" : provider === "bitvavo" ? "timestamp" : "time";
  const original = raw[field];
  const source = original instanceof ExactNumber ? original.source : original;
  if (typeof source !== "string") throw new SpotHistoryReadError("invalid");
  let timestamp: number;
  if (provider !== "whitebit") {
    if (!/^\d{1,16}$/.test(source)) throw new SpotHistoryReadError("invalid");
    timestamp = Number(source);
  } else {
    const match = /^(0|[1-9]\d{0,12})(?:\.(\d{1,6}))?$/.exec(source);
    if (!match) throw new SpotHistoryReadError("invalid");
    timestamp = Number(BigInt(match[1]) * 1000n + BigInt((match[2] ?? "").padEnd(3, "0").slice(0, 3)));
  }
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp > requestedAt || !Number.isFinite(new Date(timestamp).getTime()))
    throw new SpotHistoryReadError("invalid");
  return timestamp;
}
const sensitiveKey =
  /(?:api.?key|secret|password|passphrase|signature|token|authorization|cookie|private.?key|session.?key|access.?key)/i;
function containsCredential(value: string, credentials: readonly string[]) {
  return credentials.some((credential) => value.includes(credential));
}
function hasCredential(
  value: unknown,
  credentials: readonly string[],
): boolean {
  if (typeof value === "string") return containsCredential(value, credentials);
  if (Array.isArray(value))
    return value.some((item) => hasCredential(item, credentials));
  return (
    isObject(value) &&
    Object.entries(value).some(
      ([key, item]) =>
        containsCredential(key, credentials) ||
        hasCredential(item, credentials),
    )
  );
}
function sourceRow(exact: unknown, credentials: readonly string[], bitfinex?: "tuple" | "config", utf8Bytes = false) {
  if ((!isObject(exact) && !(bitfinex && Array.isArray(exact))) || exact instanceof ExactNumber)
    return {
      rawJson: null,
      jsonNumberPaths: [],
      rawStatus: "unavailable" as const,
    };
  const jsonNumberPaths: string[] = [];
  let nodes = 0;
  const convert = (value: unknown, pointer: string, depth: number): unknown => {
    if (++nodes > (bitfinex === "config" ? 30_000 : 4096) || depth > 12) throw new SpotHistoryReadError("invalid");
    if (value instanceof ExactNumber) {
      jsonNumberPaths.push(pointer);
      return value.source;
    }
    if (typeof value === "string") {
      if (containsCredential(value, credentials))
        throw new SpotHistoryReadError("invalid");
      return value;
    }
    if (Array.isArray(value))
      return value.map((item, index) =>
        convert(item, `${pointer}/${index}`, depth + 1),
      );
    if (isObject(value)) {
      const result: Record<string, unknown> = Object.create(null);
      for (const [key, item] of Object.entries(value)) {
        if (
          key.length > 128 ||
          sensitiveKey.test(key) ||
          containsCredential(key, credentials)
        )
          throw new SpotHistoryReadError("invalid");
        const segment = key.replace(/~/g, "~0").replace(/\//g, "~1");
        result[key] = convert(item, `${pointer}/${segment}`, depth + 1);
      }
      return result;
    }
    if (value === null || typeof value === "boolean") return value;
    throw new SpotHistoryReadError("invalid");
  };
  try {
    const rawJson = JSON.stringify(convert(exact, "", 0));
    if ((bitfinex || utf8Bytes ? new TextEncoder().encode(rawJson).byteLength : rawJson.length) > (bitfinex === "config" ? 524_288 : 65_536) || jsonNumberPaths.length > (bitfinex === "config" ? 16_384 : 2048))
      throw new SpotHistoryReadError("size");
    return { rawJson, jsonNumberPaths, rawStatus: "source-row" as const };
  } catch {
    // Unknown sensitive/raw structures are omitted, never forwarded or logged.
    return {
      rawJson: null,
      jsonNumberPaths: [],
      rawStatus: "unavailable" as const,
    };
  }
}
function optionalString(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new SpotHistoryReadError("invalid");
  return value;
}

function gateText(value: unknown): string | null {
  return value instanceof ExactNumber ? value.source : typeof value === "string" ? value : null;
}
function gateDecimal(value: unknown): string | null {
  const text = gateText(value);
  return text !== null && text.length <= 256 && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/.test(text) ? text : null;
}
const TOKOCRYPTO_ID = /^(?:0|[1-9]\d{0,255})$/;
function tokocryptoTimestamp(raw: Record<string, unknown>, requestedAt: string): number {
  const text = gateText(raw.time), timestamp = text === null ? NaN : Number(text);
  if (text === null || !/^(?:0|[1-9]\d{0,15})$/.test(text) || !Number.isSafeInteger(timestamp) ||
      timestamp < Date.UTC(2009, 0, 1) || timestamp > Date.parse(requestedAt)) throw new SpotHistoryReadError("invalid");
  return timestamp;
}
function gateTimestamp(row: Record<string, unknown>, requestedAt: string): number {
  try {
    const source: SpotLedgerSource = {};
    for (const key of ["create_time", "create_time_ms"]) {
      if (!(key in row)) continue;
      const value = row[key] instanceof ExactNumber ? row[key].source : row[key];
      if (value !== null && typeof value !== "string" && typeof value !== "boolean") throw new Error();
      source[key] = value;
    }
    const timestamp = gateTradeTimestamp(source);
    if (timestamp > Date.parse(requestedAt)) throw new Error();
    return timestamp;
  } catch { throw new SpotHistoryReadError("invalid"); }
}
function htxTimestamp(row: Record<string, unknown>, requestedAt: string): number {
  try {
    const timestamp = htxRecordTimestamp({ "created-at": gateText(row["created-at"]) });
    if (timestamp > Date.parse(requestedAt)) throw new Error();
    return timestamp;
  } catch { throw new SpotHistoryReadError("invalid"); }
}
function cryptoComTimestamp(row: Record<string, unknown>, requestedAt: string): number {
  try {
    const source: SpotLedgerSource = {};
    for (const field of ["create_time", "create_time_ns", "transact_time_ns"]) {
      if (!Object.hasOwn(row, field)) continue;
      source[field] = gateText(row[field]);
    }
    const timestamp = cryptoComRecordTimestamp(source), latest = Date.parse(requestedAt);
    if (timestamp > latest) throw new Error();
    // Creation and execution are distinct clocks, but neither may be future.
    for (const field of ["create_time", "create_time_ns"]) {
      if (source[field] === undefined) continue;
      const value = BigInt(source[field] as string), scale = field.endsWith("_ns") ? 1_000_000n : 1n;
      if (value / scale > BigInt(latest)) throw new Error();
    }
    return timestamp;
  } catch { throw new SpotHistoryReadError("invalid"); }
}
function cryptoComFees(raw: Record<string, unknown>): SpotHistoryRecord["fees"] {
  if (!Object.hasOwn(raw, "fees")) return [];
  const native = gateDecimal(raw.fees);
  const currency = typeof raw.fee_instrument_name === "string" && raw.fee_instrument_name.length > 0 &&
    raw.fee_instrument_name.length <= 256 && !/\p{C}/u.test(raw.fee_instrument_name) ? raw.fee_instrument_name : null;
  // v1 fees is a signed wallet change: a negative value is a net token debit.
  // Fee credits are a separate unit and remain in the native source unchanged.
  const cost = native === null ? null : /^[+-]?(?:0+(?:\.0*)?|\.0+)(?:[eE][+-]?\d{1,4})?$/.test(native) ? "0" :
    native.startsWith("-") ? native.slice(1) : `-${native.replace(/^\+/, "")}`;
  return [{ currency, cost }];
}
function bitfinexTimestamp(raw: unknown[], requestedAt: string): number {
  try {
    const timestamp = bitfinexTradeTimestamp(raw.map(value => value instanceof ExactNumber ? value.source : value));
    if (timestamp > Date.parse(requestedAt)) throw new Error();
    return timestamp;
  } catch { throw new SpotHistoryReadError("invalid"); }
}
function bitfinexAccount(raw: unknown): { id: string; paperTrading: false } {
  if (!Array.isArray(raw) || raw.length > 256) throw new SpotHistoryReadError("invalid");
  const id = gateText(raw[0]);
  if (id === null || !BITFINEX_TRADE_ID.test(id) || gateText(raw[21]) !== "0") throw new SpotHistoryReadError("credentials");
  // The remaining native account tuple includes email, username and KYC data.
  // It is never serialized into source evidence or used as a credential scope.
  return { id, paperTrading: false };
}
type BitfinexPermission = [string, "0" | "1", "0"];
function bitfinexPermissions(raw: unknown): BitfinexPermission[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 64) throw new SpotHistoryReadError("credentials");
  const scopes = new Set<string>();
  const result = raw.map(row => {
    if (!Array.isArray(row) || row.length !== 3 || typeof row[0] !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(row[0]) || scopes.has(row[0]))
      throw new SpotHistoryReadError("credentials");
    scopes.add(row[0]);
    const read = gateText(row[1]), write = gateText(row[2]);
    if ((read !== "0" && read !== "1") || write !== "0") throw new SpotHistoryReadError("credentials");
    return [row[0], read, write] as BitfinexPermission;
  });
  if (!result.some(row => row[1] === "1")) throw new SpotHistoryReadError("credentials");
  return result;
}
function bitfinexPermissionKey(rows: BitfinexPermission[]): string {
  return JSON.stringify([...rows].sort(([a], [b]) => a.localeCompare(b)));
}
function signedFeeCost(value: unknown): string | null {
  const fee = gateDecimal(value);
  if (fee === null) return null;
  if (/^[+-]?(?:0+(?:\.0*)?|\.0+)(?:[eE][+-]?\d{1,4})?$/.test(fee)) return "0";
  return fee.startsWith("-") ? fee.slice(1) : `-${fee.replace(/^\+/, "")}`;
}
function bingxTimestamp(raw: Record<string, unknown>, requestedAt: string): number {
  try {
    const timestamp = bingxRecordTimestamp({ time: gateText(raw.time) });
    if (timestamp > Date.parse(requestedAt)) throw new Error();
    return timestamp;
  } catch { throw new SpotHistoryReadError("invalid"); }
}
function bingxAccount(raw: unknown): { id: string } {
  if (!isObject(raw) || gateText(raw.code) !== "0" || !isObject(raw.data)) throw new SpotHistoryReadError("credentials");
  const id = gateText(raw.data.uid);
  if (id === null || !BINGX_TRADE_ID.test(id)) throw new SpotHistoryReadError("credentials");
  return { id };
}
function bingxPermissions(raw: unknown, apiKey: string): ["2"] {
  // This endpoint documents a top-level permissions object, unlike fills/UID.
  // Never retain the API key, IP whitelist or note from the native response.
  if (!isObject(raw) || (raw.code !== undefined && gateText(raw.code) !== "0") ||
      (raw.apiKey !== undefined && raw.apiKey !== "" && raw.apiKey !== apiKey) ||
      !Array.isArray(raw.permissions) || raw.permissions.length !== 1 || gateText(raw.permissions[0]) !== "2")
    throw new SpotHistoryReadError("credentials");
  return ["2"];
}
function htxCurrency(value: unknown): string | null {
  return typeof value === "string" && /^[a-z0-9]{1,16}$/.test(value) ? value.toUpperCase() : null;
}
function htxFees(raw: Record<string, unknown>): SpotHistoryRecord["fees"] {
  const ordinary = gateDecimal(raw["filled-fees"]), points = gateDecimal(raw["filled-points"]);
  const zero = (value: string) => /^[+-]?(?:0+(?:\.0*)?|\.0+)(?:[eE][+-]?\d{1,4})?$/.test(value);
  const noOrdinary = Object.hasOwn(raw, "filled-fees") && (raw["filled-fees"] === null || raw["filled-fees"] === "" || (ordinary !== null && zero(ordinary)));
  if (noOrdinary && points !== null && !points.startsWith("-") && !zero(points) &&
      raw["fee-deduct-currency"] === "ht" && raw["fee-deduct-state"] === "done")
    return [{ currency: "HT", cost: points }];
  return raw["filled-fees"] === undefined ? [] : [{ currency: htxCurrency(raw["fee-currency"]), cost: ordinary }];
}

/** One manual page of private spot fills. No background sync, persistence,
 * transfer methods, ledger mutation, pagination inference or scope attestation.
 * Bitvavo also reads each selected fill's parent order once. Transport is fixed to the frozen
 * provider hosts. The complete endpoint inventory is adjacent to this module. */
export async function readSpotHistoryRaw(
  request: unknown,
  dependencies: SpotHistoryDependencies = {},
): Promise<SpotHistoryResult> {
  const parsed = spotHistoryRequestSchema.safeParse(request);
  if (!parsed.success) throw new SpotHistoryReadError("input");
  const input = parsed.data;
  const capability = spotApiCapability(input.exchangeSlug) as Exclude<
    SpotApiCapability,
    { status: "unavailable" }
  >;
  const now = dependencies.now ?? Date.now;
  const range = spotHistoryTimeRange(input, now());
  if (!range) throw new SpotHistoryReadError("input");
  if (capability.secretFormat === "api-ec-pem") {
    try {
      const apiSigningKey = createPrivateKey(input.credentials.secret!);
      if (
        apiSigningKey.asymmetricKeyType !== "ec" ||
        apiSigningKey.asymmetricKeyDetails?.namedCurve !== "prime256v1"
      )
        throw new Error("Unsupported API signing algorithm");
    } catch {
      throw new SpotHistoryReadError("input");
    }
  }
  const requestedAt = new Date(now()).toISOString();
  const cancellation = new AbortController();
  const operation = AbortSignal.any([
    cancellation.signal,
    AbortSignal.timeout(DEADLINE_MS),
    ...(dependencies.signal ? [dependencies.signal] : []),
  ]);
  const credentials = Object.values(input.credentials).filter(
    (value): value is string => typeof value === "string",
  );
  const credentialFingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        owner: input.ownerId,
        exchange: input.exchangeSlug,
        apiKey: input.credentials.apiKey ?? null,
        uid: input.credentials.uid ?? null,
        // Some read APIs identify the key using only one secret token. Hash it
        // first and scope again by app owner and exchange; never return the token.
        ...(input.credentials.apiKey
          ? {}
          : {
              secretCredential: createHash("sha256")
                .update(input.credentials.secret ?? "")
                .digest("hex"),
            }),
      }),
    )
    .digest("hex");
  let adapter: SpotHistoryAdapter | undefined;
  let restoreNonce: (() => void) | undefined;
  let restoreParseTrade: (() => void) | undefined;
  let requests = 0,
    totalBytes = 0,
    phase: "markets" | "history" | "orders" = "markets";
  const originalRows = new WeakMap<object, unknown>();
  let coinbaseProduct: NonNullable<SpotHistoryResult["coinbaseExchangeEvidence"]>["product"] | undefined;
  let coinbaseQuery: NonNullable<SpotHistoryResult["coinbaseExchangeEvidence"]>["request"] | undefined;
  let coinbaseProductId: string | undefined;
  let coinbasePageIds: Set<string> | undefined;
  let coinbaseAfterHeader: string | null = null;
  let coinbasePagination: NonNullable<SpotHistoryResult["coinbaseExchangeEvidence"]>["pagination"];
  let coinbaseHistoryRequests = 0;
  const gatePair = input.symbol.replace("/", "_");
  let gateMarket: NonNullable<SpotHistoryResult["gateEvidence"]>["market"] | undefined;
  let gateDerivedQuote: string | undefined;
  let gateQuery: NonNullable<SpotHistoryResult["gateEvidence"]>["request"] | undefined;
  let gateMarketRequests = 0, gateHistoryRequests = 0;
  const htxSymbol = input.symbol.replace("/", "").toLowerCase();
  let htxMarket: NonNullable<SpotHistoryResult["htxEvidence"]>["market"] | undefined;
  let htxQuery: NonNullable<SpotHistoryResult["htxEvidence"]>["request"] | undefined;
  let htxPageIds: string[] = [];
  let htxMarketRequests = 0, htxHistoryRequests = 0;
  const cryptoComSymbol = input.symbol.replace("/", "_");
  let cryptoComMarket: NonNullable<SpotHistoryResult["cryptoComEvidence"]>["market"] | undefined;
  let cryptoComQuery: NonNullable<SpotHistoryResult["cryptoComEvidence"]>["request"] | undefined;
  let cryptoComPageIds: string[] = [], cryptoComAccountId: string | null = null;
  let cryptoComRequestId: string | undefined;
  let cryptoComMarketRequests = 0, cryptoComHistoryRequests = 0;
  let bitfinexStep: "markets" | "account-before" | "permissions-before" | "history" | "account-after" | "permissions-after" = "markets";
  let bitfinexResolved: ReturnType<typeof resolveBitfinexMarket> | undefined;
  let bitfinexConfig: NonNullable<SpotHistoryResult["bitfinexEvidence"]>["market"] | undefined;
  let bitfinexQuery: NonNullable<SpotHistoryResult["bitfinexEvidence"]>["request"] | undefined;
  let bitfinexAccountBefore: ReturnType<typeof bitfinexAccount> | undefined, bitfinexAccountAfter: ReturnType<typeof bitfinexAccount> | undefined;
  let bitfinexPermissionsBefore: BitfinexPermission[] | undefined, bitfinexPermissionsAfter: BitfinexPermission[] | undefined;
  let bitfinexPageIds: string[] = [], bitfinexLastNonce = 0;
  const bitfinexSteps = new Set<string>();
  const bingxSymbol = input.symbol.replace("/", "-");
  let bingxStep: "markets" | "account-before" | "permissions-before" | "history" | "account-after" | "permissions-after" = "markets";
  let bingxMarket: NonNullable<SpotHistoryResult["bingxEvidence"]>["market"] | undefined;
  let bingxQuery: NonNullable<SpotHistoryResult["bingxEvidence"]>["request"] | undefined;
  let bingxAccountBefore: { id: string } | undefined, bingxAccountAfter: { id: string } | undefined;
  let bingxPermissionsBefore: ["2"] | undefined, bingxPermissionsAfter: ["2"] | undefined;
  let bingxPageIds: string[] = [], bingxLastTimestamp = 0;
  const bingxSteps = new Set<string>();
  const tokocryptoSymbol = input.symbol.replace("/", "_");
  let tokocryptoMarket: NonNullable<SpotHistoryResult["tokocryptoEvidence"]>["market"] | undefined;
  let tokocryptoQuery: NonNullable<SpotHistoryResult["tokocryptoEvidence"]>["request"] | undefined;
  let tokocryptoPageIds: string[] = [], tokocryptoLastTimestamp = 0;
  const tokocryptoSteps = new Set<string>();
  const requestClock = dependencies.requestClock ?? (() => performance.now());
  let bingxLastRequestAt: number | undefined;
  const pacedRequestTime = () => {
    const value = requestClock();
    if (!Number.isFinite(value) || value < 0 || (bingxLastRequestAt !== undefined && value < bingxLastRequestAt))
      throw new SpotHistoryReadError("invalid");
    return value;
  };
  try {
    adapter = await bounded(
      (dependencies.createAdapter ?? createAdapter)(
        capability.adapterId,
        input,
      ),
      operation,
    );
    if (
      adapter.has.spot !== true ||
      adapter.has.fetchMyTrades !== true ||
      Object.entries(adapter.requiredCredentials).some(
        ([key, required]) =>
          required &&
          !capability.credentials.includes(
            key as keyof typeof input.credentials,
          ),
      )
    ) {
      throw new SpotHistoryReadError("unsupported");
    }
    if (capability.adapterId === "bitfinex") {
      const target = adapter, originalNonce = adapter.nonce;
      let last = 0;
      restoreNonce = () => { target.nonce = originalNonce; };
      adapter.nonce = () => {
        const clock = now();
        if (!Number.isSafeInteger(clock) || clock <= 0) throw new SpotHistoryReadError("invalid");
        const nonce = Math.max(clock * 1000, last + 1);
        if (!Number.isSafeInteger(nonce)) throw new SpotHistoryReadError("invalid");
        return (last = nonce);
      };
    }
    if (capability.adapterId === "bingx" || capability.adapterId === "tokocrypto") {
      const target = adapter, originalNonce = adapter.nonce;
      restoreNonce = () => { target.nonce = originalNonce; };
      adapter.nonce = () => {
        const timestamp = now();
        if (!Number.isSafeInteger(timestamp) || timestamp <= 0) throw new SpotHistoryReadError("invalid");
        if (capability.adapterId === "tokocrypto") {
          if (timestamp < Date.parse(requestedAt)) throw new SpotHistoryReadError("invalid");
          return (tokocryptoLastTimestamp = timestamp);
        }
        return (bingxLastTimestamp = timestamp);
      };
    }
    adapter.number = String;
    adapter.verbose = false;
    adapter.options.defaultType = "spot";
    adapter.options.maxRetriesOnFailure = 0;
    // loadMarkets would otherwise fetch currencies, sometimes using private APIs.
    adapter.has.fetchCurrencies = false;
    adapter.enableLastHttpResponse = false;
    adapter.enableLastJsonResponse = false;
    adapter.enableLastResponseHeaders = false;
    const normalParse = adapter.parseJson.bind(adapter);
    adapter.parseJson = (body) => {
      if (["coinbaseexchange", "gate", "htx", "cryptocom", "bitfinex", "bingx", "tokocrypto"].includes(capability.adapterId)) {
        try { assertUniqueJsonKeys(body); } catch { throw new SpotHistoryReadError("invalid"); }
      }
      const exact = exactJson(body);
      if (capability.adapterId === "tokocrypto") {
        if (!isObject(exact) || gateText(exact.code) !== "0" || !isObject(exact.data) || !Array.isArray(exact.data.list))
          throw new SpotHistoryReadError("invalid");
        const list = exact.data.list;
        if (phase === "markets") {
          if (list.length > 20_000) throw new SpotHistoryReadError("size");
          const symbols = new Set<string>();
          for (const row of list) {
            if (!isObject(row) || typeof row.symbol !== "string" || row.symbol.length === 0 || row.symbol.length > 128 ||
                /\p{C}/u.test(row.symbol) || symbols.has(row.symbol)) throw new SpotHistoryReadError("market");
            symbols.add(row.symbol);
          }
          const selected = list.find(row => row.symbol === tokocryptoSymbol), [base, quote] = input.symbol.split("/");
          if (!isObject(selected) || selected.baseAsset !== base || selected.quoteAsset !== quote) throw new SpotHistoryReadError("market");
        } else {
          if (list.length > SPOT_HISTORY_MAX_RECORDS) throw new SpotHistoryReadError("size");
          const ids = new Set<string>();
          for (const row of list) {
            if (!isObject(row) || row.symbol !== tokocryptoSymbol) throw new SpotHistoryReadError("invalid");
            const id = gateText(row.tradeId);
            if (id === null || !TOKOCRYPTO_ID.test(id) || ids.has(id)) throw new SpotHistoryReadError("invalid");
            for (const field of ["orderId", "matchId"]) {
              if (Object.hasOwn(row, field)) {
                const value = gateText(row[field]);
                if (value === null || !TOKOCRYPTO_ID.test(value)) throw new SpotHistoryReadError("invalid");
              }
            }
            tokocryptoTimestamp(row, requestedAt);
            ids.add(id);
          }
          tokocryptoPageIds = [...ids];
        }
      }
      if (capability.adapterId === "bingx") {
        if (bingxStep.startsWith("permissions-")) {
          const permissions = bingxPermissions(exact, input.credentials.apiKey!);
          if (bingxStep === "permissions-before") bingxPermissionsBefore = permissions;
          else bingxPermissionsAfter = permissions;
        } else if (bingxStep.startsWith("account-")) {
          const account = bingxAccount(exact);
          if (bingxStep === "account-before") bingxAccountBefore = account;
          else {
            if (account.id !== bingxAccountBefore?.id) throw new SpotHistoryReadError("credentials");
            bingxAccountAfter = account;
          }
        } else {
          if (!isObject(exact) || gateText(exact.code) !== "0" || !isObject(exact.data)) throw new SpotHistoryReadError("invalid");
          if (bingxStep === "markets") {
            const symbols = exact.data.symbols;
            if (!Array.isArray(symbols) || symbols.length !== 1 || !isObject(symbols[0]) || symbols[0].symbol !== bingxSymbol)
              throw new SpotHistoryReadError("market");
          } else {
            const fills = exact.data.fills;
            if (!Array.isArray(fills)) throw new SpotHistoryReadError("invalid");
            if (fills.length > SPOT_HISTORY_MAX_RECORDS) throw new SpotHistoryReadError("size");
            const ids = new Set<string>();
            for (const row of fills) {
              if (!isObject(row) || row.symbol !== bingxSymbol) throw new SpotHistoryReadError("invalid");
              const id = gateText(row.id);
              if (id === null || !BINGX_TRADE_ID.test(id) || ids.has(id)) throw new SpotHistoryReadError("invalid");
              bingxTimestamp(row, requestedAt);
              ids.add(id);
            }
            bingxPageIds = [...ids];
          }
        }
      }
      if (capability.adapterId === "bitfinex") {
        if (!Array.isArray(exact)) throw new SpotHistoryReadError("invalid");
        if (bitfinexStep === "markets") {
          try { bitfinexResolved = resolveBitfinexMarket(exact, input.symbol); } catch { throw new SpotHistoryReadError("market"); }
        } else if (bitfinexStep === "history") {
          if (exact.length > SPOT_HISTORY_MAX_RECORDS) throw new SpotHistoryReadError("size");
          const ids = new Set<string>();
          for (const row of exact) {
            if (!Array.isArray(row) || row.length < 6 || row.length > 4096 || row[1] !== bitfinexResolved?.id) throw new SpotHistoryReadError("invalid");
            const id = gateText(row[0]);
            if (id === null || !BITFINEX_TRADE_ID.test(id) || ids.has(id)) throw new SpotHistoryReadError("invalid");
            bitfinexTimestamp(row, requestedAt);
            ids.add(id);
          }
          bitfinexPageIds = [...ids];
        } else if (bitfinexStep === "account-before") bitfinexAccountBefore = bitfinexAccount(exact);
        else if (bitfinexStep === "account-after") {
          bitfinexAccountAfter = bitfinexAccount(exact);
          if (bitfinexAccountAfter.id !== bitfinexAccountBefore?.id) throw new SpotHistoryReadError("credentials");
        } else if (bitfinexStep === "permissions-before") bitfinexPermissionsBefore = bitfinexPermissions(exact);
        else {
          bitfinexPermissionsAfter = bitfinexPermissions(exact);
          if (!bitfinexPermissionsBefore || bitfinexPermissionKey(bitfinexPermissionsBefore) !== bitfinexPermissionKey(bitfinexPermissionsAfter))
            throw new SpotHistoryReadError("credentials");
        }
      }
      if (capability.adapterId === "cryptocom") {
        const expectedMethod = phase === "markets" ? "public/get-instruments" : "private/get-trades";
        if (!isObject(exact) || gateText(exact.code) !== "0" || exact.method !== expectedMethod ||
            !isObject(exact.result) || !Array.isArray(exact.result.data) ||
            (phase === "history" && (!cryptoComRequestId || gateText(exact.id) !== cryptoComRequestId)))
          throw new SpotHistoryReadError("invalid");
        const data = exact.result.data;
        if (phase === "markets") {
          const symbols = new Set<string>();
          for (const row of data) {
            if (!isObject(row) || typeof row.symbol !== "string" || !row.symbol || row.symbol.length > 128 || /\p{C}/u.test(row.symbol) || symbols.has(row.symbol))
              throw new SpotHistoryReadError("market");
            symbols.add(row.symbol);
          }
          const selected = data.find(row => isObject(row) && row.symbol === cryptoComSymbol), [base, quote] = input.symbol.split("/");
          if (!isObject(selected) || selected.base_ccy !== base || selected.quote_ccy !== quote || selected.inst_type !== "CCY_PAIR" ||
              (selected.product_type !== undefined && (typeof selected.product_type !== "string" || !selected.product_type || selected.product_type.length > 256 || /\p{C}/u.test(selected.product_type))))
            throw new SpotHistoryReadError("market");
        } else {
          if (phase !== "history") throw new SpotHistoryReadError("invalid");
          if (data.length > SPOT_HISTORY_MAX_RECORDS) throw new SpotHistoryReadError("size");
          const ids = new Set<string>();
          for (const row of data) {
            if (!isObject(row) || row.instrument_name !== cryptoComSymbol) throw new SpotHistoryReadError("invalid");
            const id = gateText(row.trade_id);
            if (id === null || !CRYPTO_COM_TRADE_ID.test(id) || ids.has(id)) throw new SpotHistoryReadError("invalid");
            for (const field of ["order_id", "trade_match_id"]) {
              if (Object.hasOwn(row, field)) {
                const value = gateText(row[field]);
                if (value === null || !CRYPTO_COM_TRADE_ID.test(value)) throw new SpotHistoryReadError("invalid");
              }
            }
            if (typeof row.account_id !== "string" || !row.account_id.trim() || row.account_id.length > 256 || /\p{C}/u.test(row.account_id) ||
                (cryptoComAccountId !== null && row.account_id !== cryptoComAccountId)) throw new SpotHistoryReadError("invalid");
            cryptoComAccountId = row.account_id;
            cryptoComTimestamp(row, requestedAt);
            ids.add(id);
          }
          cryptoComPageIds = [...ids];
        }
      }
      if (capability.adapterId === "htx") {
        if (!isObject(exact) || exact.status !== "ok" || !Array.isArray(exact.data)) throw new SpotHistoryReadError("invalid");
        if (phase === "markets") {
          const symbols = new Set<string>();
          for (const row of exact.data) {
            // The public catalogue also contains Unicode token names. Only the
            // selected symbol must match the request's exact base/quote pair.
            if (!isObject(row) || typeof row.symbol !== "string" || !row.symbol || row.symbol.length > 128 || /\p{C}/u.test(row.symbol) || symbols.has(row.symbol))
              throw new SpotHistoryReadError("market");
            symbols.add(row.symbol);
          }
          const market = exact.data.find(row => isObject(row) && row.symbol === htxSymbol);
          const [base, quote] = input.symbol.toLowerCase().split("/");
          if (!isObject(market) || market["base-currency"] !== base || market["quote-currency"] !== quote)
            throw new SpotHistoryReadError("market");
        } else {
          if (phase !== "history" || !htxQuery) throw new SpotHistoryReadError("invalid");
          if (exact.data.length > SPOT_HISTORY_MAX_RECORDS) throw new SpotHistoryReadError("size");
          const ids = new Set<string>();
          htxPageIds = [];
          for (const row of exact.data) {
            if (!isObject(row) || row.symbol !== htxSymbol) throw new SpotHistoryReadError("invalid");
            const id = gateText(row.id);
            if (id === null || !HTX_RECORD_ID.test(id) || ids.has(id)) throw new SpotHistoryReadError("invalid");
            ids.add(id); htxPageIds.push(id);
            htxTimestamp(row, requestedAt);
          }
        }
      }
      if (capability.adapterId === "gate") {
        if (phase === "markets") {
          const [base, quote] = input.symbol.split("/");
          if (!isObject(exact) || exact.id !== gatePair || exact.base !== base || exact.quote !== quote)
            throw new SpotHistoryReadError("market");
        } else {
          if (phase !== "history" || !gateQuery || !Array.isArray(exact)) throw new SpotHistoryReadError("invalid");
          if (exact.length > SPOT_HISTORY_MAX_RECORDS) throw new SpotHistoryReadError("size");
          const ids = new Set<string>();
          for (const row of exact) {
            if (!isObject(row) || row.currency_pair !== gatePair) throw new SpotHistoryReadError("invalid");
            const id = gateText(row.id), order = gateText(row.order_id);
            if (id === null || !GATE_TRADE_ID.test(id) || ids.has(id) ||
                (row.order_id !== undefined && row.order_id !== null && (order === null || !GATE_TRADE_ID.test(order))))
              throw new SpotHistoryReadError("invalid");
            ids.add(id);
            gateTimestamp(row, requestedAt);
          }
        }
      }
      if (phase === "markets" && capability.adapterId === "coinbaseexchange") {
        // CCXT converts an object into an array and overwrites duplicate IDs.
        // Reject both before they can hide contradictory native market proof.
        if (!Array.isArray(exact)) throw new SpotHistoryReadError("market");
        const productIds = new Set<string>();
        for (const product of exact) {
          if (!isObject(product) || typeof product.id !== "string" ||
              !/^[A-Za-z0-9_-]{1,128}$/.test(product.id) || productIds.has(product.id))
            throw new SpotHistoryReadError("market");
          productIds.add(product.id);
        }
      }
      if (phase === "history" && capability.adapterId === "coinbaseexchange") {
        if (!coinbaseQuery || !Array.isArray(exact)) throw new SpotHistoryReadError("invalid");
        if (exact.length > SPOT_HISTORY_MAX_RECORDS) throw new SpotHistoryReadError("size");
        coinbasePageIds = new Set();
        let previousId = input.coinbaseAfter;
        let descending = true;
        let account: string | undefined;
        for (const row of exact) {
          if (!isObject(row) || row.product_id !== coinbaseProductId) throw new SpotHistoryReadError("invalid");
          const id = row.trade_id instanceof ExactNumber ? row.trade_id.source : row.trade_id;
          if (typeof id !== "string" || !COINBASE_EXCHANGE_TRADE_ID.test(id) || coinbasePageIds.has(id)) throw new SpotHistoryReadError("invalid");
          if (input.coinbaseAfter !== undefined && BigInt(id) >= BigInt(input.coinbaseAfter)) throw new SpotHistoryReadError("invalid");
          if (previousId !== undefined && BigInt(id) >= BigInt(previousId)) descending = false;
          previousId = id;
          coinbasePageIds.add(id);
          try {
            if (coinbaseExchangeTimestamp(row.created_at) > Date.parse(requestedAt)) throw new Error();
          } catch { throw new SpotHistoryReadError("invalid"); }
          // Missing account metadata remains downloadable but cannot be promoted.
          // When supplied it must identify one native user/profile throughout.
          if (row.user_id !== undefined || row.profile_id !== undefined) {
            if (typeof row.user_id !== "string" || !COINBASE_EXCHANGE_USER_ID.test(row.user_id) ||
                typeof row.profile_id !== "string" || !COINBASE_EXCHANGE_UUID.test(row.profile_id)) throw new SpotHistoryReadError("invalid");
            const identity = JSON.stringify([row.user_id, row.profile_id]);
            if (account !== undefined && account !== identity) throw new SpotHistoryReadError("invalid");
            account = identity;
          }
        }
        // Use only the provider's cursor, never an ID guessed from normalized
        // (potentially filtered/reordered) rows. Missing/malformed headers keep
        // this page downloadable but cannot establish a next page or coverage.
        const nextAfter = coinbaseAfterHeader !== null && COINBASE_EXCHANGE_TRADE_ID.test(coinbaseAfterHeader) &&
          descending && exact.length > 0 && coinbaseAfterHeader === previousId ? coinbaseAfterHeader : null;
        if (input.coinbaseAfter !== undefined && !descending) throw new SpotHistoryReadError("invalid");
        coinbasePagination = { nextAfter, state: exact.length === 0 ? "empty-page" : nextAfter ? "more" : "cursor-unavailable" };
      }
      if (phase === "history" && capability.adapterId === "bitopro") {
        // safeList(..., []) and CCXT's local limit must not hide malformed or
        // oversized native pages as successful empty/truncated results.
        if (!isObject(exact) || !Array.isArray(exact.data))
          throw new SpotHistoryReadError("invalid");
        if (exact.data.length > SPOT_HISTORY_MAX_RECORDS)
          throw new SpotHistoryReadError("size");
      }
      if (phase === "history" && ["gemini", "whitebit", "bitvavo"].includes(capability.adapterId)) {
        // These selected-market endpoints return an array. Validate it before
        // CCXT can turn malformed objects into rows or silently cap a page.
        if (!Array.isArray(exact)) throw new SpotHistoryReadError("invalid");
        if (exact.length > SPOT_HISTORY_MAX_RECORDS)
          throw new SpotHistoryReadError("size");
        for (const row of exact) {
          ledgerPageTimestamp(capability.adapterId as "gemini" | "whitebit" | "bitvavo", row, Date.parse(requestedAt));
          // CCXT filters other markets out before returning parsed trades. A
          // wrong-market response must not become a successful empty page.
          if (capability.adapterId === "bitvavo" &&
              (!isObject(row) || row.market !== input.symbol.replace("/", "-")))
            throw new SpotHistoryReadError("invalid");
        }
      }
      if (phase === "orders" && !isObject(exact)) throw new SpotHistoryReadError("invalid");
      const normal = normalParse(body);
      if (phase !== "markets" || ["coinbaseexchange", "gate", "htx", "cryptocom", "bitfinex", "bingx", "tokocrypto"].includes(capability.adapterId)) pairOriginal(normal, exact, originalRows);
      return normal;
    };
    if (capability.adapterId === "bitopro") {
      if (typeof adapter.parseTrade !== "function")
        throw new SpotHistoryReadError("version");
      const target = adapter, originalParseTrade = adapter.parseTrade;
      restoreParseTrade = () => { target.parseTrade = originalParseTrade; };
      adapter.parseTrade = (trade, market) => {
        if (phase !== "history") return originalParseTrade.call(target, trade, market);
        const source = isObject(trade) ? originalRows.get(trade) : undefined;
        const timestamp = bitoproTradeTimestamp(source, Date.parse(requestedAt));
        const projected = originalParseTrade.call(target, trade, market);
        if (!isObject(projected) || projected.info !== trade)
          throw new SpotHistoryReadError("invalid");
        return { ...projected, timestamp, datetime: new Date(timestamp).toISOString() };
      };
    }
    const selectedAdapter = adapter;
    adapter.fetch = async (value, method = "GET", headers, body) => {
      if (operation.aborted) throw new SpotHistoryReadError("timeout");
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        throw new SpotHistoryReadError("transport");
      }
      if (
        url.protocol !== "https:" ||
        url.port ||
        url.username ||
        url.password ||
        url.hash ||
        !capability.apiHosts.includes(url.hostname) ||
        !["GET", "POST"].includes(method) ||
        (body !== undefined &&
          (typeof body !== "string" || body.length > 32_768))
      )
        throw new SpotHistoryReadError("transport");
      if (capability.adapterId === "tokocrypto") {
        if (url.hostname !== "www.tokocrypto.com" || method !== "GET" || body !== undefined || tokocryptoSteps.has(phase))
          throw new SpotHistoryReadError("transport");
        tokocryptoSteps.add(phase);
        if (phase === "markets") {
          if (url.pathname !== "/open/v1/common/symbols" || url.search || Object.keys(headers ?? {}).length !== 0)
            throw new SpotHistoryReadError("transport");
        } else {
          const expected = { timestamp: String(tokocryptoLastTimestamp), symbol: tokocryptoSymbol,
            startTime: String(range.startTime), endTime: String(range.endTime), limit: "100", recvWindow: "5000" };
          const params = [...url.searchParams], signature = url.searchParams.get("signature");
          const headerMap = Object.fromEntries(Object.entries(headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
          if (phase !== "history" || url.pathname !== "/open/v1/orders/trades" ||
              params.length !== 7 || new Set(params.map(([key]) => key)).size !== 7 ||
              Object.entries(expected).some(([key, value]) => url.searchParams.get(key) !== value) ||
              Object.keys(headerMap).length !== 1 || Object.keys(headers ?? {}).length !== 1 || headerMap["x-mbx-apikey"] !== input.credentials.apiKey ||
              !signature || !/^[0-9a-f]{64}$/.test(signature) || !url.search.endsWith(`signature=${signature}`) ||
              signature !== createHmac("sha256", input.credentials.secret!).update(url.search.slice(1).replace(/&signature=[^&]*$/, "")).digest("hex"))
            throw new SpotHistoryReadError("transport");
          if (!credentials.includes(signature)) credentials.push(signature);
          tokocryptoQuery = { method: "GET", path: "/open/v1/orders/trades", symbol: tokocryptoSymbol,
            startTime: range.startTime, endTime: range.endTime, limit: 100 };
        }
      }
      if (capability.adapterId === "bingx") {
        if (url.hostname !== "open-api.bingx.com" || method !== "GET" || body !== undefined || bingxSteps.has(bingxStep))
          throw new SpotHistoryReadError("transport");
        bingxSteps.add(bingxStep);
        const path = bingxStep === "markets" ? "/openApi/spot/v1/common/symbols" :
          bingxStep.startsWith("account-") ? "/openApi/account/v1/uid" :
          bingxStep.startsWith("permissions-") ? "/openApi/v1/account/apiPermissions" : "/openApi/spot/v1/trade/myTrades";
        const expected: Record<string, string> = { timestamp: String(bingxLastTimestamp),
          ...(bingxStep === "markets" ? { symbol: bingxSymbol } : bingxStep === "history" ?
            { symbol: bingxSymbol, startTime: String(range.startTime), endTime: String(range.endTime), limit: "100" } : {}) };
        const params = [...url.searchParams];
        const privateRequest = bingxStep !== "markets";
        if (url.pathname !== path || new Set(params.map(([key]) => key)).size !== params.length ||
            params.length !== Object.keys(expected).length + (privateRequest ? 1 : 0) ||
            Object.entries(expected).some(([key, value]) => url.searchParams.get(key) !== value))
          throw new SpotHistoryReadError("transport");
        if (privateRequest) {
          const signature = url.searchParams.get("signature"), signedQuery = url.search.slice(1).replace(/(?:^|&)signature=[^&]*$/, "");
          const headerMap = Object.fromEntries(Object.entries(headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
          if (Object.keys(headerMap).length !== 2 || Object.keys(headers ?? {}).length !== 2 ||
              headerMap["x-bx-apikey"] !== input.credentials.apiKey || headerMap["x-source-key"] !== "CCXT" ||
              !signature || !/^[0-9a-f]{64}$/.test(signature) || !url.search.endsWith(`signature=${signature}`) ||
              signature !== createHmac("sha256", input.credentials.secret!).update(signedQuery).digest("hex"))
            throw new SpotHistoryReadError("transport");
          if (!credentials.includes(signature)) credentials.push(signature);
        } else if (Object.keys(headers ?? {}).length !== 0) throw new SpotHistoryReadError("transport");
        if (bingxStep === "history") bingxQuery = { method: "GET", path: "/openApi/spot/v1/trade/myTrades", symbol: bingxSymbol,
          startTime: range.startTime, endTime: range.endTime, limit: 100 };
      }
      if (capability.adapterId === "bitfinex") {
        if (url.search || bitfinexSteps.has(bitfinexStep)) throw new SpotHistoryReadError("transport");
        bitfinexSteps.add(bitfinexStep);
        if (bitfinexStep === "markets") {
          if (url.hostname !== "api-pub.bitfinex.com" || method !== "GET" || body !== undefined ||
              url.pathname !== `/v2/conf/${BITFINEX_CONFIG_KEYS}` || Object.keys(headers ?? {}).length !== 0)
            throw new SpotHistoryReadError("transport");
        } else {
          const path = bitfinexStep.startsWith("account-") ? "/v2/auth/r/info/user" :
            bitfinexStep.startsWith("permissions-") ? "/v2/auth/r/permissions" : `/v2/auth/r/trades/${bitfinexResolved?.id}/hist`;
          if (url.hostname !== "api.bitfinex.com" || method !== "POST" || url.pathname !== path || typeof body !== "string")
            throw new SpotHistoryReadError("transport");
          let params: unknown;
          try { assertUniqueJsonKeys(body); params = JSON.parse(body); } catch { throw new SpotHistoryReadError("transport"); }
          const expected = bitfinexStep === "history" ? { start: range.startTime, end: range.endTime, limit: 100, sort: -1 } : {};
          if (!isObject(params) || Object.keys(params).length !== Object.keys(expected).length ||
              Object.entries(expected).some(([key, value]) => params[key] !== value)) throw new SpotHistoryReadError("transport");
          const pairs = Object.entries(headers ?? {}).map(([key, value]) => [key.toLowerCase(), value] as const);
          const auth = new Map(pairs), nonceText = auth.get("bfx-nonce"), signature = auth.get("bfx-signature");
          if (pairs.length !== 4 || auth.size !== 4 || auth.get("bfx-apikey") !== input.credentials.apiKey || auth.get("content-type") !== "application/json" ||
              !nonceText || !/^[1-9]\d{0,15}$/.test(nonceText) || !Number.isSafeInteger(Number(nonceText)) || Number(nonceText) <= bitfinexLastNonce ||
              !signature || !/^[0-9a-f]{96}$/.test(signature) ||
              signature !== createHmac("sha384", input.credentials.secret!).update(`/api${path}${nonceText}${body}`).digest("hex"))
            throw new SpotHistoryReadError("transport");
          bitfinexLastNonce = Number(nonceText);
          if (!credentials.includes(signature)) credentials.push(signature);
          if (bitfinexStep === "history") bitfinexQuery = { method: "POST", path, symbol: bitfinexResolved!.id,
            startTime: range.startTime, endTime: range.endTime, limit: 100, sort: -1 };
        }
      }
      if (capability.adapterId === "coinbaseexchange") {
        if (method !== "GET" || body !== undefined) throw new SpotHistoryReadError("transport");
        if (phase === "markets") {
          if (url.pathname !== "/products" || url.search || Object.keys(headers ?? {}).some(key => /^(cb-access-|authorization|cookie)/i.test(key)))
            throw new SpotHistoryReadError("transport");
        } else {
          const expected: Record<string, string> = { product_id: coinbaseProductId ?? "", limit: String(SPOT_HISTORY_MAX_RECORDS),
            start_date: new Date(range.startTime).toISOString(), end_date: new Date(range.endTime + 1).toISOString(), market_type: "spot" };
          if (input.coinbaseAfter !== undefined) expected.after = input.coinbaseAfter;
          if (phase !== "history" || url.pathname !== "/fills" || !coinbaseProductId || ++coinbaseHistoryRequests !== 1 ||
              [...url.searchParams].length !== Object.keys(expected).length ||
              Object.entries(expected).some(([key, value]) => url.searchParams.getAll(key).length !== 1 || url.searchParams.get(key) !== value))
            throw new SpotHistoryReadError("transport");
          // Signed headers are transient secrets too. Suppress a reflected
          // signature even when a provider places it under an innocuous key.
          for (const [key, value] of Object.entries(headers ?? {})) {
            if (/^cb-access-(key|sign|passphrase)$/i.test(key) && value && !credentials.includes(value)) credentials.push(value);
          }
          coinbaseQuery = { method: "GET", path: "/fills", productId: coinbaseProductId, marketType: "spot",
            startDate: expected.start_date, endDate: expected.end_date, limit: 100,
            ...(input.coinbaseAfter !== undefined ? { after: input.coinbaseAfter } : {}) };
        }
      }
      if (capability.adapterId === "gate") {
        if (method !== "GET" || body !== undefined) throw new SpotHistoryReadError("transport");
        if (phase === "markets") {
          if (++gateMarketRequests !== 1 || url.pathname !== `/api/v4/spot/currency_pairs/${gatePair}` || url.search ||
              Object.keys(headers ?? {}).some(key => /^(key|sign|timestamp|authorization|cookie)$/i.test(key)))
            throw new SpotHistoryReadError("transport");
        } else {
          const from = Math.floor(range.startTime / 1000), to = Math.floor(range.endTime / 1000);
          const expected = { currency_pair: gatePair, from: String(from), to: String(to), page: "1", limit: "100" };
          if (phase !== "history" || ++gateHistoryRequests !== 1 || url.pathname !== "/api/v4/spot/my_trades" ||
              [...url.searchParams].length !== Object.keys(expected).length ||
              Object.entries(expected).some(([key, value]) => url.searchParams.getAll(key).length !== 1 || url.searchParams.get(key) !== value))
            throw new SpotHistoryReadError("transport");
          for (const [key, value] of Object.entries(headers ?? {})) {
            if (/^(key|sign)$/i.test(key) && value && !credentials.includes(value)) credentials.push(value);
          }
          gateQuery = { method: "GET", path: "/api/v4/spot/my_trades", currencyPair: gatePair, from, to, page: 1, limit: 100 };
        }
      }
      if (capability.adapterId === "htx") {
        if (method !== "GET" || body !== undefined) throw new SpotHistoryReadError("transport");
        if (phase === "markets") {
          if (++htxMarketRequests !== 1 || url.pathname !== "/v1/common/symbols" || url.search ||
              Object.keys(headers ?? {}).some(key => /^(authorization|cookie|accesskeyid|signature)$/i.test(key)))
            throw new SpotHistoryReadError("transport");
        } else {
          const expected: Record<string, string> = { symbol: htxSymbol, "start-time": String(range.startTime), "end-time": String(range.endTime), size: "100", direct: "next",
            AccessKeyId: input.credentials.apiKey!, SignatureMethod: "HmacSHA256", SignatureVersion: "2" };
          if (input.htxFrom !== undefined) expected.from = input.htxFrom;
          const signature = url.searchParams.get("Signature"), timestamp = url.searchParams.get("Timestamp");
          if (phase !== "history" || ++htxHistoryRequests !== 1 || url.pathname !== "/v1/order/matchresults" ||
              [...url.searchParams].length !== Object.keys(expected).length + 2 ||
              Object.entries(expected).some(([key, value]) => url.searchParams.getAll(key).length !== 1 || url.searchParams.get(key) !== value) ||
              url.searchParams.getAll("Signature").length !== 1 || !signature || !/^[A-Za-z0-9+/]{43}=$/.test(signature) ||
              url.searchParams.getAll("Timestamp").length !== 1 || !timestamp || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(timestamp))
            throw new SpotHistoryReadError("transport");
          // HTX authentication is in the signed query. Both decoded and URL-
          // encoded reflections must be removed from downloadable source rows.
          for (const value of [signature, encodeURIComponent(signature)]) if (!credentials.includes(value)) credentials.push(value);
          htxQuery = { method: "GET", path: "/v1/order/matchresults", symbol: htxSymbol, startTime: range.startTime,
            endTime: range.endTime, size: 100, direct: "next", ...(input.htxFrom !== undefined ? { from: input.htxFrom } : {}) };
        }
      }
      if (capability.adapterId === "cryptocom") {
        if (url.hostname !== "api.crypto.com" || url.search) throw new SpotHistoryReadError("transport");
        if (phase === "markets") {
          if (++cryptoComMarketRequests !== 1 || method !== "GET" || body !== undefined || url.pathname !== "/exchange/v1/public/get-instruments" ||
              Object.keys(headers ?? {}).length !== 0) throw new SpotHistoryReadError("transport");
        } else {
          if (phase !== "history" || ++cryptoComHistoryRequests !== 1 || method !== "POST" || typeof body !== "string" ||
              url.pathname !== "/exchange/v1/private/get-trades") throw new SpotHistoryReadError("transport");
          let envelope: unknown;
          try { assertUniqueJsonKeys(body); envelope = JSON.parse(body); } catch { throw new SpotHistoryReadError("transport"); }
          const expected = { instrument_name: cryptoComSymbol, start_time: range.startTime, end_time: range.endTime + 1, limit: 100 };
          if (!isObject(envelope) || Object.keys(envelope).sort().join(",") !== "api_key,id,method,nonce,params,sig" ||
              envelope.method !== "private/get-trades" || envelope.api_key !== input.credentials.apiKey ||
              typeof envelope.id !== "string" || !/^(?:0|[1-9]\d{0,15})$/.test(envelope.id) || envelope.nonce !== envelope.id ||
              typeof envelope.sig !== "string" || !/^[0-9a-f]{64}$/.test(envelope.sig) || !isObject(envelope.params) ||
              Object.keys(envelope.params).length !== Object.keys(expected).length ||
              Object.entries(expected).some(([key, value]) => (envelope.params as Record<string, unknown>)[key] !== value) ||
              Object.keys(headers ?? {}).length !== 1 || !Object.entries(headers ?? {}).some(([key, value]) => key.toLowerCase() === "content-type" && value === "application/json"))
            throw new SpotHistoryReadError("transport");
          const params = Object.entries(expected).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => key + value).join("");
          const signature = createHmac("sha256", input.credentials.secret!).update(`private/get-trades${envelope.id}${input.credentials.apiKey}${params}${envelope.nonce}`).digest("hex");
          if (envelope.sig !== signature) throw new SpotHistoryReadError("transport");
          if (!credentials.includes(signature)) credentials.push(signature);
          cryptoComRequestId = envelope.id;
          cryptoComQuery = { method: "POST", path: "/exchange/v1/private/get-trades", instrumentName: cryptoComSymbol,
            startTime: range.startTime, endTime: range.endTime + 1, limit: 100 };
          // The native private method allows one request/sec/key. Share this
          // budget across app owners using the same key, without storing it.
          const tradesBudget = await bounded(dependencies.requestBudget
            ? dependencies.requestBudget("cryptocom:private")
            : checkRateLimit(`exchange:cryptocom:trades:${createHash("sha256").update(input.credentials.apiKey!).digest("hex")}`, getCryptoComTradesRateLimit()), operation);
          if (!tradesBudget.ok) throw new SpotHistoryReadError("limit", tradesBudget.reset);
        }
      }
      if (++requests > (capability.adapterId === "bitvavo" ? SPOT_HISTORY_MAX_RECORDS + 2 : MAX_REQUESTS)) throw new SpotHistoryReadError("size");
      if (capability.adapterId === "bingx" && bingxLastRequestAt !== undefined) {
        // CCXT's UID/private endpoint costs do not guarantee the public1/sec
        // provider budget. Pace the whole manual sequence independently of it.
        let remaining = 1001 - (pacedRequestTime() - bingxLastRequestAt);
        while (remaining > 0) {
          await requestPause(Math.ceil(remaining), operation);
          remaining = 1001 - (pacedRequestTime() - bingxLastRequestAt);
        }
      }
      const budget = await bounded(
        dependencies.requestBudget
          ? dependencies.requestBudget(capability.adapterId)
          : checkRateLimit(
              `exchange:spot:${capability.adapterId}:requests`,
              capability.adapterId === "bingx" ? getBingxRequestRateLimit() : capability.adapterId === "bitfinex" ? getBitfinexRequestRateLimit() : getExchangeRequestRateLimit(capability.adapterId === "bitvavo" ? "bitvavo" : undefined),
            ),
        operation,
      );
      if (!budget.ok) throw new SpotHistoryReadError("limit", budget.reset);
      if (capability.adapterId === "bingx") {
        // The retention edge can expire during UID/permission reads or pacing.
        // Invalid bounds can make BingX fall back to its last24h default.
        if (bingxStep === "history") {
          const currentRange = spotHistoryTimeRange(input, now());
          if (!currentRange || currentRange.startTime !== range.startTime || currentRange.endTime !== range.endTime)
            throw new SpotHistoryReadError("input");
        }
        bingxLastRequestAt = pacedRequestTime();
      }
      const signal = AbortSignal.any([operation, AbortSignal.timeout(8_000)]);
      const response = await bounded(
        (dependencies.fetch ?? fetchSourceHttps)(url.href, {
          method,
          headers,
          body,
          signal,
          redirect: "error",
          cache: "no-store",
        }).then(response => {
          // A transport can settle after bounded() has rejected on abort.
          // Close that late body too, before any parsing or follow-up request.
          if (signal.aborted) {
            void response.body?.cancel().catch(() => undefined);
            throw new SpotHistoryReadError("timeout");
          }
          return response;
        }),
        signal,
      );
      if (
        response.redirected ||
        (response.status >= 300 && response.status < 400)
      ) {
        void response.body?.cancel();
        throw new SpotHistoryReadError("transport");
      }
      if ([418, 429].includes(response.status)) {
        void response.body?.cancel();
        throw new SpotHistoryReadError("limit");
      }
      if ([401, 403].includes(response.status)) {
        void response.body?.cancel();
        throw new SpotHistoryReadError("credentials");
      }
      if (!response.ok) {
        void response.body?.cancel();
        throw new SpotHistoryReadError("unavailable");
      }
      if (capability.adapterId === "coinbaseexchange" && phase === "history")
        coinbaseAfterHeader = response.headers.get("cb-after");
      const declared = response.headers.get("content-length");
      if (
        declared &&
        (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)
      ) {
        void response.body?.cancel();
        throw new SpotHistoryReadError("size");
      }
      if (!response.body) throw new SpotHistoryReadError("invalid");
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        for (;;) {
          const { value: chunk, done } = await bounded(reader.read(), signal);
          if (done) break;
          length += chunk.byteLength;
          totalBytes += chunk.byteLength;
          if (length > MAX_BODY_BYTES || totalBytes > MAX_TOTAL_BYTES)
            throw new SpotHistoryReadError("size");
          chunks.push(chunk);
        }
      } catch (error) {
        void reader.cancel().catch(() => undefined);
        throw error;
      } finally {
        reader.releaseLock();
      }
      const merged = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const responseBody = new TextDecoder("utf-8", { fatal: true }).decode(
        merged,
      );
      // Never expose or log request headers/body, credential echoes or auth tokens.
      return selectedAdapter.handleRestResponse(
        new Response(responseBody, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        }),
        url.href,
        method,
        headers,
        body,
      );
    };
    let market: Record<string, unknown>;
    if (capability.adapterId === "tokocrypto") {
      if (typeof adapter.publicGetOpenV1CommonSymbols !== "function" || typeof adapter.privateGetOpenV1OrdersTrades !== "function")
        throw new SpotHistoryReadError("version");
      const response = await bounded(adapter.publicGetOpenV1CommonSymbols({}), operation);
      if (!isObject(response) || !isObject(response.data) || !Array.isArray(response.data.list)) throw new SpotHistoryReadError("market");
      const selected = response.data.list.find(row => isObject(row) && row.symbol === tokocryptoSymbol);
      if (!isObject(selected)) throw new SpotHistoryReadError("market");
      const source = sourceRow(originalRows.get(selected), credentials, undefined, true), [base, quote] = input.symbol.split("/");
      tokocryptoMarket = { symbol: tokocryptoSymbol, base, quote, rawJson: source.rawJson, jsonNumberPaths: source.jsonNumberPaths };
      // Native MAIN/NEXT routing and current enable flags do not change the
      // identity of historical spot fills. Keep that metadata in source proof.
      market = { id: tokocryptoSymbol, symbol: input.symbol, spot: true };
    } else if (capability.adapterId === "bingx") {
      if (typeof adapter.spotV1PublicGetCommonSymbols !== "function" || typeof adapter.accountV1PrivateGetUid !== "function" ||
          typeof adapter.accountV1PrivateGetAccountApiPermissions !== "function" || typeof adapter.spotV1PrivateGetTradeMyTrades !== "function")
        throw new SpotHistoryReadError("version");
      const response = await bounded(adapter.spotV1PublicGetCommonSymbols({ symbol: bingxSymbol }), operation);
      if (!isObject(response) || !isObject(response.data) || !Array.isArray(response.data.symbols) || !isObject(response.data.symbols[0]))
        throw new SpotHistoryReadError("market");
      const source = sourceRow(originalRows.get(response.data.symbols[0]), credentials);
      bingxMarket = { symbol: bingxSymbol, rawJson: source.rawJson, jsonNumberPaths: source.jsonNumberPaths };
      bingxStep = "account-before";
      await bounded(adapter.accountV1PrivateGetUid({}), operation);
      bingxStep = "permissions-before";
      await bounded(adapter.accountV1PrivateGetAccountApiPermissions({}), operation);
      market = { id: bingxSymbol, symbol: input.symbol, spot: true };
    } else if (capability.adapterId === "bitfinex") {
      if (typeof adapter.publicGetConfConfig !== "function" || typeof adapter.privatePostAuthRInfoUser !== "function" ||
          typeof adapter.privatePostAuthRPermissions !== "function" || typeof adapter.privatePostAuthRTradesSymbolHist !== "function")
        throw new SpotHistoryReadError("version");
      const response = await bounded(adapter.publicGetConfConfig({ config: BITFINEX_CONFIG_KEYS }), operation);
      if (!Array.isArray(response) || !bitfinexResolved) throw new SpotHistoryReadError("market");
      const source = sourceRow(originalRows.get(response), credentials, "config");
      if (source.rawStatus === "source-row") bitfinexConfig = { config: BITFINEX_CONFIG_KEYS, rawJson: source.rawJson, jsonNumberPaths: source.jsonNumberPaths };
      bitfinexStep = "account-before";
      await bounded(adapter.privatePostAuthRInfoUser({}), operation);
      bitfinexStep = "permissions-before";
      await bounded(adapter.privatePostAuthRPermissions({}), operation);
      market = { id: bitfinexResolved.id, symbol: input.symbol, spot: true };
    } else if (capability.adapterId === "cryptocom") {
      if (typeof adapter.v1PublicGetPublicGetInstruments !== "function" || typeof adapter.v1PrivatePostPrivateGetTrades !== "function")
        throw new SpotHistoryReadError("version");
      const response = await bounded(adapter.v1PublicGetPublicGetInstruments(), operation);
      if (!isObject(response) || !isObject(response.result) || !Array.isArray(response.result.data)) throw new SpotHistoryReadError("market");
      const native = response.result.data.find(row => isObject(row) && row.symbol === cryptoComSymbol);
      if (!isObject(native)) throw new SpotHistoryReadError("market");
      const source = sourceRow(originalRows.get(native), credentials);
      if (source.rawStatus === "source-row") cryptoComMarket = { rawJson: source.rawJson, jsonNumberPaths: source.jsonNumberPaths };
      market = { id: cryptoComSymbol, symbol: input.symbol, spot: true };
    } else if (capability.adapterId === "htx") {
      if (typeof adapter.spotPublicGetV1CommonSymbols !== "function" || typeof adapter.spotPrivateGetV1OrderMatchresults !== "function")
        throw new SpotHistoryReadError("version");
      const response = await bounded(adapter.spotPublicGetV1CommonSymbols(), operation);
      if (!isObject(response) || !Array.isArray(response.data)) throw new SpotHistoryReadError("market");
      const native = response.data.find(row => isObject(row) && row.symbol === htxSymbol);
      if (!isObject(native)) throw new SpotHistoryReadError("market");
      const raw = sourceRow(originalRows.get(native), credentials);
      if (raw.rawStatus === "source-row") htxMarket = { rawJson: raw.rawJson, jsonNumberPaths: raw.jsonNumberPaths };
      market = { id: htxSymbol, symbol: input.symbol, spot: true };
    } else if (capability.adapterId === "gate") {
      if (typeof adapter.publicSpotGetCurrencyPairsCurrencyPair !== "function" || typeof adapter.privateSpotGetMyTrades !== "function")
        throw new SpotHistoryReadError("version");
      const native = await bounded(adapter.publicSpotGetCurrencyPairsCurrencyPair({ currency_pair: gatePair }), operation);
      if (!isObject(native)) throw new SpotHistoryReadError("market");
      const exact = originalRows.get(native);
      const raw = sourceRow(exact, credentials);
      if (raw.rawStatus === "source-row") {
        gateMarket = { rawJson: raw.rawJson, jsonNumberPaths: raw.jsonNumberPaths };
        if (isObject(exact) && (exact.trade_quotes === undefined || exact.trade_quotes === null ||
            (Array.isArray(exact.trade_quotes) && exact.trade_quotes.length === 0)))
          gateDerivedQuote = String(exact.quote);
      }
      market = { id: gatePair, symbol: input.symbol, spot: true };
    } else {
      // Deribit's full derivatives instrument list exceeds the response budget.
      // This fixed documented filter never comes from client-supplied parameters.
      await bounded(
        capability.adapterId === "deribit"
          ? adapter.loadMarkets(false, { kind: "spot" })
          : adapter.loadMarkets(),
        operation,
      );
      const loadedMarket = adapter.market(input.symbol);
      if (!isObject(loadedMarket)) throw new SpotHistoryReadError("market");
      market = loadedMarket;
    }
    if (
      !isObject(market) ||
      market.spot !== true ||
      market.contract === true ||
      market.swap === true ||
      market.future === true ||
      market.option === true ||
      market.symbol !== input.symbol
    )
      throw new SpotHistoryReadError("market");
    if (capability.adapterId === "coinbaseexchange") {
      const native = market.info, [base, quote] = input.symbol.split("/");
      if (!isObject(native) || typeof native.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(native.id) ||
          native.id !== market.id || native.base_currency !== base || native.quote_currency !== quote ||
          market.baseId !== base || market.quoteId !== quote) throw new SpotHistoryReadError("market");
      coinbaseProductId = native.id;
      const source = sourceRow(originalRows.get(native), credentials);
      if (source.rawStatus === "source-row") coinbaseProduct = { rawJson: source.rawJson, jsonNumberPaths: source.jsonNumberPaths };
    }
    if (capability.adapterId === "gemini") {
      // The symbol list alone does not state product type. Inspect only the
      // selected symbol; current spot details also include a settlement
      // currency, which the pinned CCXT parser incorrectly treats as a swap.
      const [base, quote] = input.symbol.split("/");
      const nativeId = `${base}${quote}`.toLowerCase();
      if (!/^[a-z0-9]{2,32}$/.test(nativeId) || market.id !== nativeId)
        throw new SpotHistoryReadError("market");
      const detail = await bounded(adapter.fetch(`https://api.gemini.com/v1/symbols/details/${nativeId}`, "GET"), operation);
      if (!isObject(detail) || typeof detail.symbol !== "string" ||
          detail.symbol.toLowerCase() !== nativeId || detail.base_currency !== base ||
          detail.quote_currency !== quote || detail.product_type !== "spot" ||
          detail.contract_type !== "vanilla" || detail.contract_price_currency !== quote)
        throw new SpotHistoryReadError("market");
    }
    // WhiteBIT's pinned adapter classifies an absent/unknown native type as
    // spot. Bind the selected pair to the original public market contract
    // before sending credentials to its multi-product history endpoint.
    if (capability.adapterId === "whitebit") {
      const native = market.info;
      const [base, quote] = input.symbol.split("/");
      if (!isObject(native) || native.type !== "spot" ||
          native.name !== `${base}_${quote}` || native.name !== market.id ||
          native.stock !== base || native.money !== quote ||
          market.baseId !== native.stock || market.quoteId !== native.money ||
          (native.isTradFiFutures !== undefined && native.isTradFiFutures !== false))
        throw new SpotHistoryReadError("market");
    }
    if (capability.adapterId === "bitvavo") {
      const native = market.info, [base, quote] = input.symbol.split("/");
      if (!isObject(native) || native.market !== `${base}-${quote}` ||
          native.market !== market.id || native.base !== base || native.quote !== quote ||
          market.baseId !== base || market.quoteId !== quote)
        throw new SpotHistoryReadError("market");
    }
    phase = "history";
    // These pinned adapters forward generic CCXT parameters to the private
    // endpoint. Keep only parameters the native contract accepts. Bitbank's
    // adapter converts since to seconds, but its API requires milliseconds;
    // explicit params override that value and bind the upper date boundary.
    const historyParams: Record<string, unknown> =
      capability.adapterId === "coinbaseexchange"
        ? { start_date: new Date(range.startTime).toISOString(), until: range.endTime + 1, market_type: "spot", paginate: false,
          ...(input.coinbaseAfter !== undefined ? { after: input.coinbaseAfter } : {}) }
        : capability.adapterId === "bitbank"
        ? { since: range.startTime, end: range.endTime }
        : capability.adapterId === "gemini"
          ? { timestamp: Math.floor(range.startTime / 1000) }
        : capability.adapterId === "whitebit"
          ? { startDate: Math.floor(range.startTime / 1000), endDate: Math.ceil(range.endTime / 1000), offset: 0, limit: SPOT_HISTORY_MAX_RECORDS }
        : capability.adapterId === "bitopro"
          ? { startTimestamp: range.startTime, endTimestamp: range.endTime, limit: SPOT_HISTORY_MAX_RECORDS }
        : [
              "coinex",
              "bitstamp",
              "bitrue",
              "lbank",
              "coincheck",
            ].includes(capability.adapterId)
          ? {}
          : capability.adapterId === "bitvavo"
            ? { start: range.startTime, end: range.endTime, paginate: false }
            : ["mexc", "toobit"].includes(capability.adapterId)
              ? { type: "spot" }
              : { type: "spot", paginate: false };
    // Filter these providers locally so CCXT cannot hide returned source rows
    // before they are counted. Gemini still receives its native timestamp.
    let result: unknown;
    if (capability.adapterId === "tokocrypto") {
      const response = await bounded(adapter.privateGetOpenV1OrdersTrades!({ symbol: tokocryptoSymbol,
        startTime: range.startTime, endTime: range.endTime, limit: 100, recvWindow: 5000 }), operation);
      if (!isObject(response) || !isObject(response.data) || !Array.isArray(response.data.list)) throw new SpotHistoryReadError("invalid");
      result = response.data.list.map(info => {
        if (!isObject(info)) throw new SpotHistoryReadError("invalid");
        const raw = originalRows.get(info);
        if (!isObject(raw)) throw new SpotHistoryReadError("invalid");
        const buyer = raw.isBuyer instanceof ExactNumber ? raw.isBuyer.source : null;
        const currency = typeof raw.commissionAsset === "string" && raw.commissionAsset.length > 0 &&
          raw.commissionAsset.length <= 256 && !/\p{C}/u.test(raw.commissionAsset) ? raw.commissionAsset : null;
        // All amounts come directly from this native fill. Taxes, ICEx and
        // rebate completion remain source-only; no gross or fee is inferred.
        return { id: gateText(raw.tradeId), order: gateText(raw.orderId), symbol: input.symbol,
          timestamp: tokocryptoTimestamp(raw, requestedAt), side: buyer === "1" ? "buy" : buyer === "0" ? "sell" : null,
          price: gateDecimal(raw.price), amount: gateDecimal(raw.qty), cost: gateDecimal(raw.quoteQty),
          fees: Object.hasOwn(raw, "commission") ? [{ currency, cost: gateDecimal(raw.commission) }] : [], info };
      });
    } else if (capability.adapterId === "bingx") {
      bingxStep = "history";
      const response = await bounded(adapter.spotV1PrivateGetTradeMyTrades!({ symbol: bingxSymbol, startTime: range.startTime, endTime: range.endTime, limit: 100 }), operation);
      if (!isObject(response) || !isObject(response.data) || !Array.isArray(response.data.fills) || response.data.fills.length !== bingxPageIds.length)
        throw new SpotHistoryReadError("invalid");
      result = response.data.fills.map(info => {
        const raw = isObject(info) ? originalRows.get(info) : undefined;
        if (!isObject(raw)) throw new SpotHistoryReadError("invalid");
        const currency = typeof raw.commissionAsset === "string" && raw.commissionAsset.length > 0 && raw.commissionAsset.length <= 256 &&
          !/[\u0000-\u001f\u007f]/.test(raw.commissionAsset) ? raw.commissionAsset : null;
        return { id: gateText(raw.id), order: gateText(raw.orderId), symbol: input.symbol, timestamp: bingxTimestamp(raw, requestedAt),
          side: raw.isBuyer === true ? "buy" : raw.isBuyer === false ? "sell" : null,
          amount: gateDecimal(raw.qty), price: gateDecimal(raw.price), cost: gateDecimal(raw.quoteQty),
          fees: raw.commission === undefined ? [] : [{ currency, cost: signedFeeCost(raw.commission) }], info };
      });
      bingxStep = "account-after";
      await bounded(adapter.accountV1PrivateGetUid!({}), operation);
      bingxStep = "permissions-after";
      await bounded(adapter.accountV1PrivateGetAccountApiPermissions!({}), operation);
    } else if (capability.adapterId === "bitfinex") {
      bitfinexStep = "history";
      const native = await bounded(adapter.privatePostAuthRTradesSymbolHist!({ symbol: bitfinexResolved!.id,
        start: range.startTime, end: range.endTime, limit: 100, sort: -1 }), operation);
      if (!Array.isArray(native) || native.length !== bitfinexPageIds.length) throw new SpotHistoryReadError("invalid");
      result = native.map(info => {
        const raw = Array.isArray(info) ? originalRows.get(info) : undefined;
        if (!Array.isArray(raw)) throw new SpotHistoryReadError("invalid");
        const signed = gateDecimal(raw[4]), price = gateDecimal(raw[5]);
        const amount = signed === null ? null : signed.replace(/^[+-]/, "");
        let cost: string | null = null;
        if (price !== null && amount !== null) { try { cost = String(fillProduct(price, amount)); } catch { /* Preserve unrepresentable economics. */ } }
        let currency: string | null = null;
        if (typeof raw[10] === "string") { try { currency = resolveBitfinexCurrency(bitfinexResolved!, raw[10]); } catch { /* Keep unreviewed fee identity raw. */ } }
        return { id: gateText(raw[0]), order: gateText(raw[3]), symbol: input.symbol, timestamp: bitfinexTimestamp(raw, requestedAt),
          side: signed === null || /^[+-]?(?:0+(?:\.0*)?|\.0+)(?:[eE][+-]?\d{1,4})?$/.test(signed) ? null : signed.startsWith("-") ? "sell" : "buy",
          amount, price, cost, fees: raw.length <= 9 ? [] : [{ currency, cost: signedFeeCost(raw[9]) }], info };
      });
      bitfinexStep = "account-after";
      await bounded(adapter.privatePostAuthRInfoUser!({}), operation);
      bitfinexStep = "permissions-after";
      await bounded(adapter.privatePostAuthRPermissions!({}), operation);
    } else if (capability.adapterId === "cryptocom") {
      const response = await bounded(adapter.v1PrivatePostPrivateGetTrades!({ instrument_name: cryptoComSymbol,
        start_time: range.startTime, end_time: range.endTime + 1, limit: 100 }), operation);
      if (!isObject(response) || !isObject(response.result) || !Array.isArray(response.result.data) || response.result.data.length !== cryptoComPageIds.length)
        throw new SpotHistoryReadError("invalid");
      result = response.result.data.map(info => {
        const raw = isObject(info) ? originalRows.get(info) : undefined;
        if (!isObject(raw)) throw new SpotHistoryReadError("invalid");
        const price = gateDecimal(raw.traded_price), amount = gateDecimal(raw.traded_quantity);
        let cost: string | null = null;
        if (price !== null && amount !== null) { try { cost = String(fillProduct(price, amount)); } catch { /* Preserve unrepresentable source economics. */ } }
        return { id: gateText(raw.trade_id), order: gateText(raw.order_id), symbol: input.symbol,
          timestamp: cryptoComTimestamp(raw, requestedAt), side: raw.side === "BUY" ? "buy" : raw.side === "SELL" ? "sell" : null,
          price, amount, cost, fees: cryptoComFees(raw), info };
      });
    } else if (capability.adapterId === "htx") {
      const response = await bounded(adapter.spotPrivateGetV1OrderMatchresults!({ symbol: htxSymbol, "start-time": range.startTime,
        "end-time": range.endTime, size: 100, direct: "next", ...(input.htxFrom !== undefined ? { from: input.htxFrom } : {}) }), operation);
      if (!isObject(response) || !Array.isArray(response.data) || response.data.length !== htxPageIds.length)
        throw new SpotHistoryReadError("invalid");
      result = response.data.map(info => {
        const raw = isObject(info) ? originalRows.get(info) : undefined;
        if (!isObject(raw)) throw new SpotHistoryReadError("invalid");
        const price = gateDecimal(raw.price), amount = gateDecimal(raw["filled-amount"]);
        let cost: string | null = null;
        if (price !== null && amount !== null) {
          try { cost = String(fillProduct(price, amount)); } catch { cost = null; }
        }
        const order = gateText(raw["order-id"]);
        const side = typeof raw.type === "string" ? raw.type.split("-")[0] : null;
        return { id: gateText(raw.id), order: order !== null && HTX_RECORD_ID.test(order) ? order : null,
          symbol: input.symbol, timestamp: htxTimestamp(raw, requestedAt), side: side === "buy" || side === "sell" ? side : null,
          price, amount, cost, fees: htxFees(raw), info };
      });
    } else if (capability.adapterId === "gate") {
      const native = await bounded(adapter.privateSpotGetMyTrades!({ currency_pair: gatePair,
        from: Math.floor(range.startTime / 1000), to: Math.floor(range.endTime / 1000), page: 1, limit: 100 }), operation);
      if (!Array.isArray(native) || native.length > SPOT_HISTORY_MAX_RECORDS) throw new SpotHistoryReadError("invalid");
      result = native.map(info => {
        const raw = isObject(info) ? originalRows.get(info) : undefined;
        if (!isObject(raw)) throw new SpotHistoryReadError("invalid");
        const price = gateDecimal(raw.price), amount = gateDecimal(raw.amount);
        let cost = gateDecimal(raw.deal);
        // Unified-market prices can be USD while settlement is another token.
        // Derive only with preserved non-unified market proof and an absent or
        // matching native settlement quote; otherwise keep the missing gross.
        if (raw.deal === undefined && gateDerivedQuote !== undefined &&
            (raw.trade_quote === undefined || raw.trade_quote === gateDerivedQuote) && price !== null && amount !== null) {
          try { cost = String(fillProduct(price, amount)); } catch { cost = null; }
        }
        const feeCurrency = typeof raw.fee_currency === "string" && raw.fee_currency.length > 0 && raw.fee_currency.length <= 256 &&
          !/[\u0000-\u001f\u007f]/.test(raw.fee_currency) ? raw.fee_currency : null;
        return { id: gateText(raw.id), order: gateText(raw.order_id), symbol: input.symbol,
          timestamp: gateTimestamp(raw, requestedAt), side: raw.side === "buy" || raw.side === "sell" ? raw.side : null,
          price, amount, cost, fees: raw.fee === undefined ? [] : [{ currency: feeCurrency, cost: gateDecimal(raw.fee) }], info };
      });
    } else result = await bounded(
      adapter.fetchMyTrades(
        input.symbol,
        ["bitso", "bitopro", "gemini", "whitebit", "bitvavo", "coinbaseexchange"].includes(capability.adapterId) ? undefined : range.startTime,
        SPOT_HISTORY_MAX_RECORDS,
        historyParams,
      ),
      operation,
    );
    if (!Array.isArray(result) || result.length > SPOT_HISTORY_MAX_RECORDS)
      throw new SpotHistoryReadError("size");
    if (capability.adapterId === "coinbaseexchange") {
      if (!coinbasePageIds || result.length !== coinbasePageIds.size) throw new SpotHistoryReadError("invalid");
      const returned = new Set<string>();
      for (const trade of result) {
        if (!isObject(trade) || !isObject(trade.info)) throw new SpotHistoryReadError("invalid");
        const raw = originalRows.get(trade.info);
        if (!isObject(raw)) throw new SpotHistoryReadError("invalid");
        const id = raw.trade_id instanceof ExactNumber ? raw.trade_id.source : raw.trade_id;
        if (typeof id !== "string" || trade.id !== id || returned.has(id) || !coinbasePageIds.has(id) ||
            trade.timestamp !== coinbaseExchangeTimestamp(raw.created_at)) throw new SpotHistoryReadError("invalid");
        returned.add(id);
      }
    }
    const orderProofs = new Map<string, { side: "buy" | "sell" | null; evidence?: SpotHistoryRecord["orderEvidence"] }>();
    if (capability.adapterId === "bitvavo") {
      if (typeof adapter.privateGetOrder !== "function") throw new SpotHistoryReadError("version");
      const ids = new Set<string>();
      for (const trade of result) {
        if (!isObject(trade) || !isObject(trade.info)) throw new SpotHistoryReadError("invalid");
        const source = originalRows.get(trade.info);
        const timestamp = ledgerPageTimestamp("bitvavo", source, Date.parse(requestedAt));
        if (trade.timestamp !== timestamp || trade.symbol !== input.symbol || !isObject(source) ||
            source.market !== market.id || source.orderId !== trade.order ||
            typeof source.orderId !== "string" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(source.orderId))
          throw new SpotHistoryReadError("invalid");
        if (timestamp >= range.startTime && timestamp <= range.endTime) ids.add(source.orderId);
      }
      phase = "orders";
      const queue = [...ids];
      let next = 0;
      // Four workers bound concurrent HTTP/memory; each request still consumes
      // the provider-wide budget, 30s deadline and 6MiB aggregate response cap.
      await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
        for (;;) {
          const orderId = queue[next++];
          if (orderId === undefined) return;
          const order = await bounded(selectedAdapter.privateGetOrder!({ market: String(market.id), orderId }), operation);
          const exact = isObject(order) ? originalRows.get(order) : undefined;
          if (!isObject(exact) || exact.orderId !== orderId || exact.market !== market.id ||
              (exact.side !== "buy" && exact.side !== "sell")) throw new SpotHistoryReadError("invalid");
          const raw = sourceRow(exact, credentials);
          orderProofs.set(orderId, { side: raw.rawStatus === "source-row" ? exact.side : null, ...(raw.rawStatus === "source-row" &&
            { evidence: { rawJson: raw.rawJson, jsonNumberPaths: raw.jsonNumberPaths } }) });
        }
      }));
    }
    const rows: SpotHistoryRecord[] = [];
    let recordsOutsideRange = 0;
    for (const [index, trade] of result.entries()) {
      if (
        !isObject(trade) ||
        trade.symbol !== input.symbol ||
        typeof trade.timestamp !== "number" ||
        !Number.isSafeInteger(trade.timestamp) ||
        trade.timestamp < 0
      )
        throw new SpotHistoryReadError("invalid");
      if (["gemini", "whitebit", "bitvavo"].includes(capability.adapterId)) {
        const source = isObject(trade.info) ? originalRows.get(trade.info) : undefined;
        if (ledgerPageTimestamp(capability.adapterId as "gemini" | "whitebit" | "bitvavo", source, Date.parse(requestedAt)) !== trade.timestamp)
          throw new SpotHistoryReadError("invalid");
      }
      if (
        trade.timestamp < range.startTime ||
        trade.timestamp > range.endTime
      ) {
        recordsOutsideRange++;
        continue;
      }
      const feeValues =
        Array.isArray(trade.fees) && trade.fees.length
          ? trade.fees
          : trade.fee
            ? [trade.fee]
            : [];
      if (feeValues.length > 20) throw new SpotHistoryReadError("invalid");
      const fees = feeValues.map((fee: unknown) => {
        if (!isObject(fee)) throw new SpotHistoryReadError("invalid");
        return {
          currency: optionalString(fee.currency),
          cost: optionalString(fee.cost),
        };
      });
      rows.push({
        row: index,
        id: optionalString(trade.id),
        orderId: optionalString(trade.order),
        timestamp: trade.timestamp,
        symbol: trade.symbol,
        // /trades describes taker direction; the matched parent order describes
        // this account's direction for makers and takers. Preserve raw unchanged.
        side: capability.adapterId === "bitvavo"
          ? orderProofs.get(String(trade.order))?.side ?? null
          : optionalString(trade.side) as "buy" | "sell" | null,
        ...(capability.adapterId === "bitvavo" && orderProofs.get(String(trade.order))?.evidence &&
          { orderEvidence: orderProofs.get(String(trade.order))!.evidence }),
        price: optionalString(trade.price),
        amount: optionalString(trade.amount),
        cost: optionalString(trade.cost),
        fees,
        normalization: "ccxt-unverified",
        ...sourceRow(
          isObject(trade.info) || (capability.adapterId === "bitfinex" && Array.isArray(trade.info)) ? originalRows.get(trade.info) : undefined,
          credentials,
          capability.adapterId === "bitfinex" ? "tuple" : undefined,
          capability.adapterId === "tokocrypto",
        ),
      });
    }
    const bitfinexEvidence = bitfinexConfig && bitfinexQuery && bitfinexAccountBefore && bitfinexAccountAfter && bitfinexPermissionsBefore && bitfinexPermissionsAfter
      ? { market: bitfinexConfig, request: bitfinexQuery, pageTradeIds: bitfinexPageIds, accountBefore: bitfinexAccountBefore, accountAfter: bitfinexAccountAfter,
        permissionsBefore: bitfinexPermissionsBefore, permissionsAfter: bitfinexPermissionsAfter } : undefined;
    const bingxEvidence = bingxMarket && bingxQuery && bingxAccountBefore && bingxAccountAfter && bingxPermissionsBefore && bingxPermissionsAfter
      ? { market: bingxMarket, request: bingxQuery, pageTradeIds: bingxPageIds, accountBefore: bingxAccountBefore, accountAfter: bingxAccountAfter,
        permissionsBefore: bingxPermissionsBefore, permissionsAfter: bingxPermissionsAfter } : undefined;
    const evidence = spotHistoryResultSchema.parse({
      schemaVersion: 1,
      ownerId: input.ownerId,
      exchangeSlug: input.exchangeSlug,
      adapterId: capability.adapterId,
      adapterVersion: SPOT_API_CCXT_VERSION,
      credentialFingerprint,
      scope: {
        exchangeSlug: input.exchangeSlug,
        symbol: input.symbol,
        startDate: input.startDate,
        endDate: input.endDate,
      },
      requestedRange: range,
      requestedAt,
      fetchedAt: new Date(now()).toISOString(),
      status: "single-page",
      providerTimeFilter:
        spotHistoryProviderTimeFilter(capability.adapterId),
      coverage: "unverified",
      permissionVerification: bitfinexEvidence || bingxEvidence ? "read-only-verified" : "not-verified",
      connectorValidation: "synthetic-only",
      economicValidation: "unverified",
      taxImport: false,
      numberEncoding: "source-number-text-with-json-pointers",
      ...(bitfinexEvidence && { bitfinexEvidence }),
      ...(bingxEvidence && { bingxEvidence }),
      ...(tokocryptoMarket && tokocryptoQuery && { tokocryptoEvidence: { market: tokocryptoMarket, request: tokocryptoQuery, pageTradeIds: tokocryptoPageIds } }),
      ...(coinbaseProduct && coinbaseQuery && { coinbaseExchangeEvidence: { product: coinbaseProduct, request: coinbaseQuery, pagination: coinbasePagination } }),
      ...(gateMarket && gateQuery && { gateEvidence: { market: gateMarket, request: gateQuery } }),
      ...(cryptoComMarket && cryptoComQuery && { cryptoComEvidence: { market: cryptoComMarket, request: cryptoComQuery, pageTradeIds: cryptoComPageIds, accountId: cryptoComAccountId } }),
      ...(htxMarket && htxQuery && { htxEvidence: { market: htxMarket, request: htxQuery, pageRecordIds: htxPageIds,
        pagination: { nextFrom: htxPageIds.at(-1) === input.htxFrom ? null : htxPageIds.at(-1) ?? null,
          state: htxPageIds.length === 0 ? "empty-page" : htxPageIds.at(-1) === input.htxFrom ? "stalled" : "next-page-available" } } }),
      recordsReceived: result.length,
      recordsOutsideRange,
      records: rows,
    });
    const serialized = JSON.stringify(evidence);
    if (
      new TextEncoder().encode(serialized).byteLength >
      SPOT_HISTORY_MAX_RESULT_BYTES
    )
      throw new SpotHistoryReadError("size");
    if (hasCredential(evidence, credentials))
      throw new SpotHistoryReadError("invalid");
    return evidence;
  } catch (error) {
    // CCXT exceptions may include signed URLs or request material. They stay private.
    if (error instanceof SpotHistoryReadError) throw error;
    if (error instanceof HttpsSourceTransportError)
      throw new SpotHistoryReadError(error.code);
    throw new SpotHistoryReadError(
      operation.aborted ? "timeout" : "unavailable",
    );
  } finally {
    restoreParseTrade?.();
    restoreNonce?.();
    cancellation.abort();
    input.credentials.apiKey = "";
    input.credentials.secret = "";
    input.credentials.password = "";
    input.credentials.uid = "";
    credentials.fill("");
    if (adapter) {
      adapter.apiKey = "";
      adapter.secret = "";
      adapter.password = "";
      adapter.uid = "";
      adapter.last_http_response = undefined;
      adapter.last_json_response = undefined;
      adapter.last_request_headers = undefined;
      adapter.last_request_body = undefined;
      adapter.last_request_url = undefined;
    }
  }
}
