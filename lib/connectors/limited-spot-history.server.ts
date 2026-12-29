import "server-only";
import { createHash, createHmac } from "node:crypto";
import { fetchSourceHttps, HttpsSourceTransportError } from "./https-source-transport.server";
import { checkRateLimit, getExchangeRequestRateLimit } from "@/lib/rate-limit";
import {
  LIMITED_SPOT_PROVIDERS,
  LIMITED_SPOT_VERSION,
  LIMITED_SPOT_MAX_RECORDS,
  LIMITED_SPOT_MAX_RESULT_BYTES,
  limitedSpotHistoryRequestSchema,
  limitedSpotHistoryResultSchema,
  limitedSpotHistoryTimeRange,
  type LimitedSpotExchangeId,
  type LimitedSpotHistoryRecord,
  type LimitedSpotHistoryResult,
} from "./limited-spot-history";

const errors = {
  input: "거래소·거래쌍·조회 기간과 API 키 입력을 확인해 주세요.",
  invalid:
    "거래소 응답을 확인하지 못했어요. 이번 조회 결과는 반영하지 않았어요.",
  credentials: "거래소 API 키의 읽기 권한·입력값·IP 허용 설정을 확인해 주세요.",
  limit: "거래소 조회 요청이 많아 잠시 멈췄어요. 잠시 뒤 다시 조회해 주세요.",
  size: "거래소 응답이 이번 조회 한도를 넘었어요. 거래내역 파일로 준비해 주세요.",
  timeout:
    "거래소 응답 시간이 길어 조회를 멈췄어요. 잠시 뒤 다시 조회해 주세요.",
  transport:
    "거래소 API 주소나 조회 방식을 확인하지 못해 이번 조회를 중단했어요.",
  unavailable:
    "거래소 체결 내역을 받지 못했어요. 이번 조회 결과는 반영하지 않았어요.",
} as const;
export class LimitedSpotHistoryReadError extends Error {
  constructor(
    readonly code: keyof typeof errors,
    readonly retryAt?: number,
  ) {
    super(errors[code]);
    this.name = "LimitedSpotHistoryReadError";
  }
}
export interface LimitedSpotHistoryDependencies {
  fetch?: typeof globalThis.fetch;
  requestBudget?: (
    adapterId: string,
  ) => Promise<{ ok: boolean; reset?: number }>;
  now?: () => number;
  signal?: AbortSignal;
}
const fail = (code: keyof typeof errors): never => {
  throw new LimitedSpotHistoryReadError(code);
};
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new LimitedSpotHistoryReadError("timeout"));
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
  max = LIMITED_SPOT_MAX_RECORDS,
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

const ROUTES: Record<
  LimitedSpotExchangeId,
  { host: string; paths: readonly string[] }
> = {
  // The official Korbit docs now redirect to Digital X, the same service.
  // Pin the documented host; never forward credentials through a redirect.
  korbit: { host: "api.digitalx.miraeasset.com", paths: ["/v2/myTrades"] },
  indodax: { host: "api.indodax.com", paths: ["/api/v2/myTrades"] },
  koinbay: {
    host: "openapi.koinbay.com",
    paths: ["/sapi/v1/symbols", "/sapi/v1/myTrades"],
  },
};
const sha = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");
const hmac = (secret: string, value: string) =>
  createHmac("sha256", secret).update(value, "utf8").digest("hex");

/** Raw evidence only. The caller must derive ownerId from its
 * authenticated session. accountSeq is a Korbit selector, never account proof. */
