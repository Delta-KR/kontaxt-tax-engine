import "server-only";
import { createHash } from "node:crypto";
import { checkRateLimit, getExchangeRequestRateLimit } from "@/lib/rate-limit";
import {
  EXTENDED_DEX_SPOT_PROVIDERS,
  EXTENDED_DEX_SPOT_VERSION,
  EXTENDED_DEX_SPOT_MAX_RECORDS,
  EXTENDED_DEX_SPOT_MAX_RESULT_BYTES,
  extendedDexSpotHistoryRequestSchema,
  extendedDexSpotHistoryResultSchema,
  extendedDexSpotHistoryTimeRange,
  type ExtendedDexSpotHistoryRecord,
  type ExtendedDexSpotHistoryResult,
} from "./extended-dex-spot-history";

const errors = {
  input: "Extended 거래쌍·조회 기간·API 키 입력을 확인해 주세요.",
  invalid:
    "Extended 응답을 확인하지 못했어요. 이번 조회 결과는 반영하지 않았어요.",
  credentials:
    "Extended API 키의 읽기 권한·입력값·IP 허용 설정을 확인해 주세요.",
  limit: "Extended 조회 요청이 많아 잠시 멈췄어요. 잠시 뒤 다시 조회해 주세요.",
  size: "Extended 응답이 이번 조회 한도를 넘었어요. 거래내역 파일로 준비해 주세요.",
  timeout:
    "30초 안에 Extended 조회를 끝내지 못했어요. 잠시 뒤 다시 조회해 주세요.",
  transport:
    "Extended API 주소나 조회 방식을 확인하지 못해 이번 조회를 중단했어요.",
  unavailable:
    "Extended 체결 내역을 받지 못했어요. 이번 조회 결과는 반영하지 않았어요.",
  market:
    "Extended의 현물 시장과 입력한 거래쌍을 확인하지 못했어요. 시장 코드를 확인해 주세요.",
  clock: "Extended 요청 시각을 확인하지 못했어요. 잠시 뒤 다시 조회해 주세요.",
} as const;
export class ExtendedDexSpotHistoryReadError extends Error {
  constructor(
    readonly code: keyof typeof errors,
    readonly retryAt?: number,
  ) {
    super(errors[code]);
    this.name = "ExtendedDexSpotHistoryReadError";
  }
}
export interface ExtendedDexSpotHistoryDependencies {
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
  throw new ExtendedDexSpotHistoryReadError(code);
};
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new ExtendedDexSpotHistoryReadError("timeout"));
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
  max = EXTENDED_DEX_SPOT_MAX_RECORDS,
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
  /^(?:.*[_-])?(?:apiPrivateKeyPem|api[_-]?key|secret|secret[_-]?key|password|passphrase|signature|authorization|cookie|access[_-]?token|refresh[_-]?token|session[_-]?token|private[_-]?key|access[_-]?key)$/i;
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

