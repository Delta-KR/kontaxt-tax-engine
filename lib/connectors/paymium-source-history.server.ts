import "server-only";
import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import {
  fetchSourceHttps,
  HttpsSourceTransportError,
} from "./https-source-transport.server";
import {
  PAYMIUM_SOURCE_VERSION,
  PAYMIUM_SOURCE_PROVIDER,
  PAYMIUM_SOURCE_FIELDS,
  PAYMIUM_SOURCE_LIMITS as LIMITS,
  paymiumSourceHistoryRequestSchema,
  paymiumSourceHistoryResultSchema,
  type PaymiumSourceHistoryRecord,
  type PaymiumSourceHistoryResult,
} from "./paymium-source-history";

const errors = {
  input:
    "Paymium API 키·시크릿을 확인해 주세요. 이번 조회에는 거래쌍·날짜·주문 상태를 입력하지 않아요.",
  owner: "로그인 계정이 바뀌었어요. 현재 계정에서 다시 조회해 주세요.",
  credentials:
    "Paymium 계정 승인 상태와 API 키의 activity 읽기 권한을 확인해 주세요.",
  invalid:
    "Paymium 주문의 원문 식별자·주문 유형을 확인하지 못했어요. 이번 응답은 반영하지 않았어요.",
  unavailable: "Paymium 주문을 받지 못했어요. 잠시 뒤 다시 조회해 주세요.",
  rate: "Paymium 조회 한도에 도달했어요. 잠시 뒤 다시 조회해 주세요.",
  nonce:
    "같은 Paymium API 키로 조회가 겹치거나 요청 순서를 확인하지 못했어요. 다른 조회가 끝난 뒤 다시 시도해 주세요.",
  size: "Paymium 응답이 이번 조회 크기나 주문 20건 한도를 넘었어요.",
  timeout: "Paymium 주문 조회 시간이 지났어요. 잠시 뒤 다시 조회해 주세요.",
  aborted: "Paymium 주문 조회를 중단했어요.",
} as const;
export class PaymiumSourceHistoryReadError extends Error {
  constructor(readonly code: keyof typeof errors) {
    super(errors[code]);
    this.name = "PaymiumSourceHistoryReadError";
  }
}
export interface PaymiumSourceHistoryDependencies {
  authenticatedOwnerId: string;
  fetch?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
  requestBudget?: (exchange: "paymium") => Promise<{ ok: boolean }>;
}
const fail = (code: keyof typeof errors): never => {
  throw new PaymiumSourceHistoryReadError(code);
};
const sha = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");
// Only hashes and numeric state are retained. No cross-process/client coordination
// is claimed. Never evict counters: a wall-clock rollback must not reuse a nonce.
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
  let count = 0;
  try {
    return JSON.parse(
      body,
      (key: string, value: unknown, context?: { source?: string }) => {
        if (
          ++count > 50_000 ||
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
function object(value: unknown): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value instanceof SourceNumber
  )
    return fail("invalid");
  return value as Record<string, unknown>;
}
function scalar(value: unknown): string | null {
  if (value === null) return null;
  if (value instanceof SourceNumber) return value.text;
  if (
    typeof value !== "string" ||
    value.length > 256 ||
    /[\u0000-\u001f\u007f]/.test(value)
  )
    return fail("invalid");
  return value;
}

/** One default order page. No query signing, fill expansion or economic normalization. */
export async function readPaymiumSourceHistory(
  rawRequest: unknown,
  deps: PaymiumSourceHistoryDependencies,
): Promise<PaymiumSourceHistoryResult> {
  const parsed = paymiumSourceHistoryRequestSchema.safeParse(rawRequest);
  if (!parsed.success) return fail("input");
  const request = parsed.data;
  let secretBytes: Buffer | undefined;
  let responseBody = "";
  const headers: Record<string, string> = {};
  // A mutable holder is cleared on every exit, including a pending injected fetch.
  const init: RequestInit = {
    method: "GET",
    headers,
    cache: "no-store",
    redirect: "error",
  };
  try {
    if (
      !z.string().guid().safeParse(deps?.authenticatedOwnerId).success ||
      request.ownerId !== deps.authenticatedOwnerId
    )
      return fail("owner");
    const now = deps.now ?? Date.now,
      started = now();
    if (
      !Number.isSafeInteger(started) ||
      started < 1_000_000_000_000 ||
      started > 9_999_999_999_999
    )
      return fail("input");
    const controller = new AbortController();
    const cancel = () =>
      controller.abort(new PaymiumSourceHistoryReadError("aborted"));
    if (deps.signal?.aborted) return fail("aborted");
    deps.signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(
      () => controller.abort(new PaymiumSourceHistoryReadError("timeout")),
      LIMITS.maxDurationMs,
    );
    let abortListener: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      abortListener = () => reject(controller.signal.reason);
      controller.signal.addEventListener("abort", abortListener, {
        once: true,
      });
    });
    const active = () => {
      controller.signal.throwIfAborted();
      const current = now();
      if (
        !Number.isSafeInteger(current) ||
        current < started ||
        current - started >= LIMITS.maxDurationMs
      )
        return fail("timeout");
    };
    try {
      const work = (async () => {
        let lease: ReturnType<typeof reserveNonce> | undefined;
        try {
          if (deps.requestBudget && !(await deps.requestBudget("paymium")).ok)
            return fail("rate");
          active();
          lease = reserveNonce(sha(request.credentials.apiKey), now());
          // No query or body: the official full-URL preimage and CCXT's no-query
          // preimage agree. Do not add pagination/filter query parameters here.
          const url = PAYMIUM_SOURCE_PROVIDER.endpoint;
          const nonce = String(lease.value);
          secretBytes = Buffer.from(request.credentials.secret, "utf8");
          const signature = createHmac("sha256", secretBytes)
            .update(nonce + url, "utf8")
            .digest("hex");
          Object.assign(headers, {
            Accept: "application/json",
            "Content-Type": "application/json",
            "Api-Key": request.credentials.apiKey,
            "Api-Nonce": nonce,
            "Api-Signature": signature,
          });
          init.signal = controller.signal;
          const response = await (deps.fetch ?? fetchSourceHttps)(url, init);
          try {
            active();
          } catch (error) {
            void response.body?.cancel().catch(() => {});
            throw error;
          }
          if (
            !response.ok ||
            response.redirected ||
            (response.url && response.url !== url)
          ) {
            void response.body?.cancel().catch(() => {});
            return fail(
              response.status === 401 || response.status === 403
                ? "credentials"
                : response.status === 429
                  ? "rate"
                  : "unavailable",
            );
          }
          const declared = response.headers.get("content-length");
          if (
            declared !== null &&
            (!/^\d+$/.test(declared) ||
              Number(declared) > LIMITS.maxResponseBytes)
          ) {
            void response.body?.cancel().catch(() => {});
            return fail("size");
          }
          const reader = response.body?.getReader();
          if (!reader) return fail("invalid");
          const stopReader = () => {
            void reader.cancel().catch(() => {});
          };
          controller.signal.addEventListener("abort", stopReader, {
            once: true,
          });
          const decoder = new TextDecoder("utf-8", { fatal: true });
          let providerBytes = 0;
          try {
            while (true) {
              const chunk = await reader.read();
              active();
              if (chunk.done) break;
              providerBytes += chunk.value.byteLength;
              if (providerBytes > LIMITS.maxResponseBytes) return fail("size");
              responseBody += decoder.decode(chunk.value, { stream: true });
            }
            responseBody += decoder.decode();
          } finally {
            controller.signal.removeEventListener("abort", stopReader);
            void reader.cancel().catch(() => {});
          }
          const raw = exactJson(responseBody);
          if (!Array.isArray(raw)) {
            const errors = object(raw).errors;
            if (
              Array.isArray(errors) &&
              errors.some(
                (error) =>
                  typeof error === "string" && /\bnonce\b/i.test(error),
              )
            )
              return fail("nonce");
            return fail("invalid");
          }
          if (raw.length > LIMITS.maxRecords) return fail("size");
          const fingerprint = sha(
            JSON.stringify([
              request.ownerId,
              "paymium",
              request.credentials.apiKey,
            ]),
          );
          const records: PaymiumSourceHistoryRecord[] = raw.map(
            (value, row) => {
              const rawRow = object(value),
                selected: Record<string, string | null> = {},
                jsonNumberPaths: string[] = [];
              if (Object.keys(rawRow).length > 1000) return fail("size");
              for (const [field, value] of Object.entries(rawRow))
                if (
                  (PAYMIUM_SOURCE_FIELDS as readonly string[]).includes(field)
                ) {
                  selected[field] = scalar(value);
                  if (value instanceof SourceNumber)
                    jsonNumberPaths.push(`/${field}`);
                }
              if (Object.keys(selected).length > 128) return fail("size");
              const sensitive = [
                request.credentials.apiKey,
                request.credentials.secret,
                signature,
              ];
              if (
                Object.values(selected).some(
                  (value) =>
                    value !== null &&
                    sensitive.some((secret) => value.includes(secret)),
                )
              )
                return fail("invalid");
              const get = (field: string) => selected[field] ?? null;
              return {
                row,
                sourceId: `paymium:${fingerprint}:order:${get("uuid")?.toLowerCase()}`,
                sourcePointer: `/${row}`,
                sourceUnit: "order",
                uuid: get("uuid")!,
                orderTypeRaw: get("type") as "MarketOrder" | "LimitOrder",
                stateRaw: get("state"),
                currencyRaw: get("currency"),
                sideRaw: get("direction"),
                side:
                  get("direction") === "buy"
                    ? "buy"
                    : get("direction") === "sell"
                      ? "sell"
                      : null,
                orderAmount: get("amount"),
                currencyAmount: get("currency_amount"),
                tradedBtc: get("traded_btc"),
                tradedCurrency: get("traded_currency"),
                btcFee: get("btc_fee"),
                currencyFee: get("currency_fee"),
                orderPrice: get("price"),
                sourceAmountUnits: "unverified",
                executedAmount: null,
                executedCost: null,
                fee: null,
                feeCurrency: null,
                sourceTimeRaw: get("created_at"),
                updatedAtRaw: get("updated_at"),
                timeBasis: "source-order-times",
                timestamp: null,
                normalization: "source-fields-unverified",
                rawJson: JSON.stringify(selected),
                jsonNumberPaths,
                missingFields: PAYMIUM_SOURCE_FIELDS.filter(
                  (field) => !Object.hasOwn(selected, field),
                ),
                omittedFieldCount:
                  Object.keys(rawRow).length - Object.keys(selected).length,
              };
            },
          );
          active();
          const fetched = now();
          const result = paymiumSourceHistoryResultSchema.safeParse({
            schemaVersion: 1,
            adapterVersion: PAYMIUM_SOURCE_VERSION,
            adapterId: "native:paymium",
            ownerId: request.ownerId,
            exchangeSlug: "paymium",
            credentialFingerprint: fingerprint,
            scope: {
              exchangeSlug: "paymium",
              page: 1,
              pageSize: 20,
              pairFilter: "none",
            },
            requestedAt: new Date(started).toISOString(),
            fetchedAt: new Date(fetched).toISOString(),
            source: {
              endpoint: url,
              method: "GET",
              documentation: PAYMIUM_SOURCE_PROVIDER.documentation,
              accountOwnership:
                "api-key-authenticated-not-independently-verified",
              nonceCoordination: "single-process-only",
              query: "none-provider-default-page",
              orderTypes: "market-and-limit-orders",
            },
            status: "single-page",
            sourceUnit: "order",
            coverage: "incomplete",
            dateFilter: "not-applied",
            activeFilter: "not-applied",
            timeBasis: "source-order-times",
            permissionVerification: "not-verified",
            requiredPermission: "activity",
            connectorValidation: "synthetic-only",
            economicValidation: "unverified",
            taxImport: false,
            retention: null,
            providerHasMore: null,
            pageLimitReached: records.length === 20,
            recordsReceived: records.length,
            requestsMade: 1,
            providerBytes,
            durationMs: fetched - started,
            numberEncoding: "source-number-text-with-json-pointers",
            records,
          });
          if (!result.success) return fail("invalid");
          const output = JSON.stringify(result.data);
          if (Buffer.byteLength(output, "utf8") > LIMITS.maxResultBytes)
            return fail("size");
          if (
            [
              request.credentials.apiKey,
              request.credentials.secret,
              signature,
            ].some((secret) => output.includes(secret))
          )
            return fail("invalid");
          return result.data;
        } finally {
          // Keep the lock until underlying work settles, even if the public call
          // already timed out. An injected transport may ignore cancellation.
          if (lease) lease.inFlight = false;
        }
      })();
      return await Promise.race([work, aborted]);
    } finally {
      controller.abort();
      clearTimeout(timer);
      deps.signal?.removeEventListener("abort", cancel);
      if (abortListener)
        controller.signal.removeEventListener("abort", abortListener);
    }
  } catch (error) {
    if (error instanceof PaymiumSourceHistoryReadError) throw error;
    if (
      error instanceof HttpsSourceTransportError &&
      (error.code === "size" || error.code === "timeout")
    )
      return fail(error.code);
    return fail("unavailable");
  } finally {
    secretBytes?.fill(0);
    request.credentials.apiKey = "";
    request.credentials.secret = "";
    for (const field of Object.keys(headers)) delete headers[field];
    init.body = undefined;
    responseBody = "";
  }
}
