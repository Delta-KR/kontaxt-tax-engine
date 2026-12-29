import "server-only";
import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import {
  fetchNdaxSourceHttps,
  HttpsSourceTransportError,
} from "./https-source-transport.server";
import {
  NDAX_SOURCE_PROVIDER as PROVIDER,
  NDAX_SOURCE_LIMITS as LIMITS,
  NDAX_SOURCE_FIELDS,
  NDAX_MARKET_FIELDS,
  ndaxSourceHistoryRequestSchema,
  ndaxSourceHistoryResultSchema,
  ndaxSourceMarketSchema,
  type NdaxSourceHistoryResult,
  type NdaxSourceHistoryRecord,
  type NdaxSourceMarket,
} from "./ndax-source-history";

const messages = {
  input: "NDAX API 사용자 ID·계정 ID·시작 위치와 키·시크릿을 확인해 주세요.",
  owner: "로그인 계정이 바뀌었어요. 현재 계정에서 다시 조회해 주세요.",
  credentials:
    "NDAX API 키의 계정 조회 권한·사용자 ID·계정 ID·IP 설정을 확인해 주세요.",
  invalid:
    "NDAX 체결의 계정·식별자·원문 필드를 확인하지 못했어요. 이번 응답은 반영하지 않았어요.",
  unavailable: "NDAX 계정 체결을 받지 못했어요. 잠시 뒤 다시 조회해 주세요.",
  size: "NDAX 응답이 이번 조회 용량이나 체결 100건 한도를 넘었어요.",
  rate: "NDAX 조회 요청이 많았어요. 잠시 뒤 다시 조회해 주세요.",
  nonce:
    "같은 NDAX 키로 조회가 겹치거나 요청 순서를 확인하지 못했어요. 다른 조회가 끝난 뒤 다시 시도해 주세요.",
  timeout: "NDAX 조회 시간이 지났어요. 잠시 뒤 다시 조회해 주세요.",
  aborted: "NDAX 계정 체결 조회를 중단했어요.",
} as const;
export class NdaxSourceHistoryReadError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = "NdaxSourceHistoryReadError";
  }
}
export interface NdaxSourceHistoryDependencies {
  authenticatedOwnerId: string;
  fetch?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
  requestBudget: (exchange: "ndax") => Promise<{ ok: boolean }>;
}
const fail = (code: keyof typeof messages): never => {
  throw new NdaxSourceHistoryReadError(code);
};
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const nonces = new Map<string, { value: number; inFlight: boolean }>();
function reserveNonce(key: string, now: number) {
  const previous = nonces.get(key);
  if (previous?.inFlight) return fail("nonce");
  if (!previous && nonces.size >= 4096) return fail("rate");
  const value = Math.max(now, (previous?.value ?? 0) + 1);
  if (!Number.isSafeInteger(value) || value > now + 5000) return fail("nonce");
  const state = { value, inFlight: true };
  nonces.set(key, state);
  return state;
}
class SourceNumber {
  constructor(readonly text: string) {}
}
function exactJson(body: string): unknown {
  let nodes = 0;
  try {
    return JSON.parse(
      body,
      (key: string, value: unknown, context?: { source?: string }) => {
        if (
          ++nodes > 50_000 ||
          ["__proto__", "constructor", "prototype"].includes(key)
        )
          return fail("invalid");
        if (typeof value !== "number") return value;
        if (!context?.source || context.source.length > 256)
          return fail("invalid");
        return new SourceNumber(context.source);
      },
    );
  } catch {
    return fail("invalid");
  }
}
function object(raw: unknown): Record<string, unknown> {
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    raw instanceof SourceNumber
  )
    return fail("invalid");
  return raw as Record<string, unknown>;
}
function selected(raw: unknown, fields: readonly string[], secrets: string[]) {
  const input = object(raw),
    out: Record<string, string | boolean | null> = Object.create(null),
    value: Record<string, string | boolean | null> = Object.create(null),
    paths: string[] = [];
  for (const [key, entry] of Object.entries(input)) {
    const name = fields.find(
      (field) => field.toLowerCase() === key.toLowerCase(),
    );
    if (!name) continue;
    if (Object.hasOwn(value, name)) return fail("invalid");
    const item = entry instanceof SourceNumber ? entry.text : entry;
    if (
      item !== null &&
      typeof item !== "boolean" &&
      (typeof item !== "string" ||
        item.length > 256 ||
        /[\u0000-\u001f\u007f]/.test(item))
    )
      return fail("invalid");
    if (
      typeof item === "string" &&
      secrets.some((secret) => secret && item.includes(secret))
    )
      return fail("invalid");
    out[key] = item as string | boolean | null;
    value[name] = out[key];
    if (entry instanceof SourceNumber) paths.push(`/${key}`);
  }
  return {
    value,
    rawJson: JSON.stringify(out),
    jsonNumberPaths: paths,
    missingFields: fields.filter((field) => !Object.hasOwn(value, field)),
    omittedFieldCount: Object.keys(input).length - Object.keys(out).length,
  };
}
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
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

