import "server-only";
import { createHash, createHmac } from "node:crypto";
import { checkRateLimit, getExchangeRequestRateLimit } from "@/lib/rate-limit";
import {
  BITKUB_ORDER_PROVIDERS,
  BITKUB_ORDER_VERSION,
  BITKUB_ORDER_MAX_RECORDS,
  BITKUB_ORDER_MAX_RESULT_BYTES,
  bitkubOrderHistoryRequestSchema,
  bitkubOrderHistoryResultSchema,
  bitkubOrderHistoryTimeRange,
  type BitkubOrderHistoryRecord,
  type BitkubOrderHistoryResult,
} from "./bitkub-order-history";

const errors = {
  input: "Bitkub 거래쌍·조회 기간·API 키 입력을 확인해 주세요.",
  invalid:
    "Bitkub 응답을 확인하지 못했어요. 이번 조회 결과는 반영하지 않았어요.",
  credentials: "Bitkub API 키의 읽기 권한·입력값·IP 허용 설정을 확인해 주세요.",
  limit: "Bitkub 조회 요청이 많아 잠시 멈췄어요. 잠시 뒤 다시 조회해 주세요.",
  size: "Bitkub 응답이 이번 조회 한도를 넘었어요. 거래내역 파일로 준비해 주세요.",
  timeout:
    "30초 안에 Bitkub 조회를 끝내지 못했어요. 잠시 뒤 다시 조회해 주세요.",
  transport:
    "Bitkub API 주소나 조회 방식을 확인하지 못해 이번 조회를 중단했어요.",
  unavailable:
    "Bitkub 주문 내역을 받지 못했어요. 이번 조회 결과는 반영하지 않았어요.",
} as const;
export class BitkubOrderHistoryReadError extends Error {
  constructor(
    readonly code: keyof typeof errors,
    readonly retryAt?: number,
  ) {
    super(errors[code]);
    this.name = "BitkubOrderHistoryReadError";
  }
}
export interface BitkubOrderHistoryDependencies {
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
  throw new BitkubOrderHistoryReadError(code);
};
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new BitkubOrderHistoryReadError("timeout"));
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
  max = BITKUB_ORDER_MAX_RECORDS,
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
const HOST = "api.bitkub.com";

