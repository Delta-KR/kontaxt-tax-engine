import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import {
  fetchSourceHttps,
  HttpsSourceTransportError,
} from "./https-source-transport.server";
import {
  WEBSEA_SOURCE_PROVIDER as PROVIDER,
  WEBSEA_SOURCE_LIMITS as LIMITS,
  WEBSEA_ORDER_FIELDS,
  WEBSEA_FILL_FIELDS,
  webseaSourceHistoryRequestSchema,
  webseaSourceHistoryResultSchema,
  webseaSourceOrderSchema,
  webseaSourceFillSchema,
  type WebseaSourceHistoryResult,
  type WebseaSourceOrder,
} from "./websea-source-history";
const messages = {
  input: "Websea 거래쌍·API 토큰·시크릿을 확인해 주세요.",
  owner: "로그인 계정이 바뀌었어요. 현재 계정에서 다시 조회해 주세요.",
  credentials: "Websea API 토큰의 조회 권한과 IP 설정을 확인해 주세요.",
  invalid: "Websea 주문·체결의 식별자와 원문을 확인하지 못했어요.",
  unavailable:
    "Websea 주문·체결 자료를 받지 못했어요. 잠시 뒤 다시 조회해 주세요.",
  size: "Websea 응답이 이번 조회 용량이나 건수 한도를 넘었어요.",
  rate: "Websea 조회 요청이 많았어요. 잠시 뒤 다시 조회해 주세요.",
  timeout:
    "Websea 조회 시간이 지났어요. 받은 자료의 조회 범위를 확인해 주세요.",
  aborted: "Websea 조회를 중단했어요.",
  "signature-conflict":
    "이 Websea 키는 공식 서명 예제의 계산 결과가 달라 조회할 수 없어요. 거래소 파일로 가져와 주세요.",
} as const;
export class WebseaSourceHistoryReadError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = "WebseaSourceHistoryReadError";
  }
}
const fail = (code: keyof typeof messages): never => {
  throw new WebseaSourceHistoryReadError(code);
};
/** No request is sent unless both documented ASCII sort algorithms have identical bytes. */
export function webseaSourceSignature(
  token: string,
  secret: string,
  nonce: string,
  query: Record<string, string>,
): string {
  const materials = [
    token,
    secret,
    nonce,
    ...Object.entries(query).map(([k, v]) => `${k}=${v}`),
  ];
  if (materials.some((x) => !/^[\x21-\x7e]+$/.test(x))) return fail("input");
  const sensitive = [...materials].sort().join("");
  const insensitive = [...materials]
    .sort((a, b) =>
      a.toLowerCase() < b.toLowerCase()
        ? -1
        : a.toLowerCase() > b.toLowerCase()
          ? 1
          : 0,
    )
    .join("");
  if (sensitive !== insensitive) return fail("signature-conflict");
  return createHash("sha1").update(sensitive, "utf8").digest("hex");
}
export interface WebseaSourceHistoryDependencies {
  authenticatedOwnerId: string;
  fetch?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
  requestBudget: (provider: "websea") => Promise<{ ok: boolean }>;
  nonceSuffix?: () => string;
}
class SourceNumber {
  constructor(readonly text: string) {}
}
function exactJson(body: string): unknown {
  let count = 0;
  try {
    return JSON.parse(
      body,
      (k: string, v: unknown, c?: { source?: string }) => {
        if (
          ++count > 50_000 ||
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
function obj(raw: unknown): Record<string, unknown> {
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
  const input = obj(raw),
    value: Record<string, string | null> = Object.create(null),
    paths: string[] = [];
  for (const key of fields) {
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
    if (entry instanceof SourceNumber) paths.push(`/${key}`);
  }
  return {
    value,
    rawJson: JSON.stringify(value),
    jsonNumberPaths: paths,
    missingFields: fields.filter((k) => !Object.hasOwn(value, k)),
    omittedFieldCount: Object.keys(input).length - Object.keys(value).length,
  };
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
export async function readWebseaSourceHistory(
  raw: unknown,
  deps: WebseaSourceHistoryDependencies,
): Promise<WebseaSourceHistoryResult> {
  const parsed = webseaSourceHistoryRequestSchema.safeParse(raw);
  if (!parsed.success) return fail("input");
  const q = parsed.data;
  const controller = new AbortController(),
    signal = controller.signal,
    secrets = [q.credentials.apiKey, q.credentials.secret],
    cancel = () =>
      controller.abort(new WebseaSourceHistoryReadError("aborted"));
  let timer: ReturnType<typeof setTimeout> | undefined;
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
      () => controller.abort(new WebseaSourceHistoryReadError("timeout")),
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
    const fetcher = deps.fetch ?? fetchSourceHttps,
      nonceSuffix = deps.nonceSuffix ?? (() => randomBytes(12).toString("hex")),
      usedNonces = new Set<string>();
    let requests = 0,
      providerBytes = 0,
      lastSuccess = started;
    async function read(
      path: typeof PROVIDER.ordersPath | typeof PROVIDER.fillsPath,
      query: Record<string, string>,
    ) {
      active();
      const suffix = nonceSuffix();
      if (!/^[A-Za-z0-9]{5,64}$/.test(suffix)) return fail("input");
      const nonce = `${Math.floor(now() / 1000)}_${suffix}`;
      if (usedNonces.has(nonce)) return fail("input");
      usedNonces.add(nonce);
      const signature = webseaSourceSignature(
        q.credentials.apiKey,
        q.credentials.secret,
        nonce,
        query,
      );
      secrets.push(signature);
      if (!(await bounded(deps.requestBudget("websea"), signal)).ok)
        return fail("rate");
      active();
      if (requests >= LIMITS.requests) return fail("rate");
      const headers: Record<string, string> = {
        Accept: "application/json",
        Token: q.credentials.apiKey,
        Nonce: nonce,
        Signature: signature,
      };
      const url = `${PROVIDER.origin}${path}?${new URLSearchParams(query)}`;
      try {
        requests++;
        const pending = fetcher(url, {
          method: "GET",
          headers,
          redirect: "error",
          cache: "no-store",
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
            if (
              bytes > LIMITS.responseBytes ||
              providerBytes > LIMITS.totalBytes
            )
              return fail("size");
            body += decoder.decode(chunk.value, { stream: true });
          }
          body += decoder.decode();
          const parsed = obj(exactJson(body));
          active();
          if (!(parsed.errno instanceof SourceNumber)) return fail("invalid");
          if (parsed.errno.text !== "0") return fail("unavailable");
          return parsed.result;
        } finally {
          signal.removeEventListener("abort", stopReader);
          stopReader();
          body = "";
        }
      } catch (e) {
        if (e instanceof WebseaSourceHistoryReadError) throw e;
        if (e instanceof HttpsSourceTransportError)
          return fail(
            e.code === "timeout" || e.code === "size" ? e.code : "unavailable",
          );
        return fail("unavailable");
      } finally {
        for (const k of Object.keys(headers)) delete headers[k];
      }
    }
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([q.ownerId, "websea", q.credentials.apiKey]))
      .digest("hex");
    const data = await read(PROVIDER.ordersPath, {
      symbol: q.symbol,
      limit: "100",
    });
    if (!Array.isArray(data)) return fail("invalid");
    if (data.length > 100) return fail("size");
    const records: WebseaSourceOrder[] = data.map((raw, row) => {
      const { value, ...source } = selected(raw, WEBSEA_ORDER_FIELDS, secrets),
        get = (k: string) => value[k] ?? null;
      const r = webseaSourceOrderSchema.safeParse({
        row,
        sourceId: `websea:${fingerprint}:order:${get("order_sn")}`,
        sourcePointer: `/result/${row}`,
        sourceUnit: "order",
        orderId: get("order_id"),
        orderSn: get("order_sn"),
        symbol: get("symbol"),
        sourceTimeRaw: get("ctime"),
        timestamp: null,
        orderTypeRaw: get("type"),
        sideRaw: get("side"),
        side:
          get("side") === "buy" || get("side") === "sell" ? get("side") : null,
        statusRaw: get("status"),
        orderPrice: get("price"),
        orderAmount: get("number"),
        orderCost: get("total_price"),
        filledAmount: get("deal_number"),
        averagePrice: get("deal_price"),
        sourceAmountUnits: "unverified",
        detail: {
          status: "not-requested",
          issue: "scope-limit",
          attempted: false,
          fillsReceived: null,
          fillsTruncated: false,
        },
        fills: null,
        ...source,
      });
      if (!r.success || r.data.symbol !== q.symbol) return fail("invalid");
      return r.data;
    });
    if (
      new Set(records.map((x) => x.orderSn)).size !== records.length ||
      new Set(records.map((x) => x.orderId)).size !== records.length
    )
      return fail("invalid");
    lastSuccess = now();
    for (let i = 0; i < Math.min(records.length, LIMITS.details); i++) {
      const row = records[i],
        before = requests;
      try {
        const detail = obj(
          await read(PROVIDER.fillsPath, { order_sn: row.orderSn }),
        );
        if (detail.order_sn !== row.orderSn || !Array.isArray(detail.trades))
          return fail("invalid");
        if (detail.trades.length > 5000) return fail("size");
        const ids = new Set<string>();
        const fills = detail.trades.map((raw, index) => {
          const { value, ...source } = selected(
              raw,
              WEBSEA_FILL_FIELDS,
              secrets,
            ),
            get = (k: string) => value[k] ?? null;
          // Validate all returned rows, including rows beyond the export limit.
          const fill = webseaSourceFillSchema.safeParse({
            row: Math.min(index, 99),
            sourceId: `${row.sourceId}:trade:${get("id")}`,
            sourcePointer: `/result/trades/${Math.min(index, 99)}`,
            sourceUnit: "execution",
            tradeId: get("id"),
            orderSn: row.orderSn,
            symbol: row.symbol,
            side: row.side,
            attribution: "parent-order",
            sourceTimeRaw: get("ctime"),
            timestamp: null,
            price: get("price"),
            amount: get("number"),
            cost: get("total_price"),
            fee: get("fee"),
            feeCurrency: null,
            sourceAmountUnits: "unverified",
            ...source,
          });
          if (!fill.success || ids.has(fill.data.tradeId))
            return fail("invalid");
          ids.add(fill.data.tradeId);
          return fill.data;
        });
        active();
        const candidate = { ...row, fills: fills.slice(0, 100) };
        const projectedBytes =
          Buffer.byteLength(JSON.stringify(records), "utf8") +
          Buffer.byteLength(JSON.stringify(candidate), "utf8") -
          Buffer.byteLength(JSON.stringify(row), "utf8");
        if (projectedBytes > LIMITS.resultBytes - 100_000) return fail("size");
        row.fills = fills.slice(0, 100);
        row.detail = {
          status: "received",
          issue: null,
          attempted: true,
          fillsReceived: fills.length,
          fillsTruncated: fills.length > 100,
        };
        lastSuccess = now();
      } catch (e) {
        if (e instanceof WebseaSourceHistoryReadError && e.code === "aborted")
          throw e;
        const code =
          e instanceof WebseaSourceHistoryReadError &&
          e.code !== "aborted" &&
          e.code !== "input" &&
          e.code !== "owner"
            ? e.code
            : "invalid";
        row.detail = {
          status: "failed",
          issue: code,
          attempted: requests > before,
          fillsReceived: null,
          fillsTruncated: false,
        };
        for (let j = i + 1; j < Math.min(records.length, LIMITS.details); j++)
          records[j].detail.issue = code;
        break;
      }
    }
    if (deps.signal?.aborted) return fail("aborted");
    const completed = now(),
      coverage = {
        complete: false as const,
        ordersReceived: records.length,
        pageLimitReached: records.length === 100,
        detailsRequested: records.filter((r) => r.detail.attempted).length,
        detailsRead: records.filter((r) => r.detail.status === "received")
          .length,
        detailsFailed: records.filter((r) => r.detail.status === "failed")
          .length,
        detailsNotRequested: records.filter(
          (r) => r.detail.status === "not-requested",
        ).length,
        fillsReceived: records.reduce(
          (n, r) => n + (r.detail.fillsReceived ?? 0),
          0,
        ),
        fillsReturned: records.reduce((n, r) => n + (r.fills?.length ?? 0), 0),
        fillsTruncated: records.some((r) => r.detail.fillsTruncated),
        providerHasMore: null,
      };
    const result = webseaSourceHistoryResultSchema.safeParse({
      schemaVersion: 1,
      adapterId: "native:websea",
      adapterVersion: "2026-09-16.1",
      exchangeSlug: "websea",
      ownerId: q.ownerId,
      credentialFingerprint: fingerprint,
      scope: {
        exchangeSlug: "websea",
        symbol: q.symbol,
        limit: 100,
        detailsLimit: 5,
        fillsLimit: 100,
      },
      requestedAt: new Date(started).toISOString(),
      fetchedAt: new Date(lastSuccess).toISOString(),
      completedAt: new Date(completed).toISOString(),
      timestampBasis: "last-successful-source-response",
      source: {
        ...PROVIDER,
        method: "GET",
        signatureBasis: "ascii-official-preimages-agree",
        accountOwnership: "api-token-authenticated-not-independently-verified",
      },
      sourceUnit: "order",
      status: "single-page",
      dateFilter: "not-applied",
      permissionVerification: "not-verified",
      connectorValidation: "synthetic-only",
      economicValidation: "unverified",
      taxImport: false,
      retention: null,
      numberEncoding: "source-number-text-with-json-pointers",
      coverage,
      requestsMade: requests,
      providerBytes,
      durationMs: completed - started,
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
    if (e instanceof WebseaSourceHistoryReadError) throw e;
    return fail("unavailable");
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort(new WebseaSourceHistoryReadError("aborted"));
    deps?.signal?.removeEventListener("abort", cancel);
    q.credentials.apiKey = "";
    q.credentials.secret = "";
    secrets.fill("");
  }
}
