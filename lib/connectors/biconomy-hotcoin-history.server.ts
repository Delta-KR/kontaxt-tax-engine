import "server-only";
import { fetchSourceHttps, HttpsSourceTransportError } from "./https-source-transport.server";
import { createHash, createHmac } from "node:crypto";
import { checkRateLimit, getExchangeRequestRateLimit } from "@/lib/rate-limit";
import {
  BICONOMY_HOTCOIN_PROVIDERS,
  BICONOMY_HOTCOIN_VERSION,
  BICONOMY_HOTCOIN_MAX_RECORDS,
  BICONOMY_HOTCOIN_MAX_RESULT_BYTES,
  biconomyHotcoinHistoryRequestSchema,
  biconomyHotcoinHistoryResultSchema,
  biconomyHotcoinHistoryTimeRange,
  type BiconomyHotcoinExchangeId,
  type BiconomyHotcoinHistoryRecord,
  type BiconomyHotcoinHistoryResult,
} from "./biconomy-hotcoin-history";

const errors = {
  input: "거래소·거래쌍·조회 기간과 API 키 입력을 확인해 주세요.",
  invalid:
    "거래소 응답을 확인하지 못했어요. 이번 조회 결과는 반영하지 않았어요.",
  credentials: "거래소 API 키의 읽기 권한·입력값·IP 허용 설정을 확인해 주세요.",
  limit: "거래소 조회 요청이 많아 잠시 멈췄어요. 잠시 뒤 다시 조회해 주세요.",
  size: "거래소 응답이 이번 조회 한도를 넘었어요. 거래내역 파일로 준비해 주세요.",
  timeout:
    "30초 안에 거래소 조회를 끝내지 못했어요. 잠시 뒤 다시 조회해 주세요.",
  transport:
    "거래소 API 주소나 조회 방식을 확인하지 못해 이번 조회를 중단했어요.",
  unavailable:
    "거래소 체결 내역을 받지 못했어요. 이번 조회 결과는 반영하지 않았어요.",
} as const;
export class BiconomyHotcoinHistoryReadError extends Error {
  constructor(
    readonly code: keyof typeof errors,
    readonly retryAt?: number,
  ) {
    super(errors[code]);
    this.name = "BiconomyHotcoinHistoryReadError";
  }
}
export interface BiconomyHotcoinHistoryDependencies {
  fetch?: typeof globalThis.fetch;
  requestBudget?: (
    adapterId: string,
  ) => Promise<{ ok: boolean; reset?: number }>;
  now?: () => number;
  signal?: AbortSignal;
}
const fail = (code: keyof typeof errors): never => {
  throw new BiconomyHotcoinHistoryReadError(code);
};
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new BiconomyHotcoinHistoryReadError("timeout"));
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
  max = BICONOMY_HOTCOIN_MAX_RECORDS,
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
  BiconomyHotcoinExchangeId,
  { host: string; path: string }
> = {
  biconomy: { host: "api.biconomy.com", path: "/api/v3/trade/myTrades" },
  "hotcoin-global": {
    host: "api.hotcoinfin.com",
    path: "/v1/order/matchresults",
  },
};
const encode = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
const sortedEntries = (params: Record<string, string>) =>
  Object.entries(params).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
const encodedQuery = (entries: [string, string][]) =>
  entries.map(([key, value]) => `${encode(key)}=${encode(value)}`).join("&");
const sha = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");

/** Manual raw evidence. The caller must derive ownerId from the
 * authenticated session, not from the form. No persistence or tax import. */
