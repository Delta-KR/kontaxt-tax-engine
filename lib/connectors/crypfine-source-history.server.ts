import "server-only";
import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import {
  fetchSourceHttps,
  HttpsSourceTransportError,
} from "./https-source-transport.server";
import {
  CRYPFINE_SOURCE_PROVIDER as PROVIDER,
  CRYPFINE_SOURCE_LIMITS as LIMITS,
  CRYPFINE_SOURCE_FIELDS,
  CRYPFINE_SOURCE_VERSION,
  crypfineSourceHistoryRequestSchema,
  crypfineSourceHistoryRecordSchema,
  crypfineSourceHistoryResultSchema,
  type CrypfineSourceHistoryResult,
} from "./crypfine-source-history";
const messages = {
  input: "CrypFine 거래쌍·이전 주문 기준 ID·읽기 전용 키를 확인해 주세요.",
  owner: "로그인 계정이 바뀌었어요. 현재 계정에서 다시 조회해 주세요.",
  credentials: "CrypFine API 키의 읽기 권한·KYC 상태·IP 설정을 확인해 주세요.",
  invalid: "CrypFine 주문의 거래쌍·순서·원문 식별자를 확인하지 못했어요.",
  unavailable:
    "CrypFine 주문 자료를 받지 못했어요. 잠시 뒤 다시 조회해 주세요.",
  size: "CrypFine 응답이 이번 조회 용량이나 주문 20건 한도를 넘었어요.",
  rate: "CrypFine 조회 요청이 많았어요. 잠시 뒤 다시 조회해 주세요.",
  timeout: "CrypFine 주문 조회 시간이 지났어요. 잠시 뒤 다시 조회해 주세요.",
  aborted: "CrypFine 주문 조회를 중단했어요.",
} as const;
export class CrypfineSourceHistoryReadError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = "CrypfineSourceHistoryReadError";
  }
}
const fail = (code: keyof typeof messages): never => {
  throw new CrypfineSourceHistoryReadError(code);
};
/** The official RequestPath is /api/v1/spot/..., separate from the base
 * endpoint's /backend/exchange/spot prefix. This is specification-based;
 * no alternative prefix is attempted with credentials. */
