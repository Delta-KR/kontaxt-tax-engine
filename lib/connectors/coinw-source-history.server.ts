import "server-only";
import { createHash } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { checkRateLimit, getExchangeRequestRateLimit } from "@/lib/rate-limit";
import {
  COINW_SOURCE_HISTORY_PROVIDER as PROVIDER,
  COINW_SOURCE_HISTORY_LIMITS as LIMITS,
  coinwSourceHistoryRequestSchema,
  coinwSourceHistoryResultSchema,
  type CoinwSourceHistoryRequest,
  type CoinwSourceHistoryResult,
  type CoinwSourceHistoryRecord,
} from "./coinw-source-history";

const messages = {
  input: "CoinW 거래쌍과 조회 전용 API 키 입력을 확인해 주세요.",
  owner: "로그인 계정이 바뀌었어요. 현재 계정에서 다시 조회해 주세요.",
  market: "CoinW 현물 거래쌍 목록에서 입력한 거래쌍을 확인하지 못했어요.",
  credentials: "CoinW API 키의 읽기 권한과 입력값을 확인해 주세요.",
  limit: "CoinW 조회 한도에 도달했어요. 잠시 뒤 다시 조회해 주세요.",
  timeout: "CoinW 조회 시간이 길어져 이번 요청을 멈췄어요.",
  size: "CoinW 응답이 이번 조회 한도를 넘었어요. 거래내역 파일로 준비해 주세요.",
  invalid:
    "CoinW 주문 원문의 형식을 확인하지 못했어요. 이번 결과는 반영하지 않았어요.",
  unavailable: "CoinW 주문 원문을 받지 못했어요. 잠시 뒤 다시 조회해 주세요.",
} as const;
export class CoinwSourceHistoryReadError extends Error {
  constructor(
    readonly code: keyof typeof messages,
    readonly retryAt?: number,
  ) {
    super(messages[code]);
    this.name = "CoinwSourceHistoryReadError";
  }
}
export interface CoinwSourceHistoryDependencies {
  /** Always supplied by the authenticated caller, never copied from the request. */
  authenticatedOwnerId: string;
  requestBudget?: (
    provider: "coinw",
  ) => Promise<{ ok: boolean; reset?: number }>;
  /** Test transport only. Production uses native HTTPS to avoid Next fetch URL telemetry. */
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  signal?: AbortSignal;
}
const fail = (code: keyof typeof messages): never => {
  throw new CoinwSourceHistoryReadError(code);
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
    const onAbort = () => reject(new CoinwSourceHistoryReadError("timeout"));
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
/** URL-authenticated private calls deliberately bypass Next's patched global fetch. */
const nativeHttpsFetch: typeof globalThis.fetch = async (input, init) =>
  new Promise((resolve, reject) => {
    const url = new URL(String(input));
    if (
      url.origin !== PROVIDER.origin ||
      !["/api/v1/public", "/api/v1/private"].includes(url.pathname)
    ) {
      reject(new CoinwSourceHistoryReadError("input"));
      return;
    }
    const req = httpsRequest(
      url,
      {
        method: init?.method,
        headers: Object.fromEntries(new Headers(init?.headers)),
        signal: init?.signal ?? undefined,
      },
      (response) => {
        try {
          const headers = new Headers();
          for (const name of ["content-type", "content-length"]) {
            const value = response.headers[name];
            if (typeof value === "string") headers.set(name, value);
          }
          resolve(
            new Response(
              Readable.toWeb(response) as ReadableStream<Uint8Array>,
              { status: response.statusCode ?? 502, headers },
            ),
          );
        } catch {
          response.destroy();
          reject(new CoinwSourceHistoryReadError("unavailable"));
        }
      },
    );
    req.on("error", () =>
      reject(new CoinwSourceHistoryReadError("unavailable")),
    );
    req.end();
  });

/** Bounded completed-order evidence; never persists keys or imports tax transactions. */
export async function readCoinwSourceHistory(
  request: unknown,
  deps: CoinwSourceHistoryDependencies,
): Promise<CoinwSourceHistoryResult> {
  let input: CoinwSourceHistoryRequest | undefined;
  let cancellation: AbortController | undefined;
  const secrets: string[] = [];
  try {
    const parsed = coinwSourceHistoryRequestSchema.safeParse(request);
    if (!parsed.success) return fail("input");
    input = parsed.data;
    if (
      !deps?.authenticatedOwnerId ||
      deps.authenticatedOwnerId !== input.ownerId
    )
      return fail("owner");
    const now = deps.now ?? Date.now;
    const started = now();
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
        exchange: "coinw",
        symbol: input.symbol,
        apiKey: input.credentials.apiKey,
      }),
    );
    let requestsMade = 0,
      totalBytes = 0;
    const fetcher = deps.fetch ?? nativeHttpsFetch;
    async function read(privateRequest: boolean): Promise<unknown> {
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
            ? deps.requestBudget("coinw")
            : checkRateLimit("exchange:coinw", getExchangeRequestRateLimit()),
          callSignal,
        );
        active();
        if (!budget.ok)
          throw new CoinwSourceHistoryReadError(
            "limit",
            Number.isSafeInteger(budget.reset) ? budget.reset : undefined,
          );
        let url = "",
          signature = "",
          preimage = "";
        const params: Record<string, string> = {};
        try {
          if (privateRequest) {
            // Official helper signs raw sorted parameters, then URL-encodes transport separately.
            Object.assign(params, {
              symbol: input!.symbol.replace("/", "_"),
              limit: "100",
              api_key: input!.credentials.apiKey,
            });
            preimage =
              Object.keys(params)
                .sort()
                .map((key) => `${key}=${params[key]}`)
                .join("&") + `&secret_key=${input!.credentials.secret}`;
            signature = createHash("md5")
              .update(preimage, "utf8")
              .digest("hex")
              .toUpperCase();
            secrets.push(signature, signature.toLowerCase());
            url = `${PROVIDER.origin}${PROVIDER.privatePath}?command=getUserTrades&sign=${signature}&${new URLSearchParams(params).toString()}`;
          } else url = `${PROVIDER.origin}${PROVIDER.publicPath}`;
          const response = await bounded(
            fetcher(url, {
              method: privateRequest ? "POST" : "GET",
              headers: {
                Accept: "application/json",
                "Content-Type": "application/json",
              },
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
                totalBytes > LIMITS.maxResultBytes
              )
                return fail("size");
              body += decoder.decode(chunk.value, { stream: true });
            }
            body += decoder.decode();
            return exactJson(body);
          } finally {
            callSignal.removeEventListener("abort", abort);
            void reader.cancel().catch(() => undefined);
            reader.releaseLock();
            body = "";
          }
        } finally {
          url = "";
          signature = "";
          preimage = "";
          for (const key of Object.keys(params)) params[key] = "";
        }
      } finally {
        clearTimeout(timer);
        callCancellation.abort();
      }
    }
    const envelope = (value: unknown) => {
      const data = object(value);
      if (
        scalar(data.code) !== "200" ||
        data.success === false ||
        data.failed === true
      )
        return fail("unavailable");
      return data;
    };
    const publicResponse = envelope(await read(false));
    if (
      !Array.isArray(publicResponse.data) ||
      publicResponse.data.length > 10_000
    )
      return fail("market");
    const nativeSymbol = input.symbol.replace("/", "_");
    const [base, quote] = input.symbol.split("/");
    const matches = publicResponse.data
      .map(object)
      .filter((row) => scalar(row.currencyPair) === nativeSymbol);
    if (
      matches.length !== 1 ||
      scalar(matches[0].currencyBase) !== base ||
      scalar(matches[0].currencyQuote) !== quote
    )
      return fail("market");
    const market = {
      nativeSymbol,
      base,
      quote,
      state: scalar(matches[0].state),
      verification: "public-spot-instrument" as const,
      ...rawSource(matches[0], secrets),
    };
    const data = object(envelope(await read(true)).data);
    if (!Array.isArray(data.list)) return fail("invalid");
    if (data.list.length > LIMITS.maxRecords) return fail("size");
    const records: CoinwSourceHistoryRecord[] = data.list.map((value) => {
      const row = object(value);
      const raw = rawSource(row, secrets);
      const orderId = scalar(row.orderId);
      if (!orderId) return fail("invalid");
      const tradeId = scalar(row.tradeId),
        sideRaw = scalar(row.side);
      for (const key of ["symbol", "currencyPair"])
        if (row[key] !== undefined && scalar(row[key]) !== nativeSymbol)
          return fail("invalid");
      return {
        sourceId: `coinw:order:${sha(JSON.stringify({ fingerprint, symbol: input!.symbol, orderId, tradeId }))}`,
        sourceUnit: "order",
        orderId,
        tradeId,
        symbol: input!.symbol,
        sideRaw,
        side:
          sideRaw?.toUpperCase() === "BUY"
            ? "buy"
            : sideRaw?.toUpperCase() === "SELL"
              ? "sell"
              : null,
        orderTypeRaw: scalar(row.orderType),
        orderSize: decimal(row.size),
        orderSizeCurrency: base,
        orderPrice: decimal(row.price),
        orderPriceCurrency: quote,
        executedAmount: null,
        executedCost: null,
        sourceTimeRaw: scalar(row.time),
        timeUnit: null,
        timeBasis: "unverified",
        timestamp: null,
        fee: decimal(row.fee),
        feeCurrency: null,
        ...raw,
      };
    });
    const { list: _list, ...page } = data;
    active();
    const finished = now();
    const result = coinwSourceHistoryResultSchema.parse({
      ownerId: input.ownerId,
      exchangeSlug: "coinw",
      scope: { exchangeSlug: "coinw", symbol: input.symbol },
      requestedAt: new Date(started).toISOString(),
      fetchedAt: new Date(finished).toISOString(),
      adapterId: "native:coinw",
      adapterVersion: "2026-09-10.1",
      credentialFingerprint: fingerprint,
      status: "unverified",
      normalization: "source-fields-unverified",
      sourceUnit: "order",
      taxImport: false,
      source: {
        origin: PROVIDER.origin,
        method: "POST",
        path: "/api/v1/private",
        command: "getUserTrades",
        symbolBasis: "request-filter-and-public-market",
        timeUnit: null,
        feeCurrency: null,
        orderTypeReliable: false,
      },
      market,
      records,
      page: rawSource(page, secrets),
      coverage: {
        mode: "single-page",
        requestedLimit: 100,
        recordsReceived: records.length,
        recordsReturned: records.length,
        atLimit: records.length === 100,
        hasMore: null,
        complete: false,
        timeFilter: "not-applied",
        timeUnit: "unverified",
        retentionDays: null,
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
    if (error instanceof CoinwSourceHistoryReadError) throw error;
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
