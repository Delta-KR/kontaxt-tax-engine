import "server-only";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { checkRateLimit, getExchangeRequestRateLimit } from "@/lib/rate-limit";
import {
  COINONE_SPOT_PROVIDERS,
  COINONE_SPOT_VERSION,
  COINONE_SPOT_MAX_RECORDS,
  COINONE_SPOT_MAX_RESULT_BYTES,
  COINONE_SPOT_MAX_RESPONSE_BYTES,
  coinoneSpotHistoryRequestSchema,
  coinoneSpotHistoryRecordSchema,
  coinoneSpotHistoryResultSchema,
  coinoneSpotHistoryTimeRange,
  type CoinoneSpotHistoryRecord,
  type CoinoneSpotHistoryResult,
} from "./coinone-spot-history";

const errors = {
  input: "코인원 거래쌍·조회 기간·API 키 입력을 확인해 주세요.",
  invalid:
    "코인원 응답을 확인하지 못했어요. 이번 조회 결과는 반영하지 않았어요.",
  credentials: "코인원 API 키의 읽기 권한·입력값·IP 허용 설정을 확인해 주세요.",
  limit: "코인원 조회 요청이 많아 잠시 멈췄어요. 잠시 뒤 다시 조회해 주세요.",
  size: "코인원 응답이 이번 조회 한도를 넘었어요. 거래내역 파일로 준비해 주세요.",
  timeout:
    "30초 안에 코인원 조회를 끝내지 못했어요. 잠시 뒤 다시 조회해 주세요.",
  transport:
    "코인원 API 주소나 조회 방식을 확인하지 못해 이번 조회를 중단했어요.",
  unavailable:
    "코인원 체결 내역을 받지 못했어요. 이번 조회 결과는 반영하지 않았어요.",
} as const;
export class CoinoneSpotHistoryReadError extends Error {
  constructor(
    readonly code: keyof typeof errors,
    readonly retryAt?: number,
  ) {
    super(errors[code]);
    this.name = "CoinoneSpotHistoryReadError";
  }
}
export interface CoinoneSpotHistoryDependencies {
  fetch?: typeof globalThis.fetch;
  requestBudget?: (
    adapterId: string,
  ) => Promise<{ ok: boolean; reset?: number }>;
  now?: () => number;
  signal?: AbortSignal;
  /** Optional defense in depth; callers must always derive the owner from auth. */
  authenticatedOwnerId?: string;
  /** Server-only deterministic injection for signature tests. */
  uuid?: () => string;
}
const fail = (code: keyof typeof errors): never => {
  throw new CoinoneSpotHistoryReadError(code);
};
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new CoinoneSpotHistoryReadError("timeout"));
    if (signal.aborted) {
      void promise.catch(() => undefined);
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}
class ExactNumber {
  constructor(readonly source: string) {}
}
function exactJson(body: string): unknown {
  // JSON.parse alone silently overwrites duplicate object keys. Refuse them
  // before preserving numeric lexemes, including equivalent escaped key names.
  const stack: (Set<string> | null)[] = [];
  for (const token of body.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/g)) {
    const value = token[0];
    if (value === "{") stack.push(new Set());
    else if (value === "[") stack.push(null);
    else if (value === "}" || value === "]") stack.pop();
    else if (/^\s*:/.test(body.slice(token.index! + value.length))) {
      const keys = stack.at(-1),
        key = JSON.parse(value) as string;
      if (!keys || keys.has(key)) return fail("invalid");
      keys.add(key);
    }
    if (stack.length > 32) return fail("invalid");
  }
  let count = 0;
  return JSON.parse(
    body,
    (key: string, value: unknown, context?: { source?: string }) => {
      if (
        ++count > 100_000 ||
        ["__proto__", "constructor", "prototype"].includes(key)
      )
        fail("invalid");
      if (typeof value !== "number") return value;
      const source = context?.source;
      if (!source || source.length > 256) return fail("invalid");
      return new ExactNumber(source);
    },
  );
}
function object(value: unknown): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value instanceof ExactNumber
  )
    return fail("invalid");
  return value as Record<string, unknown>;
}
function scalar(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (value instanceof ExactNumber) return value.source;
  if (
    typeof value !== "string" ||
    value.length > 256 ||
    /[\u0000-\u001f\u007f]/.test(value)
  )
    return fail("invalid");
  return value;
}
function array(
  value: unknown,
  max = COINONE_SPOT_MAX_RECORDS,
): Record<string, unknown>[] {
  if (!Array.isArray(value)) return fail("invalid");
  if (value.length > max) return fail("size");
  return value.map(object);
}
function timestamp(value: unknown): number {
  const source = scalar(value);
  if (!source) return fail("invalid");
  const time = /^\d{1,16}$/.test(source) ? Number(source) : NaN;
  if (!Number.isSafeInteger(time) || time < 0) return fail("invalid");
  return time;
}
const sensitiveKey =
  /^(?:.*[_-])?(?:api[_-]?key|secret|secret[_-]?key|password|passphrase|signature|authorization|cookie|access[_-]?token|refresh[_-]?token|session[_-]?token|private[_-]?key|access[_-]?key)$/i;