export async function readLimitedSpotHistoryRaw(
  request: unknown,
  dependencies: LimitedSpotHistoryDependencies = {},
): Promise<LimitedSpotHistoryResult> {
  const parsed = limitedSpotHistoryRequestSchema.safeParse(request);
  if (!parsed.success) return fail("input");
  const input = parsed.data;
  if (input.exchangeSlug === "korbit") input.accountSeq ??= "1";
  const now = dependencies.now ?? Date.now;
  const requestedTime = now();
  const range = limitedSpotHistoryTimeRange(input, requestedTime);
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
      ...(input.exchangeSlug === "korbit"
        ? { accountSeq: input.accountSeq }
        : {}),
    }),
  );
  let requestsMade = 0,
    totalBytes = 0;

  async function read(
    path: string,
    params: Record<string, string> = {},
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) return fail("timeout");
    const { host, paths } = ROUTES[input.exchangeSlug];
    if (!paths.includes(path)) return fail("transport");
    if (++requestsMade > (input.exchangeSlug === "koinbay" ? 2 : 1))
      return fail("size");
    const budget = await bounded(
      dependencies.requestBudget
        ? dependencies.requestBudget(`native:${input.exchangeSlug}`)
        : checkRateLimit(
            `exchange:native:${input.exchangeSlug}:requests`,
            getExchangeRequestRateLimit(),
          ),
      signal,
    );
    if (!budget.ok)
      throw new LimitedSpotHistoryReadError("limit", budget.reset);
    if (requestsMade > 1)
      await bounded(
        new Promise<void>((resolve) => setTimeout(resolve, 200)),
        signal,
      );
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": "read-only-trade-history/1",
    };
    let query = new URLSearchParams(params).toString();
    let url = "";
    try {
      if (path !== "/sapi/v1/symbols") {
        const time = String(now());
        if (input.exchangeSlug === "korbit") {
          query = new URLSearchParams({
            ...params,
            recvWindow: "5000",
            timestamp: time,
          }).toString();
          query += `&signature=${hmac(input.credentials.secret, query)}`;
          headers["X-KAPI-KEY"] = input.credentials.apiKey;
        } else if (input.exchangeSlug === "indodax") {
          query = new URLSearchParams({
            ...params,
            recvWindow: "5000",
            timestamp: time,
          }).toString();
          headers["X-APIKEY"] = input.credentials.apiKey;
          headers.Sign = hmac(input.credentials.secret, query);
        } else {
          Object.assign(headers, {
            "X-CH-APIKEY": input.credentials.apiKey,
            "X-CH-TS": time,
            "X-CH-SIGN": hmac(
              input.credentials.secret,
              time + "GET" + path + (query ? `?${query}` : ""),
            ),
          });
        }
      }
      if (input.exchangeSlug === "koinbay")
        headers["Content-Type"] = "application/json";
      url = `https://${host}${path}${query ? `?${query}` : ""}`;
      // Only the unsigned symbols endpoint uses Next fetch; private requests use native HTTPS.
      const fetcher = dependencies.fetch ?? (path === "/sapi/v1/symbols" ? globalThis.fetch : fetchSourceHttps);
      const response = await bounded(
        fetcher(url, {
          method: "GET",
          headers,
          signal,
          redirect: "error",
          cache: "no-store",
        }),
        signal,
      );
      if (
        response.redirected ||
        (response.status >= 300 && response.status < 400)
      ) {
        void response.body?.cancel();
        return fail("transport");
      }
      if ([418, 429].includes(response.status)) {
        void response.body?.cancel();
        return fail("limit");
      }
      if ([401, 403].includes(response.status)) {
        void response.body?.cancel();
        return fail("credentials");
      }
      if (!response.ok) {
        void response.body?.cancel();
        return fail("unavailable");
      }
      const lengthHeader = response.headers.get("content-length");
      if (
        lengthHeader &&
        (!/^\d+$/.test(lengthHeader) ||
          Number(lengthHeader) > LIMITED_SPOT_MAX_RESULT_BYTES)
      ) {
        void response.body?.cancel();
        return fail("size");
      }
      if (!response.body) return fail("invalid");
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        for (;;) {
          const { done, value } = await bounded(reader.read(), signal);
          if (done) break;
          length += value.byteLength;
          totalBytes += value.byteLength;
          if (
            length > LIMITED_SPOT_MAX_RESULT_BYTES ||
            totalBytes > 2 * LIMITED_SPOT_MAX_RESULT_BYTES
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
      const envelope = object(
        exactJson(new TextDecoder("utf8", { fatal: true }).decode(bytes)),
      );
      if (input.exchangeSlug === "korbit") {
        if (envelope.success !== true) {
          if (
            envelope.error &&
            ["401", "403"].includes(scalar(object(envelope.error).code) ?? "")
          )
            return fail("credentials");
          return fail("unavailable");
        }
      } else if (
        envelope.error !== undefined ||
        envelope.status !== undefined ||
        (envelope.code !== undefined && scalar(envelope.code) !== "0")
      ) {
        const code = scalar(envelope.code);
        if (code === "-1003" || code === "429") return fail("limit");
        if (
          code &&
          ["-1002", "-1022", "-2014", "-2015", "401", "403"].includes(code)
        )
          return fail("credentials");
        return fail("unavailable");
      }
      return envelope;
    } finally {
      for (const key of Object.keys(headers)) headers[key] = "";
      url = "";
      query = "";
    }
  }

  try {
    const [base, quote] = input.symbol.split("/");
    let nativeSymbol: string;
    let rows: Record<string, unknown>[];
    if (input.exchangeSlug === "korbit") {
      nativeSymbol = `${base}_${quote}`.toLowerCase();
      rows = array(
        (
          await read("/v2/myTrades", {
            symbol: nativeSymbol,
            accountSeq: input.accountSeq!,
            startTime: String(range.startTime),
            endTime: String(range.endTime + 1),
            limit: "100",
          })
        ).data,
      );
    } else if (input.exchangeSlug === "indodax") {
      nativeSymbol = (base + quote).toLowerCase();
      rows = array(
        (
          await read("/api/v2/myTrades", {
            symbol: nativeSymbol,
            startTime: String(range.startTime),
            endTime: String(range.endTime),
            limit: "100",
            sort: "desc",
          })
        ).data,
      );
    } else {
      const markets = array((await read("/sapi/v1/symbols")).symbols, 5000);
      const matches = markets.filter(
        (m) => scalar(m.baseAsset) === base && scalar(m.quoteAsset) === quote,
      );
      if (
        matches.length !== 1 ||
        typeof matches[0].symbol !== "string" ||
        !/^[a-zA-Z0-9]{2,40}$/.test(matches[0].symbol)
      )
        return fail("invalid");
      nativeSymbol = matches[0].symbol;
      rows = array(
        (
          await read("/sapi/v1/myTrades", {
            symbol: nativeSymbol,
            limit: "100",
          })
        ).list,
      );
    }
    const records: LimitedSpotHistoryRecord[] = [];
    let recordsOutsideRange = 0;
    for (const [index, raw] of rows.entries()) {
      const receivedSymbol = scalar(raw.symbol);
      if (
        input.exchangeSlug === "koinbay"
          ? receivedSymbol?.toUpperCase() !== nativeSymbol.toUpperCase()
          : receivedSymbol !== nativeSymbol
      )
        return fail("invalid");
      if (
        input.exchangeSlug === "korbit" &&
        raw.accountSeq != null &&
        scalar(raw.accountSeq) !== input.accountSeq
      )
        return fail("invalid");
      const time = timestamp(
        input.exchangeSlug === "korbit" ? raw.tradedAt : raw.time,
      );
      if (time < range.startTime || time > range.endTime) {
        recordsOutsideRange++;
        continue;
      }
      let side: LimitedSpotHistoryRecord["side"],
        fees: LimitedSpotHistoryRecord["fees"];
      let id: unknown, orderId: unknown, cost: unknown;
      if (input.exchangeSlug === "korbit") {
        side = direction(raw.side);
        id = raw.tradeId;
        orderId = raw.orderId;
        cost = raw.amt;
        fees =
          raw.feeQty === undefined && raw.feeCurrency === undefined
            ? []
            : [{ cost: scalar(raw.feeQty), currency: scalar(raw.feeCurrency) }];
      } else if (input.exchangeSlug === "indodax") {
        if (raw.isBuyer != null && typeof raw.isBuyer !== "boolean")
          return fail("invalid");
        side = raw.isBuyer == null ? null : raw.isBuyer ? "buy" : "sell";
        id = raw.tradeId;
        orderId = raw.orderId;
        cost = raw.quoteQty;
        // The documented commission includes taxes. Preserve it in rawJson
        // without presenting the full amount as a trading fee.
        fees = [];
      } else {
        if (
          (raw.isSelf != null && typeof raw.isSelf !== "boolean") ||
          (raw.isBuyer != null && typeof raw.isBuyer !== "boolean")
        )
          return fail("invalid");
        side = raw.isSelf === false ? direction(raw.side) : null;
        if (side && raw.isBuyer != null && raw.isBuyer !== (side === "buy"))
          return fail("invalid");
        id = raw.id;
        orderId = null;
        cost = null;
        fees =
          raw.fee === undefined && raw.feeCoin === undefined
            ? []
            : [{ cost: scalar(raw.fee), currency: scalar(raw.feeCoin) }];
      }
      records.push({
        row: index,
        id: scalar(id),
        orderId: scalar(orderId),
        timestamp: time,
        symbol: input.symbol,
        side,
        price: scalar(raw.price),
        amount: scalar(raw.qty),
        cost: scalar(cost),
        fees,
        normalization: "source-fields-unverified",
        ...sourceRow(raw, secrets),
      });
    }
    const result = limitedSpotHistoryResultSchema.parse({
      schemaVersion: 1,
      ownerId: input.ownerId,
      exchangeSlug: input.exchangeSlug,
      adapterId: `native:${input.exchangeSlug}`,
      adapterVersion: LIMITED_SPOT_VERSION,
      credentialFingerprint,
      scope: {
        exchangeSlug: input.exchangeSlug,
        symbol: input.symbol,
        startDate: input.startDate,
        endDate: input.endDate,
        ...(input.exchangeSlug === "korbit"
          ? { accountSeq: input.accountSeq }
          : {}),
      },
      requestedRange: range,
      requestedAt,
      fetchedAt: new Date(now()).toISOString(),
      status: "single-page",
      rangeStatus:
        range.endTime <
        Date.parse(`${input.endDate}T00:00:00+09:00`) + 86_400_000 - 1
          ? "current-kst-day-partial"
          : "full-kst-days",
      coverage: "unverified",
      permissionVerification: "not-verified",
      connectorValidation: "synthetic-only",
      economicValidation: "unverified",
      taxImport: false,
      numberEncoding: "source-number-text-with-json-pointers",
      requestsMade,
      constraints: [...LIMITED_SPOT_PROVIDERS[input.exchangeSlug].constraints],
      recordsReceived: rows.length,
      recordsOutsideRange,
      records,
    });
    const serialized = JSON.stringify(result);
    if (secrets.some((secret) => secret && serialized.includes(secret)))
      return fail("invalid");
    if (Buffer.byteLength(serialized, "utf8") > LIMITED_SPOT_MAX_RESULT_BYTES)
      return fail("size");
    return result;
  } catch (error) {
    if (error instanceof LimitedSpotHistoryReadError) throw error;
    if (error instanceof HttpsSourceTransportError) return fail(error.code);
    return fail(signal.aborted ? "timeout" : "unavailable");
  } finally {
    cancellation.abort();
    // Release owned references; JavaScript cannot guarantee memory zeroization.
    input.credentials.apiKey = "";
    input.credentials.secret = "";
    secrets.fill("");
  }
}