/** Source evidence only. Caller must derive request.ownerId from the authenticated session. */
export async function readBitkubOrderHistoryRaw(
  request: unknown,
  dependencies: BitkubOrderHistoryDependencies = {},
): Promise<BitkubOrderHistoryResult> {
  const parsed = bitkubOrderHistoryRequestSchema.safeParse(request);
  if (!parsed.success) return fail("input");
  const input = parsed.data;
  if (
    dependencies.authenticatedOwnerId !== undefined &&
    dependencies.authenticatedOwnerId !== input.ownerId
  )
    return fail("input");
  const now = dependencies.now ?? Date.now;
  const requestedTime = now();
  const range = bitkubOrderHistoryTimeRange(input, requestedTime);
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

  async function read(
    path: string,
    method: "GET" | "POST",
    params: Record<string, string> = {},
    serverTime?: string,
  ): Promise<unknown> {
    if (signal.aborted) return fail("timeout");
    if (
      !(
        method === "GET" &&
        ["/api/v3/servertime", "/api/v3/market/my-order-history"].includes(path)
      )
    )
      return fail("transport");
    if (requestsMade >= 6) return fail("size");
    const budget = await bounded(
      dependencies.requestBudget
        ? dependencies.requestBudget("native:bitkub")
        : checkRateLimit(
            "exchange:native:bitkub:requests",
            getExchangeRequestRateLimit(),
          ),
      signal,
    );
    if (!budget.ok)
      throw new BitkubOrderHistoryReadError("limit", budget.reset);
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
      if (path === "/api/v3/market/my-order-history") {
        if (!serverTime || !/^\d{1,16}$/.test(serverTime))
          return fail("invalid");
        headers["X-BTK-APIKEY"] = input.credentials.apiKey;
        headers["X-BTK-TIMESTAMP"] = serverTime;
        headers["X-BTK-SIGN"] = createHmac("sha256", input.credentials.secret)
          .update(
            serverTime + "GET" + path + (query ? `?${query}` : ""),
            "utf8",
          )
          .digest("hex");
        headers["Content-Type"] = "application/json";
      }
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
          Number(declared) > BITKUB_ORDER_MAX_RESULT_BYTES ||
          Number(declared) + totalBytes > 2 * BITKUB_ORDER_MAX_RESULT_BYTES)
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
            length > BITKUB_ORDER_MAX_RESULT_BYTES ||
            totalBytes > 2 * BITKUB_ORDER_MAX_RESULT_BYTES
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
    const rows: Record<string, unknown>[] = [];
    let pagesRead = 0,
      providerHasMore = false;
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    for (let page = 0; page < 3; page++) {
      const clock = timestamp(await read("/api/v3/servertime", "GET"));
      if (Math.abs(clock - now()) > 60_000) return fail("invalid");
      const params: Record<string, string> = {
        sym: nativeSymbol,
        lmt: "20",
        pagination_type: "keyset",
      };
      if (cursor) params.cursor = cursor;
      const envelope = object(
        await read(
          "/api/v3/market/my-order-history",
          "GET",
          params,
          String(clock),
        ),
      );
      const code = scalar(envelope.error);
      if (code !== "0") {
        if (["3", "4", "5", "6", "7", "52"].includes(code ?? ""))
          return fail("credentials");
        return fail("unavailable");
      }
      const pageRows = array(envelope.result, 20);
      rows.push(...pageRows);
      pagesRead++;
      const pagination = object(envelope.pagination);
      if (typeof pagination.has_next !== "boolean") return fail("invalid");
      providerHasMore = pagination.has_next;
      if (!providerHasMore) break;
      // Opaque vendor cursor: only validate bounded Base64 syntax; never invent/decode it.
      if (
        !pageRows.length ||
        typeof pagination.cursor !== "string" ||
        pagination.cursor.length > 2048 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
          pagination.cursor,
        ) ||
        !pagination.cursor ||
        seenCursors.has(pagination.cursor)
      )
        return fail("invalid");
      cursor = pagination.cursor;
      seenCursors.add(cursor);
    }
    const records: BitkubOrderHistoryRecord[] = [];
    let recordsOutsideRange = 0;
    const seenIds = new Set<string>();
    for (const [index, raw] of rows.entries()) {
      if (
        raw.sym !== undefined &&
        scalar(raw.sym)?.toUpperCase() !== nativeSymbol
      )
        return fail("invalid");
      if (
        raw.symbol !== undefined &&
        scalar(raw.symbol)?.toUpperCase() !== nativeSymbol
      )
        return fail("invalid");
      const orderId = scalar(raw.order_id);
      if (!orderId || seenIds.has(orderId)) return fail("invalid");
      seenIds.add(orderId);
      const side = direction(raw.side);
      if (!side) return fail("invalid");
      const time = timestamp(raw.ts);
      if (
        time > requestedTime ||
        (raw.order_closed_at != null && timestamp(raw.order_closed_at) !== time)
      )
        return fail("invalid");
      const source = sourceRow(raw, secrets);
      const feePaidThb = scalar(raw.fee);
      const row: BitkubOrderHistoryRecord = {
        row: index,
        id: null,
        orderId,
        sourceTransactionId: scalar(raw.txn_id),
        timestamp: time,
        symbol: input.symbol,
        side,
        price: scalar(raw.rate),
        amount: null,
        cost: null,
        sourceAmount: scalar(raw.amount),
        sourceAmountUnit: side === "buy" ? "quote" : "base",
        sourceAmountCurrency: input.symbol.split("/")[side === "buy" ? 1 : 0],
        fees:
          raw.fee === undefined ? [] : [{ currency: "THB", cost: feePaidThb }],
        feeComponents: { feePaidThb, feePaymentCredit: scalar(raw.credit) },
        sourceUnit: "matched-order",
        timeBasis: "order-closed",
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
    const result = bitkubOrderHistoryResultSchema.parse({
      schemaVersion: 1,
      ownerId: input.ownerId,
      exchangeSlug: input.exchangeSlug,
      adapterId: "native:bitkub",
      adapterVersion: BITKUB_ORDER_VERSION,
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
      status: "bounded-pages",
      rangeStatus: "full-kst-days",
      sourceUnit: "matched-order",
      timeBasis: "order-closed",
      coverage: "unverified",
      permissionVerification: "not-verified",
      connectorValidation: "synthetic-only",
      economicValidation: "unverified",
      taxImport: false,
      numberEncoding: "source-number-text-with-json-pointers",
      requestsMade,
      providerBytes: totalBytes,
      constraints: [...BITKUB_ORDER_PROVIDERS.bitkub.constraints],
      recordsReceived: rows.length,
      recordsOutsideRange,
      records,
      pagesRead,
      providerHasMore,
      stopReason: providerHasMore ? "page-limit" : "source-page-end",
    });
    if (
      new TextEncoder().encode(JSON.stringify(result)).byteLength >
      BITKUB_ORDER_MAX_RESULT_BYTES
    )
      return fail("size");
    return result;
  } catch (error) {
    if (error instanceof BitkubOrderHistoryReadError) throw error;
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
  }
}
