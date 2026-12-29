import "server-only";
import { createHash, createHmac } from "node:crypto";
import { checkRateLimit, getExchangeRequestRateLimit } from "@/lib/rate-limit";
import {
  EXMO_SPOT_PROVIDERS,
  EXMO_SPOT_VERSION,
  EXMO_SPOT_MAX_RECORDS,
  EXMO_SPOT_MAX_RESULT_BYTES,
  exmoSpotHistoryRequestSchema,
  exmoSpotHistoryResultSchema,
  exmoSpotHistoryTimeRange,
  type ExmoSpotHistoryRecord,
  type ExmoSpotHistoryResult,
} from "./exmo-spot-history";

const errors = {
  input: "EXMO 거래쌍·조회 기간·API 키 입력을 확인해 주세요.",
  invalid: "EXMO 응답을 확인하지 못했어요. 이번 조회 결과는 반영하지 않았어요.",
  credentials: "EXMO API 키의 읽기 권한·입력값·IP 허용 설정을 확인해 주세요.",
  limit: "EXMO 조회 요청이 많아 잠시 멈췄어요. 잠시 뒤 다시 조회해 주세요.",
  size: "EXMO 응답이 이번 조회 한도를 넘었어요. 거래내역 파일로 준비해 주세요.",
  timeout: "30초 안에 EXMO 조회를 끝내지 못했어요. 잠시 뒤 다시 조회해 주세요.",
  transport:
    "EXMO API 주소나 조회 방식을 확인하지 못해 이번 조회를 중단했어요.",
  unavailable:
    "EXMO 체결 내역을 받지 못했어요. 이번 조회 결과는 반영하지 않았어요.",
  nonce:
    "EXMO API 키의 요청 순서를 확인하지 못했어요. 같은 키를 사용하는 다른 조회를 마친 뒤 다시 시도해 주세요.",
} as const;
export class ExmoSpotHistoryReadError extends Error {
  constructor(
    readonly code: keyof typeof errors,
    readonly retryAt?: number,
  ) {
    super(errors[code]);
    this.name = "ExmoSpotHistoryReadError";
  }
}
export interface ExmoSpotHistoryDependencies {
  fetch?: typeof globalThis.fetch;
  requestBudget?: (
    adapterId: string,
  ) => Promise<{ ok: boolean; reset?: number }>;
  now?: () => number;
  signal?: AbortSignal;
  /** Optional defense in depth; callers must always derive the owner from auth. */
  authenticatedOwnerId?: string;
}
const fail = (code: keyof typeof errors): never => {
  throw new ExmoSpotHistoryReadError(code);
};
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new ExmoSpotHistoryReadError("timeout"));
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
  max = EXMO_SPOT_MAX_RECORDS,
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
function direction(value: unknown): "buy" | "sell" | null {
  const s = scalar(value);
  if (s == null) return null;
  return s.toLowerCase() === "buy"
    ? "buy"
    : s.toLowerCase() === "sell"
      ? "sell"
      : null;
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
const HOST = "api.exmo.com";
// Only hashes and counters are retained, never credentials or source records.
// This coordinates one process; other processes/clients can still race the same key.
const nonceState = new Map<
  string,
  { value: number; expires: number; inFlight: boolean }
>();
function reserveNonce(keyHash: string, current: number) {
  for (const [key, state] of nonceState)
    if (!state.inFlight && state.expires < current) nonceState.delete(key);
  const prior = nonceState.get(keyHash);
  if (prior?.inFlight) return fail("nonce");
  if (!prior && nonceState.size >= 4096) return fail("limit");
  const value = Math.max(current, (prior?.value ?? 0) + 1);
  if (!Number.isSafeInteger(value) || value <= 0 || value > current + 5_000)
    return fail("nonce");
  const state = { value, expires: current + 3_600_000, inFlight: true };
  nonceState.set(keyHash, state);
  return state;
}
/** Source evidence only. Caller must derive request.ownerId from the authenticated session. */
export async function readExmoSpotHistoryRaw(
  request: unknown,
  dependencies: ExmoSpotHistoryDependencies = {},
): Promise<ExmoSpotHistoryResult> {
  const parsed = exmoSpotHistoryRequestSchema.safeParse(request);
  if (!parsed.success) return fail("input");
  const input = parsed.data;
  if (
    dependencies.authenticatedOwnerId !== undefined &&
    dependencies.authenticatedOwnerId !== input.ownerId
  )
    return fail("input");
  const now = dependencies.now ?? Date.now;
  const requestedTime = now();
  const range = exmoSpotHistoryTimeRange(input, requestedTime);
  if (!range) return fail("input");
  const requestedAt = new Date(requestedTime).toISOString();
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
  let requestsMade = 0,
    totalBytes = 0;
  let nonceLease: ReturnType<typeof reserveNonce> | undefined;
  async function read(
    path: string,
    method: "GET" | "POST",
    params: Record<string, string> = {},
    serverTime?: string,
  ): Promise<unknown> {
    if (signal.aborted) return fail("timeout");
    if (!(path === "/v1.1/user_trades" && method === "POST"))
      return fail("transport");
    if (requestsMade >= 1) return fail("size");
    const budget = await bounded(
      dependencies.requestBudget
        ? dependencies.requestBudget("native:exmo")
        : checkRateLimit(
            "exchange:native:exmo:requests",
            getExchangeRequestRateLimit(),
          ),
      signal,
    );
    if (!budget.ok) throw new ExmoSpotHistoryReadError("limit", budget.reset);
    if (requestsMade > 0)
      await bounded(
        new Promise<void>((resolve) => setTimeout(resolve, 250)),
        signal,
      );
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
    let query = new URLSearchParams(params).toString();
    let body = "";
    let url = "";
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": "read-only-trade-history/1",
    };
    const init: RequestInit = {
      method,
      headers,
      redirect: "error",
      cache: "no-store",
      signal: requestSignal,
    };
    try {
      const clock = now();
      if (
        !Number.isSafeInteger(clock) ||
        clock < requestedTime ||
        clock - requestedTime > 30_000
      )
        return fail("timeout");
      nonceLease = reserveNonce(sha(input.credentials.apiKey), clock);
      body = new URLSearchParams({
        ...params,
        nonce: String(nonceLease.value),
      }).toString();
      query = "";
      headers.Key = input.credentials.apiKey;
      headers.Sign = createHmac("sha512", input.credentials.secret)
        .update(body, "utf8")
        .digest("hex");
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      init.body = body;
      url = `https://${HOST}${path}${query ? `?${query}` : ""}`;
      requestsMade++;
      const response = await bounded(
        (dependencies.fetch ?? globalThis.fetch)(url, init),
        requestSignal,
      );
      if (
        response.redirected ||
        (response.status >= 300 && response.status < 400) ||
        (response.url && response.url !== url)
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
          Number(declared) > EXMO_SPOT_MAX_RESULT_BYTES ||
          Number(declared) + totalBytes > 2 * EXMO_SPOT_MAX_RESULT_BYTES)
      ) {
        void response.body?.cancel().catch(() => undefined);
        return fail("size");
      }
      if (!response.body) return fail("invalid");
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        for (;;) {
          const { done, value } = await bounded(reader.read(), requestSignal);
          if (done) break;
          length += value.byteLength;
          totalBytes += value.byteLength;
          if (
            length > EXMO_SPOT_MAX_RESULT_BYTES ||
            totalBytes > 2 * EXMO_SPOT_MAX_RESULT_BYTES
          )
            return fail("size");
          chunks.push(value);
        }
      } finally {
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return exactJson(new TextDecoder("utf8", { fatal: true }).decode(bytes));
    } finally {
      for (const key of Object.keys(headers)) headers[key] = "";
      init.body = "";
      body = "";
      query = "";
      url = "";
    }
  }
  try {
    const nativeSymbol = input.symbol.replace("/", "_");
    const envelope = object(
      await read("/v1.1/user_trades", "POST", {
        pair: nativeSymbol,
        limit: "100",
        offset: "0",
      }),
    );
    if (
      envelope.result === false ||
      (envelope.error !== undefined &&
        envelope.error !== null &&
        envelope.error !== "")
    ) {
      const error = typeof envelope.error === "string" ? envelope.error : "";
      if (/\b40004\b/.test(error)) return fail("nonce");
      if (/\b(?:40001|40003|40017)\b/.test(error)) return fail("credentials");
      return fail("unavailable");
    }
    if (
      Object.keys(envelope).length !== 1 ||
      !Object.hasOwn(envelope, nativeSymbol)
    )
      return fail("invalid");
    const rows = array(envelope[nativeSymbol]);
    const records: ExmoSpotHistoryRecord[] = [];
    let recordsOutsideRange = 0;
    const seenIds = new Set<string>();
    for (const [index, raw] of rows.entries()) {
      if (scalar(raw.pair) !== nativeSymbol) return fail("invalid");
      const id = scalar(raw.trade_id);
      if (!id || seenIds.has(id)) return fail("invalid");
      seenIds.add(id);
      // The pinned official order_trades trades[].date schema documents seconds.
      // user_trades supplies the same execution fields; this inference is disclosed.
      const seconds = timestamp(raw.date);
      const time = seconds * 1_000;
      if (!Number.isSafeInteger(time) || time > requestedTime)
        return fail("invalid");
      const source = sourceRow(raw, secrets);
      const row: ExmoSpotHistoryRecord = {
        row: index,
        id,
        orderId: scalar(raw.order_id),
        timestamp: time,
        symbol: input.symbol,
        side: direction(raw.type),
        price: scalar(raw.price),
        amount: scalar(raw.quantity),
        cost: scalar(raw.amount),
        fees:
          raw.commission_amount === undefined &&
          raw.commission_currency === undefined
            ? []
            : [
                {
                  cost: scalar(raw.commission_amount),
                  currency: scalar(raw.commission_currency),
                },
              ],
        sourceUnit: "execution",
        timeBasis: "trade-executed",
        normalization: "source-fields-unverified",
        ...source,
      };
      if (time < range.startTime || time > range.endTime) {
        recordsOutsideRange++;
        continue;
      }
      records.push(row);
    }
    const fetchedTime = now();
    if (
      !Number.isSafeInteger(fetchedTime) ||
      fetchedTime < requestedTime ||
      fetchedTime - requestedTime > 30_000 ||
      signal.aborted
    )
      return fail("timeout");
    const result = exmoSpotHistoryResultSchema.parse({
      schemaVersion: 1,
      ownerId: input.ownerId,
      exchangeSlug: input.exchangeSlug,
      adapterId: "native:exmo",
      adapterVersion: EXMO_SPOT_VERSION,
      credentialFingerprint,
      scope: {
        exchangeSlug: input.exchangeSlug,
        symbol: input.symbol,
        startDate: input.startDate,
        endDate: input.endDate,
      },
      requestedRange: range,
      requestedAt,
      fetchedAt: new Date(fetchedTime).toISOString(),
      status: "single-page",
      rangeStatus: "full-kst-days",
      sourceUnit: "execution",
      timeBasis: "trade-executed",
      coverage: "unverified",
      permissionVerification: "not-verified",
      connectorValidation: "synthetic-only",
      economicValidation: "unverified",
      taxImport: false,
      numberEncoding: "source-number-text-with-json-pointers",
      requestsMade,
      providerBytes: totalBytes,
      constraints: [...EXMO_SPOT_PROVIDERS.exmo.constraints],
      recordsReceived: rows.length,
      recordsOutsideRange,
      records,
      pageLimitReached: rows.length === 100,
    });
    if (
      new TextEncoder().encode(JSON.stringify(result)).byteLength >
      EXMO_SPOT_MAX_RESULT_BYTES
    )
      return fail("size");
    return result;
  } catch (error) {
    if (error instanceof ExmoSpotHistoryReadError) throw error;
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
    input.credentials.apiKey = "";
    input.credentials.secret = "";
    secrets.fill("");
    if (nonceLease) nonceLease.inFlight = false;
  }
}
