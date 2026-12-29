import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  fetchSourceHttps,
  HttpsSourceTransportError,
} from "./https-source-transport.server";
import {
  DEXTRADE_SOURCE_PROVIDER as PROVIDER,
  DEXTRADE_SOURCE_LIMITS as LIMITS,
  DEXTRADE_SOURCE_FIELDS,
  DEXTRADE_SOURCE_VERSION,
  dextradeSourceHistoryRequestSchema,
  dextradeSourceHistoryRecordSchema,
  dextradeSourceHistoryResultSchema,
  type DextradeSourceHistoryResult,
} from "./dextrade-source-history";
const messages = {
  input:
    "Dex-Trade 거래쌍·페이지·읽기 전용 API 토큰과 비밀 키를 확인해 주세요.",
  owner: "로그인 계정이 바뀌었어요. 현재 계정에서 다시 조회해 주세요.",
  credentials:
    "Dex-Trade API 관리에서 발급한 토큰의 읽기 권한과 IP 설정을 확인해 주세요.",
  invalid: "Dex-Trade 주문의 거래쌍·페이지·원문 식별자를 확인하지 못했어요.",
  unavailable:
    "Dex-Trade 주문 자료를 받지 못했어요. 잠시 뒤 다시 조회해 주세요.",
  size: "Dex-Trade 응답이 이번 조회 용량이나 주문 100건 한도를 넘었어요.",
  rate: "Dex-Trade 조회 요청이 많았어요. 잠시 뒤 다시 조회해 주세요.",
  timeout: "Dex-Trade 주문 조회 시간이 지났어요. 잠시 뒤 다시 조회해 주세요.",
  aborted: "Dex-Trade 주문 조회를 중단했어요.",
} as const;
export class DextradeSourceHistoryReadError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = "DextradeSourceHistoryReadError";
  }
}
const fail = (code: keyof typeof messages): never => {
  throw new DextradeSourceHistoryReadError(code);
};
/** The current header table and history curl use login-token; the overview
 * says X-Auth-Token. Never try both credentials-bearing variants. */