function continuation(value: unknown, secrets: readonly string[]) {
  if (value === undefined)
    return { providerCursor: null, providerHasMore: null };
  if (value === null || value === "")
    return { providerCursor: null, providerHasMore: false };
  const cursor = value instanceof ExactNumber ? value.source : value;
  if (
    typeof cursor !== "string" ||
    cursor.length > 1024 ||
    /[\u0000-\u001f\u007f]/.test(cursor) ||
    secrets.some((secret) => secret && cursor.includes(secret))
  )
    return fail("invalid");
  return { providerCursor: cursor, providerHasMore: true };
}
const HOST = "api.starknet.extended.exchange";
function sourceVariant(
  raw: Record<string, unknown>,
  first: string,
  second: string,
) {
  const a = scalar(raw[first]),
    b = scalar(raw[second]);
  if (a !== null && b !== null && a !== b) return fail("invalid");
  return {
    value: a ?? b,
    field: a !== null ? first : b !== null ? second : null,
  };
}
/** Source evidence only. Caller must derive request.ownerId from the authenticated session. */
export async function readExtendedDexSpotHistoryRaw(
  request: unknown,
  dependencies: ExtendedDexSpotHistoryDependencies = {},
): Promise<ExtendedDexSpotHistoryResult> {
  const parsed = extendedDexSpotHistoryRequestSchema.safeParse(request);
  if (!parsed.success) return fail("input");
  const input = parsed.data;
  if (
    dependencies.authenticatedOwnerId !== undefined &&
    dependencies.authenticatedOwnerId !== input.ownerId
  )
    return fail("input");
  const now = dependencies.now ?? Date.now;
  const requestedTime = now();
  const range = extendedDexSpotHistoryTimeRange(input, requestedTime);
  if (!range) return fail("input");
  const requestedAt = new Date(requestedTime).toISOString();
  const cancellation = new AbortController();
  const signal = AbortSignal.any([
    cancellation.signal,
    AbortSignal.timeout(30_000),
    ...(dependencies.signal ? [dependencies.signal] : []),
  ]);
  const secrets = [input.credentials.apiKey];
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
    params: Record<string, string>,
    privateRequest: boolean,
  ): Promise<unknown> {
    if (signal.aborted) return fail("timeout");
    if (
      !(
        (path === "/api/v1/info/markets" && !privateRequest) ||
        (path === "/api/v1/user/trades" && privateRequest)
      )
    )
      return fail("transport");
    if (requestsMade >= 2) return fail("size");
    // Reserve provider weight before sending anything; partial reservations are not refunded.
    for (let unit = 0; unit < 1; unit++) {
      const budget = await bounded(
        dependencies.requestBudget
          ? dependencies.requestBudget("native:extended")
          : checkRateLimit(
              "exchange:native:extended:requests",
              getExchangeRequestRateLimit(),
            ),
        signal,
      );
      if (!budget.ok)
        throw new ExtendedDexSpotHistoryReadError("limit", budget.reset);
    }
    if (requestsMade > 0)
      await bounded(
        new Promise<void>((resolve) => setTimeout(resolve, 250)),
        signal,
      );
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
    let query = new URLSearchParams(params).toString();
    let url = "";
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": "read-only-trade-history/1",
    };
    const init: RequestInit = {
      method: "GET",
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
      if (privateRequest) headers["X-Api-Key"] = input.credentials.apiKey;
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
      if (response.status === 409) {
        void response.body?.cancel().catch(() => undefined);
        return fail("clock");
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        return fail("unavailable");
      }
      const declared = response.headers.get("content-length");
      if (
        declared &&
        (!/^\d+$/.test(declared) ||
          Number(declared) > EXTENDED_DEX_SPOT_MAX_RESULT_BYTES ||
          Number(declared) + totalBytes >
            2 * EXTENDED_DEX_SPOT_MAX_RESULT_BYTES)
      ) {
        void response.body?.cancel().catch(() => undefined);
        return fail("size");
      }
      if (!response.body) return fail("invalid");
      const reader = response.body.getReader(),
        chunks: Uint8Array[] = [];
      let length = 0;
      try {
        for (;;) {
          const { done, value } = await bounded(reader.read(), requestSignal);
          if (done) break;
          length += value.byteLength;
          totalBytes += value.byteLength;
          if (
            length > EXTENDED_DEX_SPOT_MAX_RESULT_BYTES ||
            totalBytes > 2 * EXTENDED_DEX_SPOT_MAX_RESULT_BYTES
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
      query = "";
      url = "";
    }
  }
  try {
    const marketEnvelope = object(
      await read("/api/v1/info/markets", { market: input.nativeMarket }, false),
    );
    if (scalar(marketEnvelope.status)?.toUpperCase() !== "OK")
      return fail("market");
    const markets = array(marketEnvelope.data);
    if (markets.length !== 1) return fail("market");
    const market = markets[0];
    if (
      scalar(market.name) !== input.nativeMarket ||
      scalar(market.type) !== "SPOT"
    )
      return fail("market");
    const baseAsset = scalar(market.assetName),
      quoteAsset = scalar(market.collateralAssetName);
    if (
      !baseAsset ||
      !quoteAsset ||
      `${baseAsset}/${quoteAsset}` !== input.symbol
    )
      return fail("market");
    const marketSource = sourceRow(market, secrets);
    const marketIdentity = {
      nativeMarket: input.nativeMarket,
      baseAsset,
      quoteAsset,
      type: "SPOT",
      rawJson: marketSource.rawJson,
      jsonNumberPaths: marketSource.jsonNumberPaths,
    };
    const envelope = object(
      await read(
        "/api/v1/user/trades",
        { market: input.nativeMarket, type: "trade", limit: "100" },
        true,
      ),
    );
    if (scalar(envelope.status)?.toUpperCase() !== "OK")
      return fail("unavailable");
    const rows = array(envelope.data);
    const paginationSource =
      envelope.pagination === undefined ? {} : object(envelope.pagination);
    sourceRow(paginationSource, secrets);
    const pagination = continuation(paginationSource.cursor, secrets);
    const records: ExtendedDexSpotHistoryRecord[] = [];
    let recordsOutsideRange = 0;
    const seenIds = new Set<string>();
    let sourceAccountId: string | null = null;
    for (const [index, raw] of rows.entries()) {
      if (
        scalar(raw.market) !== input.nativeMarket ||
        scalar(raw.tradeType) !== "TRADE"
      )
        return fail("invalid");
      const accountId = scalar(raw.accountId);
      if (
        !accountId ||
        (sourceAccountId !== null && sourceAccountId !== accountId)
      )
        return fail("invalid");
      sourceAccountId = accountId;
      const id = scalar(raw.id),
        time = timestamp(raw.createdTime);
      const price = sourceVariant(raw, "price", "averagePrice"),
        amount = sourceVariant(raw, "qty", "filledQty");
      if (!id || seenIds.has(id)) return fail("invalid");
      seenIds.add(id);
      if (time > requestedTime) return fail("invalid");
      const source = sourceRow(raw, secrets);
      const row: ExtendedDexSpotHistoryRecord = {
        row: index,
        id,
        orderId: scalar(raw.orderId),
        timestamp: time,
        symbol: input.symbol,
        side: direction(raw.side),
        price: price.value,
        amount: amount.value,
        cost: scalar(raw.value),
        fees:
          raw.fee === undefined
            ? []
            : [{ currency: null, cost: scalar(raw.fee) }],
        sourceAccountId: accountId,
        priceSourceField: price.field as "price" | "averagePrice" | null,
        amountSourceField: amount.field as "qty" | "filledQty" | null,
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
    const result = extendedDexSpotHistoryResultSchema.parse({
      schemaVersion: 1,
      ownerId: input.ownerId,
      exchangeSlug: input.exchangeSlug,
      adapterId: "native:extended",
      adapterVersion: EXTENDED_DEX_SPOT_VERSION,
      credentialFingerprint,
      scope: {
        exchangeSlug: input.exchangeSlug,
        symbol: input.symbol,
        startDate: input.startDate,
        endDate: input.endDate,
        nativeMarket: input.nativeMarket,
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
      constraints: [...EXTENDED_DEX_SPOT_PROVIDERS.extended.constraints],
      recordsReceived: rows.length,
      recordsOutsideRange,
      records,
      pageLimitReached: rows.length === 100,
      ...pagination,
      category: "self-custodial-dex",
      marketIdentity,
      sourceAccountId,
    });
    if (
      new TextEncoder().encode(JSON.stringify(result)).byteLength >
      EXTENDED_DEX_SPOT_MAX_RESULT_BYTES
    )
      return fail("size");
    return result;
  } catch (error) {
    if (error instanceof ExtendedDexSpotHistoryReadError) throw error;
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

    secrets.fill("");
  }
}