function sourceRow(value: unknown, credentials: readonly string[]) {
  let nodes = 0;
  const jsonNumberPaths: string[] = [];
  const walk = (item: unknown, pointer: string, depth: number): unknown => {
    if (++nodes > 4096 || depth > 12) return fail("invalid");
    if (item instanceof ExactNumber) {
      jsonNumberPaths.push(pointer);
      return item.source;
    }
    if (typeof item === "string") {
      if (credentials.some((key) => key && item.includes(key)))
        return fail("invalid");
      return item;
    }
    if (Array.isArray(item))
      return item.map((child, i) => walk(child, `${pointer}/${i}`, depth + 1));
    if (item && typeof item === "object") {
      const result: Record<string, unknown> = Object.create(null);
      for (const [key, child] of Object.entries(item)) {
        if (
          key.length > 128 ||
          sensitiveKey.test(key) ||
          credentials.some((secret) => secret && key.includes(secret))
        )
          return fail("invalid");
        result[key] = walk(
          child,
          `${pointer}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`,
          depth + 1,
        );
      }
      return result;
    }
    if (item === null || typeof item === "boolean") return item;
    return fail("invalid");
  };
  const rawJson = JSON.stringify(walk(value, "", 0));
  if (rawJson.length > 65_536 || jsonNumberPaths.length > 2048)
    return fail("size");
  return { rawJson, jsonNumberPaths, rawStatus: "source-row" as const };
}

const sha = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");
const ENDPOINT = "https://api.coinone.co.kr/v2.1/order/completed_orders";
/** Source evidence only. Caller must derive ownerId from the authenticated session.
 * Body follows this operation's official JS/Java/Kotlin examples: JSON body,
 * base64(the same JSON) header, HMAC-SHA512(base64, secret). The general guide
 * also shows a base64 body and Python omits it; never retry a different format. */