/** AccountReadOnly endpoint; never sign in or request trading permission. */
export async function readNdaxSourceHistory(
  raw: unknown,
  deps: NdaxSourceHistoryDependencies,
): Promise<NdaxSourceHistoryResult> {
  const parsed = ndaxSourceHistoryRequestSchema.safeParse(raw);
  if (!parsed.success) return fail("input");
  const q = parsed.data;
  let secretBytes: Buffer | undefined,
    lease: ReturnType<typeof reserveNonce> | undefined,
    timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController(),
    cancel = () => controller.abort(new NdaxSourceHistoryReadError("aborted"));
  const privateHeaders: Record<string, string> = {},
    secrets = [q.credentials.apiKey, q.credentials.secret];
  try {
    if (
      !z.string().guid().safeParse(deps?.authenticatedOwnerId).success ||
      q.ownerId !== deps.authenticatedOwnerId
    )
      return fail("owner");
    if (deps.signal?.aborted) return fail("aborted");
    deps.signal?.addEventListener("abort", cancel, { once: true });
    const now = deps.now ?? Date.now,
      started = now();
    if (
      !Number.isSafeInteger(started) ||
      started < 1_000_000_000_000 ||
      started > 9_999_999_999_999
    )
      return fail("input");
    timer = setTimeout(
      () => controller.abort(new NdaxSourceHistoryReadError("timeout")),
      LIMITS.durationMs,
    );
    const signal = controller.signal,
      active = () => {
        if (signal.aborted) throw signal.reason;
        const t = now();
        if (
          !Number.isSafeInteger(t) ||
          t < started ||
          t - started >= LIMITS.durationMs
        )
          return fail("timeout");
      };
    let providerBytes = 0,
      requestsMade = 0;
    const fetcher = deps.fetch ?? fetchNdaxSourceHttps;
    async function read(
      path: string,
      query: Record<string, string>,
      headers: Record<string, string>,
    ) {
      active();
      if (!(await bounded(deps.requestBudget("ndax"), signal)).ok)
        return fail("rate");
      active();
      if (++requestsMade > 2) return fail("rate");
      const url = `${PROVIDER.origin}${path}?${new URLSearchParams(query)}`;
      const init: RequestInit = {
        method: "GET",
        headers,
        redirect: "error",
        cache: "no-store",
        signal,
      };
      const pending = fetcher(url, init);
      void pending.then(
        (response) => {
          if (signal.aborted)
            void response.body?.cancel().catch(() => undefined);
        },
        () => undefined,
      );
      const response = await bounded(pending, signal),
        stop = () => {
          void response.body?.cancel().catch(() => undefined);
        };
      try {
        active();
      } catch (e) {
        stop();
        throw e;
      }
      if (
        !response.ok ||
        response.redirected ||
        (response.url && response.url !== url)
      ) {
        stop();
        return fail(
          response.status === 401 || response.status === 403
            ? "credentials"
            : response.status === 429
              ? "rate"
              : "unavailable",
        );
      }
      const length = response.headers.get("content-length");
      if (
        length !== null &&
        (!/^\d+$/.test(length) || Number(length) > LIMITS.responseBytes)
      ) {
        stop();
        return fail("size");
      }
      const reader = response.body?.getReader();
      if (!reader) return fail("invalid");
      const stopReader = () => {
        void reader.cancel().catch(() => undefined);
      };
      signal.addEventListener("abort", stopReader, { once: true });
      let body = "",
        bytes = 0;
      const decoder = new TextDecoder("utf-8", { fatal: true });
      try {
        while (true) {
          const chunk = await bounded(reader.read(), signal);
          active();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          providerBytes += chunk.value.byteLength;
          if (bytes > LIMITS.responseBytes || providerBytes > LIMITS.totalBytes)
            return fail("size");
          body += decoder.decode(chunk.value, { stream: true });
        }
        body += decoder.decode();
        const value = exactJson(body);
        active();
        return value;
      } finally {
        signal.removeEventListener("abort", stopReader);
        stopReader();
        body = "";
      }
    }
    const marketSource = await read(
      PROVIDER.instrumentsPath,
      { OMSId: "1" },
      { Accept: "application/json" },
    );
    if (!Array.isArray(marketSource) || marketSource.length > 500)
      return fail("invalid");
    const markets = new Map<string, NdaxSourceMarket>();
    for (const item of marketSource) {
      const { value, ...source } = selected(item, NDAX_MARKET_FIELDS, []);
      if (value.InstrumentType !== "Standard") continue;
      const market = ndaxSourceMarketSchema.safeParse({
        omsId: value.OMSId,
        instrumentId: value.InstrumentId,
        providerSymbol: value.Symbol,
        symbol: `${value.Product1Symbol}/${value.Product2Symbol}`,
        base: value.Product1Symbol,
        quote: value.Product2Symbol,
        product1: value.Product1,
        product2: value.Product2,
        instrumentType: value.InstrumentType,
        ...source,
      });
      if (!market.success || markets.has(market.data.instrumentId))
        return fail("invalid");
      markets.set(market.data.instrumentId, market.data);
    }
    active();
    lease = reserveNonce(
      sha(JSON.stringify([q.credentials.apiKey, q.credentials.userId])),
      now(),
    );
    secretBytes = Buffer.from(q.credentials.secret, "utf8");
    const nonce = String(lease.value),
      signature = createHmac("sha256", secretBytes)
        .update(nonce + q.credentials.userId + q.credentials.apiKey, "utf8")
        .digest("hex");
    secrets.push(signature);
    Object.assign(privateHeaders, {
      Accept: "application/json",
      Nonce: nonce,
      APIKey: q.credentials.apiKey,
      Signature: signature,
      UserId: q.credentials.userId,
    });
    const data = await read(
      PROVIDER.historyPath,
      {
        OMSId: "1",
        AccountId: q.accountId,
        StartIndex: String(q.startIndex),
        Count: "100",
      },
      privateHeaders,
    );
    if (!Array.isArray(data)) return fail("invalid");
    if (data.length > LIMITS.records) return fail("size");
    const fingerprint = sha(
      JSON.stringify([
        q.ownerId,
        "ndax",
        q.credentials.apiKey,
        q.credentials.userId,
        q.accountId,
      ]),
    );
    const records = data.map((raw, row): NdaxSourceHistoryRecord => {
      const { value, ...source } = selected(raw, NDAX_SOURCE_FIELDS, secrets),
        get = (key: string) => (value[key] ?? null) as string | null;
      const sideRaw = get("side"),
        accountId = get("accountId")!,
        executionId = get("executionId")!,
        instrumentId = get("instrumentId")!;
      return {
        row,
        sourceId: `ndax:${fingerprint}:account:${accountId}:execution:${executionId}`,
        sourcePointer: `/${row}`,
        sourceUnit: "execution",
        omsId: get("omsId") as "1",
        accountId,
        executionId,
        instrumentId,
        tradeId: get("tradeId"),
        orderId: get("orderId"),
        subAccountId: get("subAccountId"),
        clientOrderId: get("clientOrderId"),
        sideRaw,
        side:
          sideRaw === "Buy" || sideRaw === "0"
            ? "buy"
            : sideRaw === "Sell" || sideRaw === "1"
              ? "sell"
              : null,
        amount: get("quantity"),
        remainingAmount: get("remainingQuantity"),
        price: get("price"),
        cost: get("value"),
        fee: get("fee"),
        feeProductId: get("feeProductId"),
        feeCurrency: null,
        sourceTimeRaw: get("tradeTime"),
        tradeTimeMsRaw: get("tradeTimeMS"),
        timestamp: null,
        orderTradeRevision: get("orderTradeRevision"),
        directionRaw: get("direction"),
        isBlockTrade: (value.isBlockTrade ?? null) as boolean | null,
        market: markets.get(instrumentId) ?? null,
        sourceAmountUnits: "unverified",
        timeBasis: "source-fields-unverified",
        ...source,
      };
    });
    active();
    const finished = now();
    const result = ndaxSourceHistoryResultSchema.safeParse({
      schemaVersion: 1,
      adapterVersion: "2026-09-15.1",
      adapterId: "native:ndax",
      exchangeSlug: "ndax",
      ownerId: q.ownerId,
      credentialFingerprint: fingerprint,
      scope: {
        exchangeSlug: "ndax",
        accountId: q.accountId,
        apiUserId: q.credentials.userId,
        startIndex: q.startIndex,
        count: 100,
        omsId: "1",
      },
      requestedAt: new Date(started).toISOString(),
      fetchedAt: new Date(finished).toISOString(),
      source: {
        ...PROVIDER,
        method: "GET",
        accountOwnership: "api-key-authenticated-not-independently-verified",
        nonceCoordination: "single-process-only",
      },
      sourceUnit: "execution",
      status: "single-page",
      coverage: "incomplete",
      dateFilter: "not-applied",
      ordering: "reverse-chronological-provider-index",
      providerHasMore: null,
      pageLimitReached: records.length === 100,
      requiredPermission: "AccountReadOnly",
      permissionVerification: "not-verified",
      connectorValidation: "synthetic-only",
      economicValidation: "unverified",
      taxImport: false,
      retention: null,
      recordsReceived: records.length,
      unmatchedInstruments: records.filter((row) => row.market === null).length,
      requestsMade,
      providerBytes,
      durationMs: finished - started,
      numberEncoding: "source-number-text-with-json-pointers",
      records,
    });
    if (!result.success) return fail("invalid");
    if (
      Buffer.byteLength(JSON.stringify(result.data), "utf8") >
      LIMITS.resultBytes
    )
      return fail("size");
    return result.data;
  } catch (e) {
    if (e instanceof NdaxSourceHistoryReadError) throw e;
    if (e instanceof HttpsSourceTransportError)
      return fail(
        e.code === "timeout" || e.code === "size" ? e.code : "unavailable",
      );
    return fail("unavailable");
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort(new NdaxSourceHistoryReadError("aborted"));
    deps?.signal?.removeEventListener("abort", cancel);
    if (lease) lease.inFlight = false;
    for (const key of Object.keys(privateHeaders)) delete privateHeaders[key];
    secretBytes?.fill(0);
    q.credentials.apiKey = "";
    q.credentials.secret = "";
    q.credentials.userId = "";
    secrets.fill("");
  }
}