export function crypfineSourceSignature(
  timestamp: string,
  query: string,
  secret: string,
) {
  return createHmac("sha256", secret)
    .update(timestamp + "GET" + PROVIDER.signedPath + "?" + query, "utf8")
    .digest("hex");
}
export interface CrypfineSourceHistoryDependencies {
  authenticatedOwnerId: string;
  fetch?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
  requestBudget: (provider: "crypfine") => Promise<{ ok: boolean }>;
}
class SourceNumber {
  constructor(readonly text: string) {}
}
function exactJson(body: string): unknown {
  let n = 0;
  try {
    return JSON.parse(
      body,
      (k: string, v: unknown, c?: { source?: string }) => {
        if (
          ++n > 50_000 ||
          ["__proto__", "constructor", "prototype"].includes(k)
        )
          return fail("invalid");
        if (typeof v !== "number") return v;
        if (!c?.source || c.source.length > 256) return fail("invalid");
        return new SourceNumber(c.source);
      },
    );
  } catch {
    return fail("invalid");
  }
}
function object(v: unknown): Record<string, unknown> {
  if (
    !v ||
    typeof v !== "object" ||
    Array.isArray(v) ||
    v instanceof SourceNumber
  )
    return fail("invalid");
  return v as Record<string, unknown>;
}
function bounded<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) {
      void p.catch(() => undefined);
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", abort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", abort);
        reject(e);
      },
    );
  });
}
/** One exact descending order page. Caller may explicitly request an earlier ID. */
export async function readCrypfineSourceHistory(
  raw: unknown,
  deps: CrypfineSourceHistoryDependencies,
): Promise<CrypfineSourceHistoryResult> {
  const parsed = crypfineSourceHistoryRequestSchema.safeParse(raw);
  if (!parsed.success) return fail("input");
  const q = parsed.data,
    controller = new AbortController(),
    signal = controller.signal,
    headers: Record<string, string> = {},
    secrets = [q.credentials.apiKey, q.credentials.secret],
    cancel = () =>
      controller.abort(new CrypfineSourceHistoryReadError("aborted"));
  let timer: ReturnType<typeof setTimeout> | undefined,
    body = "";
  try {
    if (
      !z.string().guid().safeParse(deps?.authenticatedOwnerId).success ||
      deps.authenticatedOwnerId !== q.ownerId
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
      () => controller.abort(new CrypfineSourceHistoryReadError("timeout")),
      LIMITS.durationMs,
    );
    const active = () => {
      if (signal.aborted) throw signal.reason;
      const t = now();
      if (
        !Number.isSafeInteger(t) ||
        t < started ||
        t - started >= LIMITS.durationMs
      )
        return fail("timeout");
    };
    if (!(await bounded(deps.requestBudget("crypfine"), signal)).ok)
      return fail("rate");
    active();
    const query = new URLSearchParams({ instrument_id: q.symbol });
    if (q.nextOrderId !== null) query.set("next_order_id", q.nextOrderId);
    const ms = now(),
      timestamp =
        Math.floor(ms / 1000) + "." + String(ms % 1000).padStart(3, "0"),
      signature = crypfineSourceSignature(
        timestamp,
        query.toString(),
        q.credentials.secret,
      );
    secrets.push(signature);
    Object.assign(headers, {
      Accept: "application/json",
      "Content-Type": "application/json",
      "ACCESS-KEY": q.credentials.apiKey,
      "ACCESS-TIMESTAMP": timestamp,
      "ACCESS-SIGN": signature,
    });
    const url = PROVIDER.origin + PROVIDER.path + "?" + query.toString(),
      pending = (deps.fetch ?? fetchSourceHttps)(url, {
        method: "GET",
        headers,
        cache: "no-store",
        redirect: "error",
        signal,
      });
    void pending.then(
      (r) => {
        if (signal.aborted) void r.body?.cancel().catch(() => undefined);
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
    let providerBytes = 0;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    try {
      while (true) {
        const chunk = await bounded(reader.read(), signal);
        active();
        if (chunk.done) break;
        providerBytes += chunk.value.byteLength;
        if (providerBytes > LIMITS.responseBytes) return fail("size");
        body += decoder.decode(chunk.value, { stream: true });
      }
      body += decoder.decode();
    } finally {
      signal.removeEventListener("abort", stopReader);
      stopReader();
    }
    const envelope = object(exactJson(body));
    if (!(envelope.code instanceof SourceNumber)) return fail("invalid");
    if (envelope.code.text !== "200") return fail("unavailable");
    if (!Array.isArray(envelope.data)) return fail("invalid");
    if (envelope.data.length > LIMITS.records) return fail("size");
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([q.ownerId, "crypfine", q.credentials.apiKey]))
      .digest("hex");
    const records = envelope.data.map((raw, row) => {
      const input = object(raw),
        value: Record<string, string | null> = Object.create(null),
        paths: string[] = [];
      if (Object.keys(input).length > 1000) return fail("size");
      for (const key of CRYPFINE_SOURCE_FIELDS) {
        if (!Object.hasOwn(input, key)) continue;
        const entry = input[key],
          v = entry instanceof SourceNumber ? entry.text : entry;
        if (
          v !== null &&
          (typeof v !== "string" ||
            v.length > 256 ||
            /[\u0000-\u001f\u007f]/.test(v) ||
            secrets.some((s) => s && v.includes(s)))
        )
          return fail("invalid");
        value[key] = v as string | null;
        if (entry instanceof SourceNumber) paths.push("/" + key);
      }
      const get = (k: string) => value[k] ?? null;
      const r = crypfineSourceHistoryRecordSchema.safeParse({
        row,
        sourceId: `crypfine:${fingerprint}:${q.symbol}:order:${get("order_id")}`,
        sourcePointer: "/data/" + row,
        sourceUnit: "order",
        orderId: get("order_id"),
        symbol: get("trade_pair_name"),
        baseSymbol: get("base_asset"),
        quoteSymbol: get("quote_asset"),
        sideRaw: get("direction"),
        side:
          get("direction") === "buy" || get("direction") === "sell"
            ? get("direction")
            : null,
        statusRaw: get("status"),
        orderTypeRaw: get("order_type"),
        orderAmount: get("quantity"),
        orderCost: get("amount"),
        orderPrice: get("price"),
        filledAmount: get("filled_quantity"),
        filledCost: get("filled_amount"),
        averagePrice: get("average_price"),
        fee: get("fee"),
        feeCurrency: null,
        makerFeeRate: get("maker_fee_rate"),
        takerFeeRate: get("taker_fee_rate"),
        sourceTimeRaw: get("order_time"),
        timestamp: null,
        timeBasis: "order-time-not-execution",
        sourceAmountUnits: "unverified",
        rawJson: JSON.stringify(value),
        jsonNumberPaths: paths,
        missingFields: CRYPFINE_SOURCE_FIELDS.filter(
          (k) => !Object.hasOwn(value, k),
        ),
        omittedFieldCount:
          Object.keys(input).length - Object.keys(value).length,
      });
      if (!r.success) return fail("invalid");
      return r.data;
    });
    active();
    const fetched = now(),
      last = records.at(-1)?.orderId,
      nextOrderId =
        records.length === 20 && last && BigInt(last) > 0n
          ? String(BigInt(last) - 1n)
          : null;
    const result = crypfineSourceHistoryResultSchema.safeParse({
      schemaVersion: 1,
      adapterVersion: CRYPFINE_SOURCE_VERSION,
      adapterId: "native:crypfine",
      ownerId: q.ownerId,
      exchangeSlug: "crypfine",
      credentialFingerprint: fingerprint,
      scope: {
        exchangeSlug: "crypfine",
        symbol: q.symbol,
        nextOrderId: q.nextOrderId,
        limit: 20,
      },
      requestedAt: new Date(started).toISOString(),
      fetchedAt: new Date(fetched).toISOString(),
      source: {
        ...PROVIDER,
        method: "GET",
        signatureBasis: "official-request-interface-path",
        accountOwnership: "api-key-authenticated-not-independently-verified",
      },
      sourceUnit: "order",
      status: "single-page",
      coverage: "incomplete",
      dateFilter: "not-applied",
      permissionVerification: "not-verified",
      connectorValidation: "synthetic-only",
      economicValidation: "unverified",
      taxImport: false,
      retention: null,
      providerHasMore: null,
      pageLimitReached: records.length === 20,
      nextOrderId,
      recordsReceived: records.length,
      requestsMade: 1,
      providerBytes,
      durationMs: fetched - started,
      numberEncoding: "source-number-text-with-json-pointers",
      records,
    });
    if (!result.success) return fail("invalid");
    const serialized = JSON.stringify(result.data);
    if (Buffer.byteLength(serialized, "utf8") > LIMITS.resultBytes)
      return fail("size");
    if (secrets.some((s) => s && serialized.includes(s)))
      return fail("invalid");
    return result.data;
  } catch (e) {
    if (e instanceof CrypfineSourceHistoryReadError) throw e;
    if (e instanceof HttpsSourceTransportError)
      return fail(
        e.code === "timeout" || e.code === "size" ? e.code : "unavailable",
      );
    return fail("unavailable");
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort(new CrypfineSourceHistoryReadError("aborted"));
    deps?.signal?.removeEventListener("abort", cancel);
    q.credentials.apiKey = "";
    q.credentials.secret = "";
    secrets.fill("");
    for (const k of Object.keys(headers)) delete headers[k];
    body = "";
  }
}