export async function readCoinoneSpotHistoryRaw(
  request: unknown,
  dependencies: CoinoneSpotHistoryDependencies = {},
): Promise<CoinoneSpotHistoryResult> {
  const parsed = coinoneSpotHistoryRequestSchema.safeParse(request);
  if (!parsed.success) return fail("input");
  const input = parsed.data;
  const now = dependencies.now ?? Date.now;
  const started = now();
  const range = coinoneSpotHistoryTimeRange(input, started);
  if (
    !range ||
    (dependencies.authenticatedOwnerId !== undefined &&
      dependencies.authenticatedOwnerId !== input.ownerId)
  )
    return fail("input");
  const requestedAt = new Date(started).toISOString();
  const cancellation = new AbortController();
  const signal = AbortSignal.any([
    cancellation.signal,
    AbortSignal.timeout(30_000),
    ...(dependencies.signal ? [dependencies.signal] : []),
  ]);
  const secrets = [input.credentials.apiKey, input.credentials.secret];
  const credentialFingerprint = sha(
    JSON.stringify({
      owner: input.ownerId,
      exchange: input.exchangeSlug,
      apiKey: input.credentials.apiKey,
    }),
  );
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": "read-only-trade-history/1",
  };
  const init: RequestInit = {
    method: "POST",
    headers,
    redirect: "error",
    cache: "no-store",
  };
  let body = "",
    encodedPayload = "";
  let payload: Record<string, unknown> = {};
  let providerBytes = 0;
  const checkClock = () => {
    const current = now();
    if (
      !Number.isSafeInteger(current) ||
      current < started ||
      current - started > 30_000 ||
      signal.aborted
    )
      return fail("timeout");
    return current;
  };
  try {
    checkClock();
    const budget = await bounded(
      dependencies.requestBudget
        ? dependencies.requestBudget("native:coinone")
        : checkRateLimit(
            "exchange:native:coinone:requests",
            getExchangeRequestRateLimit(),
          ),
      signal,
    );
    if (!budget.ok)
      throw new CoinoneSpotHistoryReadError("limit", budget.reset);
    checkClock();
    const nonce = (dependencies.uuid ?? randomUUID)();
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        nonce,
      )
    )
      return fail("invalid");
    const [target, quote] = input.symbol.split("/");
    payload = {
      access_token: input.credentials.apiKey,
      nonce,
      quote_currency: quote,
      target_currency: target,
      size: COINONE_SPOT_MAX_RECORDS,
      from_ts: range.startTime,
      to_ts: range.endTime,
    };
    body = JSON.stringify(payload);
    encodedPayload = Buffer.from(body, "utf8").toString("base64");
    headers["X-COINONE-PAYLOAD"] = encodedPayload;
    headers["X-COINONE-SIGNATURE"] = createHmac(
      "sha512",
      input.credentials.secret,
    )
      .update(encodedPayload, "utf8")
      .digest("hex");
    secrets.push(body, encodedPayload, headers["X-COINONE-SIGNATURE"]);
    init.body = body;
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
    init.signal = requestSignal;
    const response = await bounded(
      (dependencies.fetch ?? globalThis.fetch)(ENDPOINT, init),
      requestSignal,
    );
    if (
      response.redirected ||
      (response.status >= 300 && response.status < 400) ||
      (response.url && response.url !== ENDPOINT)
    ) {
      void response.body?.cancel().catch(() => undefined);
      return fail("transport");
    }
    if ([418, 429].includes(response.status)) {
      void response.body?.cancel().catch(() => undefined);
      return fail("limit");
    }
    if ([401, 403].includes(response.status)) {
      void response.body?.cancel().catch(() => undefined);
      return fail("credentials");
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return fail("unavailable");
    }
    const declared = response.headers.get("content-length");
    if (
      declared &&
      (!/^\d+$/.test(declared) ||
        Number(declared) > COINONE_SPOT_MAX_RESPONSE_BYTES)
    ) {
      void response.body?.cancel().catch(() => undefined);
      return fail("size");
    }
    if (!response.body) return fail("invalid");
    const reader = response.body.getReader(),
      chunks: Uint8Array[] = [];
    try {
      for (;;) {
        const { done, value } = await bounded(reader.read(), requestSignal);
        if (done) break;
        providerBytes += value.byteLength;
        if (providerBytes > COINONE_SPOT_MAX_RESPONSE_BYTES)
          return fail("size");
        chunks.push(value);
      }
    } finally {
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    checkClock();
    const bytes = new Uint8Array(providerBytes);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const envelope = object(
      exactJson(new TextDecoder("utf8", { fatal: true }).decode(bytes)),
    );
    if (envelope.result === "error") return fail("unavailable");
    if (
      envelope.result !== "success" ||
      scalar(envelope.error_code) !== "0" ||
      Object.keys(envelope).some(
        (key) => !["result", "error_code", "completed_orders"].includes(key),
      )
    )
      return fail("invalid");
    const rows = array(envelope.completed_orders),
      records: CoinoneSpotHistoryRecord[] = [];
    let recordsOutsideRange = 0;
    const seen = new Set<string>();
    for (const [index, raw] of rows.entries()) {
      if (
        scalar(raw.quote_currency) !== quote ||
        scalar(raw.target_currency) !== target
      )
        return fail("invalid");
      const id = scalar(raw.trade_id);
      if (!id || seen.has(id)) return fail("invalid");
      seen.add(id);
      const time = timestamp(raw.timestamp);
      if (time > started) return fail("invalid");
      if (
        raw.is_ask !== undefined &&
        raw.is_ask !== null &&
        typeof raw.is_ask !== "boolean"
      )
        return fail("invalid");
      const row: CoinoneSpotHistoryRecord = {
        row: index,
        id,
        orderId: scalar(raw.order_id),
        timestamp: time,
        symbol: input.symbol,
        side:
          typeof raw.is_ask === "boolean"
            ? raw.is_ask
              ? "sell"
              : "buy"
            : null,
        price: scalar(raw.price),
        amount: scalar(raw.qty),
        cost: null,
        fees:
          raw.fee === undefined && raw.fee_currency === undefined
            ? []
            : [{ cost: scalar(raw.fee), currency: scalar(raw.fee_currency) }],
        sourceUnit: "execution",
        timeBasis: "trade-executed",
        normalization: "source-fields-unverified",
        ...sourceRow(raw, secrets),
      };
      // Validate even rows filtered locally: a foreign pair, duplicate or malformed
      // row must not disappear behind the requested time range.
      coinoneSpotHistoryRecordSchema.parse(row);
      if (time < range.startTime || time > range.endTime) {
        recordsOutsideRange++;
        continue;
      }
      records.push(row);
    }
    const result = coinoneSpotHistoryResultSchema.parse({
      schemaVersion: 1,
      ownerId: input.ownerId,
      exchangeSlug: input.exchangeSlug,
      adapterId: "native:coinone",
      adapterVersion: COINONE_SPOT_VERSION,
      credentialFingerprint,
      scope: {
        exchangeSlug: input.exchangeSlug,
        symbol: input.symbol,
        startDate: input.startDate,
        endDate: input.endDate,
      },
      requestedRange: range,
      requestedAt,
      fetchedAt: new Date(checkClock()).toISOString(),
      status: "single-page",
      rangeStatus: "full-kst-days",
      providerTimeFilter: "from-to-requested-unverified",
      providerReceipt: {
        endpoint: "/v2.1/order/completed_orders",
        metadata: {
          result: "success",
          errorCode: "0",
          requestedSize: 100,
          cursor: "not-requested",
        },
      },
      sourceUnit: "execution",
      timeBasis: "trade-executed",
      coverage: "unverified",
      permissionVerification: "not-verified",
      connectorValidation: "synthetic-only",
      economicValidation: "unverified",
      taxImport: false,
      numberEncoding: "source-number-text-with-json-pointers",
      requestsMade: 1,
      providerBytes,
      constraints: [...COINONE_SPOT_PROVIDERS.coinone.constraints],
      recordsReceived: rows.length,
      recordsOutsideRange,
      records,
      pageLimitReached: rows.length === 100,
    });
    if (
      new TextEncoder().encode(JSON.stringify(result)).byteLength >
      COINONE_SPOT_MAX_RESULT_BYTES
    )
      return fail("size");
    checkClock();
    return result;
  } catch (error) {
    if (error instanceof CoinoneSpotHistoryReadError) throw error;
    if (
      signal.aborted ||
      (error instanceof Error &&
        ["AbortError", "TimeoutError"].includes(error.name))
    )
      return fail("timeout");
    if (error instanceof TypeError) return fail("transport");
    return fail("invalid");
  } finally {
    cancellation.abort();
    for (const key of Object.keys(headers)) headers[key] = "";
    for (const key of Object.keys(payload)) payload[key] = "";
    init.body = "";
    body = "";
    encodedPayload = "";
    input.credentials.apiKey = "";
    input.credentials.secret = "";
    secrets.fill("");
  }
}