export async function readBiconomyHotcoinHistoryRaw(
  request: unknown,
  dependencies: BiconomyHotcoinHistoryDependencies = {},
): Promise<BiconomyHotcoinHistoryResult> {
  const parsed = biconomyHotcoinHistoryRequestSchema.safeParse(request);
  if (!parsed.success) return fail("input");
  const input = parsed.data;
  const now = dependencies.now ?? Date.now;
  const requestedTime = now();
  const range = biconomyHotcoinHistoryTimeRange(input, requestedTime);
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
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "read-only-trade-history/1",
  };
  let url = "";
  try {
    if (signal.aborted) return fail("timeout");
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
      throw new BiconomyHotcoinHistoryReadError("limit", budget.reset);
    const { host, path } = ROUTES[input.exchangeSlug];
    const nativeSymbol = input.symbol.replace("/", "_");
    if (input.exchangeSlug === "biconomy") {
      const entries = sortedEntries({
        symbol: nativeSymbol,
        startTime: String(range.startTime),
        endTime: String(range.endTime),
        page: "1",
        pageSize: "100",
      });
      const time = String(now());
      // V3 README: raw query values, alphabetic keys, THEN the header timestamp.
      const plaintext =
        entries.map(([key, value]) => `${key}=${value}`).join("&") +
        `&timestamp=${time}`;
      const signature = createHmac("sha256", input.credentials.secret)
        .update(plaintext, "utf8")
        .digest("hex");
      Object.assign(headers, {
        "X-API-KEY": input.credentials.apiKey,
        "X-API-SIGN": signature,
        "X-API-TIMESTAMP": time,
        "X-API-RECV-WINDOW": "5000",
      });
      url = `https://${host}${path}?${encodedQuery(entries)}`;
    } else {
      // Hotcoin V2: URI-encoded ASCII-sorted query is signed with method/host/path.
      const entries = sortedEntries({
        AccessKeyId: input.credentials.apiKey,
        SignatureMethod: "HmacSHA256",
        SignatureVersion: "2",
        Timestamp: new Date(now()).toISOString(),
        symbol: nativeSymbol.toLowerCase(),
        startTimestamp: String(range.startTime),
        endTimestamp: String(range.endTime),
        direct: "next",
        size: "100",
      });
      const query = encodedQuery(entries);
      const signature = createHmac("sha256", input.credentials.secret)
        .update(`GET\n${host}\n${path}\n${query}`, "utf8")
        .digest("base64");
      url = `https://${host}${path}?${query}&Signature=${encode(signature)}`;
    }
    const response = await bounded(
      (dependencies.fetch ?? fetchSourceHttps)(url, {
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
        Number(lengthHeader) > BICONOMY_HOTCOIN_MAX_RESULT_BYTES)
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
        if (length > BICONOMY_HOTCOIN_MAX_RESULT_BYTES) return fail("size");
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
    const code = scalar(envelope.code);
    if (code !== (input.exchangeSlug === "biconomy" ? "0" : "200")) {
      if (code === "429") return fail("limit");
      if (code && /^(401|403)(\d{3})?$/.test(code)) return fail("credentials");
      return fail("unavailable");
    }
    const rows =
      input.exchangeSlug === "biconomy"
        ? array(envelope.data)
        : array(object(envelope.data).entrustdetail);
    const records: BiconomyHotcoinHistoryRecord[] = [];
    let recordsOutsideRange = 0;
    for (const [index, raw] of rows.entries()) {
      const isBiconomy = input.exchangeSlug === "biconomy";
      // Hotcoin omits symbol in its documented response. Any supplied symbol
      // must still agree, and the request-only attribution is an explicit limit.
      if (
        isBiconomy
          ? scalar(raw.symbol) !== nativeSymbol
          : raw.symbol != null &&
            scalar(raw.symbol) !== nativeSymbol.toLowerCase()
      )
        return fail("invalid");
      const time = timestamp(isBiconomy ? raw.time : raw.createdAt);
      if (time < range.startTime || time > range.endTime) {
        recordsOutsideRange++;
        continue;
      }
      const side = isBiconomy
        ? direction(raw.side)
        : scalar(raw.type) === "0"
          ? "buy"
          : scalar(raw.type) === "1"
            ? "sell"
            : null;
      const feeAmount = isBiconomy ? raw.fee : raw.filledFees;
      records.push({
        row: index,
        id: scalar(raw.id),
        orderId: scalar(raw.orderId),
        timestamp: time,
        symbol: input.symbol,
        side,
        price: scalar(raw.price),
        amount: scalar(isBiconomy ? raw.amount : raw.filledAmount),
        cost: isBiconomy ? scalar(raw.total) : null,
        fees:
          feeAmount === undefined
            ? []
            : [{ cost: scalar(feeAmount), currency: null }],
        normalization: "source-fields-unverified",
        ...sourceRow(raw, secrets),
      });
    }
    const result = biconomyHotcoinHistoryResultSchema.parse({
      schemaVersion: 1,
      ownerId: input.ownerId,
      exchangeSlug: input.exchangeSlug,
      adapterId: `native:${input.exchangeSlug}`,
      adapterVersion: BICONOMY_HOTCOIN_VERSION,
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
      coverage: "unverified",
      permissionVerification: "not-verified",
      connectorValidation: "synthetic-only",
      economicValidation: "unverified",
      taxImport: false,
      numberEncoding: "source-number-text-with-json-pointers",
      requestsMade: 1,
      constraints: [
        ...BICONOMY_HOTCOIN_PROVIDERS[input.exchangeSlug].constraints,
      ],
      recordsReceived: rows.length,
      recordsOutsideRange,
      records,
    });
    const serialized = JSON.stringify(result);
    if (secrets.some((secret) => secret && serialized.includes(secret)))
      return fail("invalid");
    if (
      Buffer.byteLength(serialized, "utf8") > BICONOMY_HOTCOIN_MAX_RESULT_BYTES
    )
      return fail("size");
    return result;
  } catch (error) {
    if (error instanceof BiconomyHotcoinHistoryReadError) throw error;
    if (error instanceof HttpsSourceTransportError) return fail(error.code);
    return fail(signal.aborted ? "timeout" : "unavailable");
  } finally {
    cancellation.abort();
    // Release owned references; JavaScript cannot guarantee memory zeroization.
    input.credentials.apiKey = "";
    input.credentials.secret = "";
    secrets.fill("");
    url = "";
    for (const key of Object.keys(headers)) headers[key] = "";
  }
}