export function dextradeSourceSignature(
  fields: {
    format_number: 1;
    limit: 100;
    page: number;
    pair: string;
    request_id: string;
  },
  secret: string,
) {
  return createHash("sha256")
    .update(
      Object.keys(fields)
        .sort()
        .map((key) => String(fields[key as keyof typeof fields]))
        .join("") + secret,
      "utf8",
    )
    .digest("hex");
}
// In-process monotonicity only. Separate instances/other API clients using the
// same token are outside this guarantee; an API rejection is never retried.
let lastRequestId = 0n;
export function dextradeSourceRequestId(milliseconds: number): string {
  const candidate = BigInt(milliseconds) * 1000n;
  lastRequestId = candidate > lastRequestId ? candidate : lastRequestId + 1n;
  return String(lastRequestId);
}
export interface DextradeSourceHistoryDependencies {
  authenticatedOwnerId: string;
  fetch?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
  requestBudget: (provider: "dex-trade") => Promise<{ ok: boolean }>;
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
/** One explicitly requested order page; no stable ordering or full history claim. */
export async function readDextradeSourceHistory(
  raw: unknown,
  deps: DextradeSourceHistoryDependencies,
): Promise<DextradeSourceHistoryResult> {
  const parsed = dextradeSourceHistoryRequestSchema.safeParse(raw);
  if (!parsed.success) return fail("input");
  const q = parsed.data,
    controller = new AbortController(),
    signal = controller.signal,
    headers: Record<string, string> = {},
    secrets = [q.credentials.apiKey, q.credentials.secret],
    cancel = () =>
      controller.abort(new DextradeSourceHistoryReadError("aborted"));
  let timer: ReturnType<typeof setTimeout> | undefined,
    body = "",
    requestBody = "";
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
      () => controller.abort(new DextradeSourceHistoryReadError("timeout")),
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
    if (!(await bounded(deps.requestBudget("dex-trade"), signal)).ok)
      return fail("rate");
    active();
    const fields = {
      format_number: 1 as const,
      limit: 100 as const,
      page: q.page,
      pair: q.symbol,
      request_id: dextradeSourceRequestId(started),
    };
    const signature = dextradeSourceSignature(fields, q.credentials.secret);
    secrets.push(signature);
    Object.assign(headers, {
      Accept: "application/json",
      "Content-Type": "application/json",
      "login-token": q.credentials.apiKey,
      "x-auth-sign": signature,
    });
    requestBody = JSON.stringify(fields);
    const url = PROVIDER.origin + PROVIDER.path,
      pending = (deps.fetch ?? fetchSourceHttps)(url, {
        method: "POST",
        headers,
        body: requestBody,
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
    if (typeof envelope.status !== "boolean") return fail("invalid");
    if (!envelope.status) return fail("unavailable");
    const data = object(envelope.data);
    if (!Array.isArray(data.list)) return fail("invalid");
    if (data.list.length > LIMITS.records) return fail("size");
    let pagination: { page: number; totalCountPage: number } | null = null;
    if (Object.hasOwn(data, "pagination")) {
      const rawPagination = object(data.pagination);
      const integer = (value: unknown): number => {
        if (
          !(value instanceof SourceNumber) ||
          !/^(?:0|[1-9]\d{0,15})$/.test(value.text) ||
          !Number.isSafeInteger(Number(value.text))
        )
          return fail("invalid");
        return Number(value.text);
      };
      pagination = {
        page: integer(rawPagination.page),
        totalCountPage: integer(rawPagination.totalCountPage),
      };
    }
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([q.ownerId, "dex-trade", q.credentials.apiKey]))
      .digest("hex");
    const records = data.list.map((raw, row) => {
      const input = object(raw),
        value: Record<string, string | null> = Object.create(null),
        paths: string[] = [];
      if (Object.keys(input).length > 1000) return fail("size");
      for (const key of DEXTRADE_SOURCE_FIELDS) {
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
      const record = dextradeSourceHistoryRecordSchema.safeParse({
        row,
        sourceId: `dex-trade:${fingerprint}:${q.symbol}:order:${get("id")}`,
        sourcePointer: "/data/list/" + row,
        sourceUnit: "order",
        orderId: get("id"),
        symbol: get("pair"),
        baseSymbol: get("currency_main_iso3"),
        quoteSymbol: get("currency_second_iso3"),
        sideRaw: get("type"),
        side: get("type") === "0" ? "buy" : get("type") === "1" ? "sell" : null,
        statusRaw: get("status"),
        orderTypeRaw: get("type_trade"),
        orderAmount: get("volume"),
        filledAmount: get("volume_done"),
        orderPrice: get("rate"),
        orderCost: get("price"),
        filledCost: get("price_done"),
        commissionRatePercent: get("commission"),
        fee: null,
        feeCurrency: null,
        sourceTimeRaw: get("time_create"),
        completedTimeRaw: get("time_done"),
        timestamp: null,
        timeBasis: "unverified",
        conversionBasis: "provider-format-number-unverified",
        rawJson: JSON.stringify(value),
        jsonNumberPaths: paths,
        missingFields: DEXTRADE_SOURCE_FIELDS.filter(
          (k) => !Object.hasOwn(value, k),
        ),
        omittedFieldCount:
          Object.keys(input).length - Object.keys(value).length,
      });
      if (!record.success) return fail("invalid");
      return record.data;
    });
    active();
    const fetched = now(),
      providerHasMore =
        pagination === null
          ? null
          : pagination.page < pagination.totalCountPage;
    const result = dextradeSourceHistoryResultSchema.safeParse({
      schemaVersion: 1,
      adapterVersion: DEXTRADE_SOURCE_VERSION,
      adapterId: "native:dex-trade",
      ownerId: q.ownerId,
      exchangeSlug: "dex-trade",
      credentialFingerprint: fingerprint,
      scope: {
        exchangeSlug: "dex-trade",
        symbol: q.symbol,
        page: q.page,
        limit: 100,
        formatNumber: 1,
      },
      requestedAt: new Date(started).toISOString(),
      fetchedAt: new Date(fetched).toISOString(),
      source: {
        ...PROVIDER,
        method: "POST",
        signatureBasis: "sha256-alphabetical-scalar-values-plus-secret",
        authenticationBasis: "header-table-and-history-curl",
        authenticationCaveat:
          "overview-x-auth-token-conflicts-with-login-token",
        nonceBasis: "process-monotonic-milliseconds-times-1000",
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
      pagination,
      providerHasMore,
      nextPage:
        providerHasMore === true && q.page < LIMITS.maxPage ? q.page + 1 : null,
      pageLimitReached: records.length === LIMITS.records,
      recordsTruncated: false,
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
    if (e instanceof DextradeSourceHistoryReadError) throw e;
    if (e instanceof HttpsSourceTransportError)
      return fail(
        e.code === "timeout" || e.code === "size" ? e.code : "unavailable",
      );
    return fail("unavailable");
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort(new DextradeSourceHistoryReadError("aborted"));
    deps?.signal?.removeEventListener("abort", cancel);
    q.credentials.apiKey = "";
    q.credentials.secret = "";
    secrets.fill("");
    for (const k of Object.keys(headers)) delete headers[k];
    body = "";
    requestBody = "";
  }
}
