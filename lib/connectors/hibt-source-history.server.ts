import "server-only";
import { createHash, createHmac, randomUUID } from "node:crypto";
import {
  fetchSourceHttps,
  HttpsSourceTransportError,
} from "./https-source-transport.server";
import { checkRateLimit, getExchangeRequestRateLimit } from "@/lib/rate-limit";
import {
  HIBT_SOURCE_HISTORY_PROVIDER as PROVIDER,
  HIBT_SOURCE_HISTORY_LIMITS as LIMITS,
  hibtSourceHistoryRequestSchema,
  hibtSourceHistoryResultSchema,
  hibtSourceHistoryTimeRange,
  type HibtSourceHistoryRequest,
  type HibtSourceHistoryResult,
  type HibtSourceHistoryRecord,
} from "./hibt-source-history";

const messages = {
  input: "Hibt 거래쌍·조회 기간·조회 전용 API 키를 확인해 주세요.",
  owner: "로그인 계정이 바뀌었어요. 현재 계정에서 다시 조회해 주세요.",
  market: "Hibt 현물 거래쌍 목록에서 입력한 거래쌍을 확인하지 못했어요.",
  credentials: "Hibt API 키의 읽기 권한과 입력값을 확인해 주세요.",
  limit: "Hibt 조회 한도에 도달했어요. 잠시 뒤 다시 조회해 주세요.",
  timeout: "Hibt 조회 시간이 길어져 이번 요청을 멈췄어요.",
  size: "Hibt 응답이 이번 조회 한도를 넘었어요. 거래내역 파일로 준비해 주세요.",
  invalid:
    "Hibt 주문 원문의 형식을 확인하지 못했어요. 이번 결과는 반영하지 않았어요.",
  unavailable: "Hibt 주문 원문을 받지 못했어요. 잠시 뒤 다시 조회해 주세요.",
} as const;
export class HibtSourceHistoryReadError extends Error {
  constructor(
    readonly code: keyof typeof messages,
    readonly retryAt?: number,
  ) {
    super(messages[code]);
    this.name = "HibtSourceHistoryReadError";
  }
}
export interface HibtSourceHistoryDependencies {
  /** Always supplied by the authenticated caller, never copied from the request. */
  authenticatedOwnerId: string;
  requestBudget?: (
    provider: "hibt",
  ) => Promise<{ ok: boolean; reset?: number }>;
  /** Test transport only. Production uses native HTTPS to avoid Next fetch URL telemetry. */
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  signal?: AbortSignal;
}
const fail = (code: keyof typeof messages): never => {
  throw new HibtSourceHistoryReadError(code);
};
const sha = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");
const DECIMAL = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const sensitiveKey =
  /(?:^|[_-])(?:api[_-]?key|secret|secret[_-]?key|sign|signature|authorization|cookie|password|passphrase|private[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token)$/i;
class ExactNumber {
  constructor(readonly source: string) {}
}
function exactJson(text: string): unknown {
  let count = 0;
  return JSON.parse(
    text,
    (key: string, value: unknown, context?: { source?: string }) => {
      if (
        ++count > 100_000 ||
        ["__proto__", "constructor", "prototype"].includes(key)
      )
        fail("invalid");
      if (typeof value !== "number") return value;
      if (!context?.source || context.source.length > 256)
        return fail("invalid");
      return new ExactNumber(context.source);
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
  const text = value instanceof ExactNumber ? value.source : value;
  if (
    typeof text !== "string" ||
    text.length < 1 ||
    text.length > 256 ||
    /[\u0000-\u001f\u007f]/.test(text)
  )
    return fail("invalid");
  return text;
}
function decimal(value: unknown): string | null {
  const text = scalar(value);
  if (text !== null && !DECIMAL.test(text)) return fail("invalid");
  return text;
}
function rawSource(value: unknown, secrets: readonly string[]) {
  const jsonNumberPaths: string[] = [];
  let count = 0;
  const walk = (node: unknown, path: string, depth: number): unknown => {
    if (++count > 4096 || depth > 12) return fail("invalid");
    if (node instanceof ExactNumber) {
      if (secrets.some((secret) => secret && node.source.includes(secret)))
        return fail("invalid");
      jsonNumberPaths.push(path);
      return node.source;
    }
    if (typeof node === "string") {
      if (
        node.length > 16_384 ||
        secrets.some((secret) => secret && node.includes(secret))
      )
        return fail("invalid");
      return node;
    }
    if (Array.isArray(node))
      return node.map((item, i) => walk(item, `${path}/${i}`, depth + 1));
    if (node && typeof node === "object") {
      const out: Record<string, unknown> = Object.create(null);
      for (const [key, item] of Object.entries(node)) {
        if (
          key.length > 128 ||
          sensitiveKey.test(key) ||
          secrets.some((secret) => secret && key.includes(secret))
        )
          return fail("invalid");
        out[key] = walk(
          item,
          `${path}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`,
          depth + 1,
        );
      }
      return out;
    }
    if (node === null || typeof node === "boolean") return node;
    return fail("invalid");
  };
  const rawJson = JSON.stringify(walk(value, "", 0));
  if (rawJson.length > 65_536 || jsonNumberPaths.length > 2048)
    return fail("size");
  return { rawJson, jsonNumberPaths };
}
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new HibtSourceHistoryReadError("timeout"));
    if (signal.aborted) {
      void promise.catch(() => undefined);
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
/** Bounded historical-order evidence; never persists keys or imports tax transactions. */
export async function readHibtSourceHistory(
  request: unknown,
  deps: HibtSourceHistoryDependencies,
): Promise<HibtSourceHistoryResult> {
  let input: HibtSourceHistoryRequest | undefined;
  let cancellation: AbortController | undefined;
  const secrets: string[] = [];
  try {
    const parsed = hibtSourceHistoryRequestSchema.safeParse(request);
    if (!parsed.success) return fail("input");
    input = parsed.data;
    if (
      !deps?.authenticatedOwnerId ||
      deps.authenticatedOwnerId !== input.ownerId
    )
      return fail("owner");
    const now = deps.now ?? Date.now;
    const started = now();
    const range = hibtSourceHistoryTimeRange(input, started);
    if (!range) return fail("input");
    if (
      !Number.isSafeInteger(started) ||
      started <= 0 ||
      started > 8_640_000_000_000_000 - LIMITS.maxDurationMs
    )
      return fail("input");
    cancellation = new AbortController();
    const signal = AbortSignal.any([
      cancellation.signal,
      AbortSignal.timeout(LIMITS.maxDurationMs),
      ...(deps.signal ? [deps.signal] : []),
    ]);
    const active = () => {
      if (
        signal.aborted ||
        !Number.isSafeInteger(now()) ||
        now() < started ||
        now() - started >= LIMITS.maxDurationMs
      )
        fail("timeout");
    };
    secrets.push(
      input.credentials.apiKey,
      input.credentials.secret,
      encodeURIComponent(input.credentials.apiKey),
      encodeURIComponent(input.credentials.secret),
    );
    const fingerprint = sha(
      JSON.stringify({
        ownerId: input.ownerId,
        exchange: "hibt",
        symbol: input.symbol,
        apiKey: input.credentials.apiKey,
      }),
    );
    let requestsMade = 0,
      totalBytes = 0;
    let serverTime = 0,
      serverTimeReadAt = 0;
    const fetcher = deps.fetch ?? fetchSourceHttps;
    async function read(kind: "time" | "market" | "history"): Promise<unknown> {
      active();
      if (++requestsMade > LIMITS.maxRequests) return fail("limit");
      const callCancellation = new AbortController();
      const callSignal = AbortSignal.any([signal, callCancellation.signal]);
      const timer = setTimeout(
        () => callCancellation.abort(),
        Math.max(
          1,
          Math.min(
            LIMITS.requestTimeoutMs,
            started + LIMITS.maxDurationMs - now(),
          ),
        ),
      );
      try {
        const budget = await bounded(
          deps.requestBudget
            ? deps.requestBudget("hibt")
            : checkRateLimit("exchange:hibt", getExchangeRequestRateLimit()),
          callSignal,
        );
        active();
        if (!budget.ok)
          throw new HibtSourceHistoryReadError(
            "limit",
            Number.isSafeInteger(budget.reset) ? budget.reset : undefined,
          );
        let signature = "",
          preimage = "",
          requestBody = "";
        const privateRequest = kind === "history";
        const path =
          kind === "time"
            ? PROVIDER.timePath
            : kind === "market"
              ? PROVIDER.marketPath
              : PROVIDER.privatePath;
        const url = `${PROVIDER.origin}${path}`;
        const params: Record<string, string> = {};
        const headers: Record<string, string> = { Accept: "application/json" };
        try {
          if (privateRequest) {
            const reqTime = String(serverTime + now() - serverTimeReadAt);
            Object.assign(params, {
              symbol: input!.symbol,
              startTime: String(range!.startTime),
              endTime: String(range!.endTime),
              reqTime,
            });
            const signedParams = { ...params, timestamp: reqTime };
            // Official regular-user sample signs raw ASCII-sorted parameters plus the header timestamp.
            // The extra timestamp is signing material; reqTime remains a request-body parameter.
            preimage = Object.keys(signedParams)
              .sort()
              .map(
                (key) =>
                  `${key}=${signedParams[key as keyof typeof signedParams]}`,
              )
              .join("&");
            signature = createHmac("sha256", input!.credentials.secret)
              .update(preimage, "utf8")
              .digest("hex");
            secrets.push(signature);
            const boundary = `form-${randomUUID()}`;
            requestBody =
              Object.entries(params)
                .map(
                  ([key, value]) =>
                    `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`,
                )
                .join("") + `--${boundary}--\r\n`;
            Object.assign(headers, {
              "X-ACCESS-KEY": input!.credentials.apiKey,
              "X-SIGNATURE": signature,
              "X-TIMESTAMP": reqTime,
              "Content-Type": `multipart/form-data; boundary=${boundary}`,
            });
          }
          const response = await bounded(
            fetcher(url, {
              method: privateRequest ? "POST" : "GET",
              headers,
              ...(privateRequest ? { body: requestBody } : {}),
              redirect: "error",
              cache: "no-store",
              signal: callSignal,
            }),
            callSignal,
          );
          active();
          const cancel = () => {
            void response.body?.cancel().catch(() => undefined);
          };
          if (
            !response.ok ||
            response.redirected ||
            (response.url && response.url !== url)
          ) {
            cancel();
            if (response.status === 429) return fail("limit");
            if (response.status === 401 || response.status === 403)
              return fail("credentials");
            return fail("unavailable");
          }
          const length = response.headers.get("content-length");
          if (
            length !== null &&
            (!/^\d+$/.test(length) || Number(length) > LIMITS.maxResponseBytes)
          ) {
            cancel();
            return fail("size");
          }
          const reader = response.body?.getReader();
          if (!reader) return fail("invalid");
          const abort = () => {
            void reader.cancel().catch(() => undefined);
          };
          callSignal.addEventListener("abort", abort, { once: true });
          const decoder = new TextDecoder("utf8", { fatal: true });
          let bytes = 0,
            body = "";
          try {
            while (true) {
              const chunk = await bounded(reader.read(), callSignal);
              active();
              if (chunk.done) break;
              bytes += chunk.value.byteLength;
              totalBytes += chunk.value.byteLength;
              if (
                bytes > LIMITS.maxResponseBytes ||
                totalBytes > LIMITS.maxProviderBytes
              )
                return fail("size");
              body += decoder.decode(chunk.value, { stream: true });
            }
            body += decoder.decode();
            if (secrets.some((secret) => secret && body.includes(secret)))
              return fail("invalid");
            return exactJson(body);
          } finally {
            callSignal.removeEventListener("abort", abort);
            void reader.cancel().catch(() => undefined);
            reader.releaseLock();
            body = "";
          }
        } finally {
          signature = "";
          preimage = "";
          requestBody = "";
          for (const key of Object.keys(params)) params[key] = "";
          for (const key of Object.keys(headers)) headers[key] = "";
        }
      } finally {
        clearTimeout(timer);
        callCancellation.abort();
      }
    }
    const envelope = (value: unknown) => {
      const data = object(value),
        code = scalar(data.code);
      if (code !== "0") {
        if (code === "1001") return fail("limit");
        if (
          code &&
          ["1101", "1102", "1103", "2201", "2202", "2203", "2204"].includes(
            code,
          )
        )
          return fail("credentials");
        return fail("unavailable");
      }
      if (data.success === false || data.failed === true)
        return fail("invalid");
      return data;
    };
    const serverTimeText = scalar(envelope(await read("time")).data);
    if (!serverTimeText || !/^\d{13}$/.test(serverTimeText))
      return fail("invalid");
    serverTime = Number(serverTimeText);
    serverTimeReadAt = now();
    if (
      !Number.isSafeInteger(serverTime) ||
      Math.abs(serverTime - serverTimeReadAt) > 30_000
    )
      return fail("invalid");
    const publicData = envelope(await read("market")).data;
    if (!Array.isArray(publicData) || publicData.length > 10_000)
      return fail("market");
    const matches = publicData
      .map(object)
      .filter((row) => scalar(row.symbol) === input!.symbol);
    if (matches.length !== 1) return fail("market");
    const market = {
      nativeSymbol: input.symbol,
      verification: "public-spot-instrument" as const,
      ...rawSource(matches[0], secrets),
    };
    const response = envelope(await read("history")),
      values = response.data;
    if (!Array.isArray(values)) return fail("invalid");
    if (values.length > LIMITS.maxSourceRecords) return fail("size");
    const seen = new Set<string>();
    const records: HibtSourceHistoryRecord[] = [];
    for (const [index, value] of values.entries()) {
      const row = object(value),
        orderId = scalar(row.orderId);
      if (!orderId || scalar(row.symbol) !== input.symbol || seen.has(orderId))
        return fail("invalid");
      seen.add(orderId);
      if (index >= LIMITS.maxRecords) continue;
      const raw = rawSource(row, secrets),
        sideRaw = scalar(row.direction);
      records.push({
        sourceId: `hibt:order:${sha(JSON.stringify({ fingerprint, symbol: input.symbol, orderId }))}`,
        sourceUnit: "order",
        orderId,
        symbol: input.symbol,
        sideRaw,
        side: sideRaw === "0" ? "buy" : sideRaw === "1" ? "sell" : null,
        orderTypeRaw: scalar(row.type),
        statusRaw: scalar(row.status),
        orderSize: decimal(row.amount),
        orderSizeCurrency: null,
        orderPrice: decimal(row.price),
        averagePrice: decimal(row.avgPrice),
        sourceExecutedQuantity: decimal(row.tradedAmount),
        sourceTurnover: decimal(row.turnover),
        sourceQuantityUnit: null,
        sourceTurnoverUnit: null,
        nativeBaseSymbol: scalar(row.baseSymbol),
        nativeCoinSymbol: scalar(row.coinSymbol),
        executedAmount: null,
        executedCost: null,
        sourceTimeRaw: scalar(row.completedTime),
        canceledTimeRaw: scalar(row.canceledTime),
        createdTimeRaw: scalar(row.time),
        timeBasis: "order-completed",
        timeUnit: null,
        timestamp: null,
        fee: null,
        feeCurrency: null,
        ...raw,
      });
    }
    const { data: _data, ...page } = response;
    active();
    const finished = now();
    const result = hibtSourceHistoryResultSchema.parse({
      ownerId: input.ownerId,
      exchangeSlug: "hibt",
      scope: {
        exchangeSlug: "hibt",
        symbol: input.symbol,
        startDate: input.startDate,
        endDate: input.endDate,
      },
      requestedAt: new Date(started).toISOString(),
      fetchedAt: new Date(finished).toISOString(),
      adapterId: "native:hibt",
      adapterVersion: "2026-09-10.1",
      credentialFingerprint: fingerprint,
      status: "unverified",
      normalization: "source-fields-unverified",
      sourceUnit: "order",
      taxImport: false,
      source: {
        origin: PROVIDER.origin,
        method: "POST",
        path: PROVIDER.privatePath,
        symbolBasis: "request-filter-and-public-market",
        queryTimeUnit: "milliseconds",
        queryTimeBasis: "unverified",
        ...range,
        timeUnit: null,
        feeCurrency: null,
      },
      market,
      records,
      page: rawSource(page, secrets),
      coverage: {
        mode: "single-response",
        upstreamLimit: null,
        recordsReceived: values.length,
        recordsReturned: records.length,
        truncated: values.length > 100,
        hasMore: null,
        complete: false,
        timeFilter: "provider-query-only",
        queryTimeBasis: "unverified",
        historyMonths: 3,
        pagination: "undocumented",
      },
      stats: {
        requestsMade,
        responseBytes: totalBytes,
        durationMs: finished - started,
      },
    });
    if (
      new TextEncoder().encode(JSON.stringify(result)).byteLength >
      LIMITS.maxResultBytes
    )
      return fail("size");
    return result;
  } catch (error) {
    if (error instanceof HibtSourceHistoryReadError) throw error;
    if (
      error instanceof HttpsSourceTransportError &&
      (error.code === "size" || error.code === "timeout")
    )
      return fail(error.code);
    // Transport errors may include signed URLs: never preserve error.message, cause or response text.
    return fail("unavailable");
  } finally {
    cancellation?.abort();
    if (input) {
      input.credentials.apiKey = "";
      input.credentials.secret = "";
    }
    secrets.fill("");
  }
}
