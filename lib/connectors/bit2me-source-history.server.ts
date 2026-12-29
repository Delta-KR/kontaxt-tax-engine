import "server-only";
import { createHash, createHmac } from "node:crypto";
import {
  fetchSourceHttps,
  HttpsSourceTransportError,
} from "./https-source-transport.server";
import { checkRateLimit, getExchangeRequestRateLimit } from "@/lib/rate-limit";
import {
  BIT2ME_SOURCE_HISTORY_PROVIDER as PROVIDER,
  BIT2ME_SOURCE_HISTORY_LIMITS as LIMITS,
  bit2meSourceHistoryRequestSchema,
  bit2meSourceHistoryResultSchema,
  bit2meSourceHistoryTimeRange,
  bit2meSourceTimestamp,
  type Bit2meSourceHistoryRequest,
  type Bit2meSourceHistoryResult,
  type Bit2meSourceHistoryRecord,
} from "./bit2me-source-history";

const messages = {
  input: "Bit2Me 거래쌍·조회 기간·조회 전용 API 키를 확인해 주세요.",
  owner: "로그인 계정이 바뀌었어요. 현재 계정에서 다시 조회해 주세요.",
  credentials: "Bit2Me API 키의 읽기 권한과 입력값, 기기 시간을 확인해 주세요.",
  limit: "Bit2Me 조회 한도에 도달했어요. 잠시 뒤 다시 조회해 주세요.",
  timeout: "Bit2Me 조회 시간이 길어져 이번 요청을 멈췄어요.",
  size: "Bit2Me 응답이 이번 조회 한도를 넘었어요. 거래내역 파일로 준비해 주세요.",
  invalid:
    "Bit2Me 체결 원문의 형식을 확인하지 못했어요. 이번 결과는 반영하지 않았어요.",
  unavailable: "Bit2Me 체결 원문을 받지 못했어요. 잠시 뒤 다시 조회해 주세요.",
} as const;
export class Bit2meSourceHistoryReadError extends Error {
  constructor(
    readonly code: keyof typeof messages,
    readonly retryAt?: number,
  ) {
    super(messages[code]);
    this.name = "Bit2meSourceHistoryReadError";
  }
}
export interface Bit2meSourceHistoryDependencies {
  /** Always supplied by the authenticated caller, never copied from the request. */
  authenticatedOwnerId: string;
  requestBudget?: (
    provider: "bit2me",
  ) => Promise<{ ok: boolean; reset?: number }>;
  /** Test transport only. Production uses native HTTPS to avoid Next fetch URL telemetry. */
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  signal?: AbortSignal;
}
const fail = (code: keyof typeof messages): never => {
  throw new Bit2meSourceHistoryReadError(code);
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
    const onAbort = () => reject(new Bit2meSourceHistoryReadError("timeout"));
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
// Match the current official source's millisecond nonce, never its older prose seconds example.
// This process-local monotonic counter stores no key or account identity.
let lastNonce = 0;
/** Bounded personal executed-trade evidence; never persists keys or imports tax transactions. */
export async function readBit2meSourceHistory(
  request: unknown,
  deps: Bit2meSourceHistoryDependencies,
): Promise<Bit2meSourceHistoryResult> {
  let input: Bit2meSourceHistoryRequest | undefined;
  let cancellation: AbortController | undefined;
  const secrets: string[] = [];
  try {
    const parsed = bit2meSourceHistoryRequestSchema.safeParse(request);
    if (!parsed.success) return fail("input");
    input = parsed.data;
    if (
      !deps?.authenticatedOwnerId ||
      deps.authenticatedOwnerId !== input.ownerId
    )
      return fail("owner");
    const now = deps.now ?? Date.now;
    const started = now();
    const range = bit2meSourceHistoryTimeRange(input, started);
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
        exchange: "bit2me",
        symbol: input.symbol,
        apiKey: input.credentials.apiKey,
      }),
    );
    let requestsMade = 0,
      totalBytes = 0;
    const fetcher = deps.fetch ?? fetchSourceHttps;
    async function read(): Promise<unknown> {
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
            ? deps.requestBudget("bit2me")
            : checkRateLimit("exchange:bit2me", getExchangeRequestRateLimit()),
          callSignal,
        );
        active();
        if (!budget.ok)
          throw new Bit2meSourceHistoryReadError(
            "limit",
            Number.isSafeInteger(budget.reset) ? budget.reset : undefined,
          );
        let signature = "",
          preimage = "";
        const params = new URLSearchParams({
          symbol: input!.symbol,
          limit: "50",
          offset: "0",
          startTime: new Date(range!.startTime).toISOString(),
          endTime: new Date(range!.endTime).toISOString(),
        });
        const pathQuery = `${PROVIDER.privatePath}?${params.toString()}`;
        const url = `${PROVIDER.origin}${pathQuery}`;
        const headers: Record<string, string> = { Accept: "application/json" };
        try {
          const current = now(),
            nonce = Math.max(current, lastNonce + 1);
          if (!Number.isSafeInteger(nonce) || nonce - current >= 5_000)
            return fail("credentials");
          lastNonce = nonce;
          preimage = `${nonce}:${pathQuery}`;
          // Official a9ebe33 node/auth/rest.js + b3c6df6 services/bit2me-build.ts:
          // SHA256 bytes, not hex text; sign the exact URLSearchParams output that is sent.
          const digest = createHash("sha256").update(preimage, "utf8").digest();
          try {
            signature = createHmac("sha512", input!.credentials.secret)
              .update(digest)
              .digest("base64");
          } finally {
            digest.fill(0);
          }
          secrets.push(signature, encodeURIComponent(signature));
          Object.assign(headers, {
            "x-api-key": input!.credentials.apiKey,
            "x-nonce": String(nonce),
            "api-signature": signature,
          });
          const response = await bounded(
            fetcher(url, {
              method: "GET",
              headers,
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
          for (const key of Object.keys(headers)) headers[key] = "";
        }
      } finally {
        clearTimeout(timer);
        callCancellation.abort();
      }
    }
    const response = object(await read()),
      values = response.data;
    if (!Array.isArray(values)) return fail("invalid");
    if (values.length > LIMITS.maxRecords) return fail("size");
    const reportedCount = scalar(response.count);
    if (
      reportedCount !== null &&
      (!/^(?:0|[1-9]\d*)$/.test(reportedCount) ||
        BigInt(reportedCount) < BigInt(values.length))
    )
      return fail("invalid");
    // Validate source metadata before exposing any records; upstream errors never become exports.
    if (Object.hasOwn(response, "error") || response.success === false)
      return fail("invalid");
    const seen = new Set<string>(),
      records: Bit2meSourceHistoryRecord[] = [];
    let recordsOutsideRange = 0,
      recordsUnknownTime = 0;
    for (const value of values) {
      active();
      const row = object(value),
        tradeId = scalar(row.id),
        rowSymbol = scalar(row.symbol);
      if (
        !tradeId ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          tradeId,
        ) ||
        rowSymbol !== input.symbol ||
        seen.has(tradeId.toLowerCase())
      )
        return fail("invalid");
      seen.add(tradeId.toLowerCase());
      const raw = rawSource(row, secrets),
        sourceTimeRaw = scalar(row.createdAt);
      const timestamp =
        sourceTimeRaw === null ? null : bit2meSourceTimestamp(sourceTimeRaw);
      if (sourceTimeRaw !== null && timestamp === null) return fail("invalid");
      const cost = decimal(row.cost);
      const record = {
        sourceId: `bit2me:execution:${sha(JSON.stringify({ fingerprint, symbol: input.symbol, tradeId: tradeId.toLowerCase() }))}`,
        sourceUnit: "execution" as const,
        tradeId,
        orderId: scalar(row.orderId),
        symbol: input.symbol,
        side: scalar(row.side),
        orderTypeRaw: scalar(row.orderType),
        clientOrderId: scalar(row.clientOrderId),
        sourceTimeRaw,
        timestamp,
        timeBasis: "trade-created-at" as const,
        price: decimal(row.price),
        priceCurrency: scalar(row.priceCurrency),
        amount: decimal(row.amount),
        amountCurrency: scalar(row.amountCurrency),
        cost,
        costCurrency: cost === null ? null : input.symbol.split("/")[1],
        costCurrencyBasis: "documented-quote-currency" as const,
        fee: decimal(row.feeAmount),
        feeCurrency: scalar(row.feeCurrency),
        isMaker: row.isMaker ?? null,
        ...raw,
      };
      // Validate even out-of-range rows, so bad types, foreign scope or duplicate IDs cannot hide in them.
      if (
        (record.orderId !== null &&
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            record.orderId,
          )) ||
        (record.side !== null &&
          record.side !== "buy" &&
          record.side !== "sell") ||
        (record.isMaker !== null && typeof record.isMaker !== "boolean")
      )
        return fail("invalid");
      if (
        timestamp !== null &&
        (timestamp < range.startTime || timestamp > range.endTime)
      ) {
        recordsOutsideRange++;
        continue;
      }
      if (timestamp === null) recordsUnknownTime++;
      records.push(record as Bit2meSourceHistoryRecord);
    }
    const { data: _data, ...page } = response;
    const hasMore =
      reportedCount === null
        ? null
        : BigInt(reportedCount) > BigInt(values.length);
    active();
    const finished = now();
    const result = bit2meSourceHistoryResultSchema.parse({
      ownerId: input.ownerId,
      exchangeSlug: "bit2me",
      scope: {
        exchangeSlug: "bit2me",
        symbol: input.symbol,
        startDate: input.startDate,
        endDate: input.endDate,
      },
      requestedAt: new Date(started).toISOString(),
      fetchedAt: new Date(finished).toISOString(),
      adapterId: "native:bit2me",
      adapterVersion: "2026-09-10.1",
      credentialFingerprint: fingerprint,
      status: "unverified",
      normalization: "source-fields-unverified",
      sourceUnit: "execution",
      taxImport: false,
      source: {
        origin: PROVIDER.origin,
        method: "GET",
        path: PROVIDER.privatePath,
        symbolBasis: "request-filter-and-source-symbol",
        queryTimeUnit: "ISO8601",
        timeBasis: "trade-created-at",
        ...range,
      },
      records,
      page: rawSource(page, secrets),
      coverage: {
        mode: "first-page",
        upstreamLimit: 50,
        offset: 0,
        reportedCount,
        recordsReceived: values.length,
        recordsReturned: records.length,
        recordsOutsideRange,
        recordsUnknownTime,
        truncated:
          hasMore === true || (hasMore === null && values.length === 50),
        hasMore,
        complete: false,
        timeFilter: "provider-query-and-local-known-time",
        ordering: "unspecified",
        retentionDays: null,
        pagination: "offset-not-followed",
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
    if (error instanceof Bit2meSourceHistoryReadError) throw error;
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
