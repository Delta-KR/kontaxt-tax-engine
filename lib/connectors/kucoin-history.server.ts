import "server-only";
import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import {
  checkRateLimit,
  getExchangeImportRateLimit,
  getExchangeRequestRateLimit,
} from "@/lib/rate-limit";
import { getKucoinOperationRateLimit } from "./kucoin-rate-limit.server";
import {
  KUCOIN_HISTORY_ENDPOINT,
  KUCOIN_HISTORY_SOURCE_VERSION,
  KUCOIN_HISTORY_MAX_RESULT_BYTES,
  kucoinHistoryMarketEvidenceSchema,
  type KucoinHistoryMarketEvidence,
  KUCOIN_HISTORY_MAX_RECORDS,
  KUCOIN_HISTORY_PAGE_SIZE,
  KUCOIN_NUMERIC_FIELDS,
  kucoinHistoryRawSchema,
  kucoinHistoryRequestSchema,
  kucoinHistoryResultSchema,
  kucoinHistorySourceId,
  kucoinHistoryTimeRange,
  kucoinIntegerTextSchema,
  type KucoinHistoryRecord,
  type KucoinHistoryRequest,
  type KucoinHistoryResult,
} from "./kucoin-history";

// Official Classic fills and exact public symbol contracts checked 2026-09-28.
// Mocked-response validation only; no real-account reconciliation.
// https://www.kucoin.com/docs-new/authentication
// https://www.kucoin.com/docs-new/rest/account-info/account-funding/get-apikey-info
// https://www.kucoin.com/docs-new/v2/rest/ua/get-account-mode
// https://www.kucoin.com/docs-new/rest/spot-trading/orders/get-trade-history
// https://www.kucoin.com/docs-new/rest/spot-trading/market-data/get-symbol
// https://github.com/Kucoin/kucoin-universal-sdk/blob/main/spec/rest/api/openapi-spot-order.json
const ORIGIN = "https://api.kucoin.com";
const DEADLINE_MS = 30_000;
const MAX_REQUESTS = 21; // 16 fill pages, one public symbol, four account checks.
const MAX_BODY_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 3 * 1024 * 1024;
type Path =
  | "/api/v1/user/api-key"
  | "/api/ua/v2/account/mode"
  | typeof KUCOIN_HISTORY_ENDPOINT
  | `/api/v2/symbols/${string}`;
const PATHS = new Set<Path>([
  "/api/v1/user/api-key",
  "/api/ua/v2/account/mode",
  KUCOIN_HISTORY_ENDPOINT,
]);
const messages = {
  input: "거래쌍·조회 기간과 API 키 정보를 확인해 주세요.",
  credentials:
    "쿠코인 API 키·시크릿·패스프레이즈·키 버전과 IP 허용 설정을 확인해 주세요.",
  permission:
    "General 권한만 있는 쿠코인 메인 계정 키가 필요해요. 키 버전과 권한을 확인해 주세요.",
  mode: "현재 글로벌 쿠코인의 Classic 메인 계정만 조회할 수 있어요. 계정 모드와 이용 지역을 확인해 주세요.",
  account:
    "조회 중 쿠코인 계정이나 권한이 바뀌었어요. 이전 결과는 그대로 있어요. 설정을 확인해 주세요.",
  invalid: "쿠코인 응답을 확인하지 못했어요. 새 결과는 반영하지 않았어요.",
  range:
    "쿠코인 응답의 거래쌍이나 체결 시각이 요청 범위와 달라 조회를 중단했어요.",
  conflict:
    "체결 ID가 중복되거나 응답이 달라 조회를 중단했어요. 이전 결과는 그대로 있어요.",
  cursor:
    "다음 페이지를 확인하지 못해 조회를 중단했어요. 기간을 좁혀 다시 조회해 주세요.",
  size: "쿠코인 조회 한도를 넘었어요. 한 번에 500건까지 받을 수 있어요. 기간을 좁혀 다시 조회해 주세요.",
  timeout:
    "30초 안에 쿠코인 조회를 끝내지 못했어요. 이전 결과는 그대로 있어요. 기간을 좁혀 다시 조회해 주세요.",
  limit:
    "쿠코인 조회 요청이 많아 잠시 멈췄어요. 대기한 뒤 직접 다시 조회해 주세요.",
  restricted:
    "현재 서버에서 쿠코인 API에 접근할 수 없어요. 이전 결과는 그대로 있어요.",
  unavailable:
    "쿠코인 체결 원자료를 받지 못했어요. 이전 결과는 그대로 있어요. 잠시 후 다시 조회해 주세요.",
} as const;
export class KucoinHistoryReadError extends Error {
  constructor(
    readonly code: keyof typeof messages,
    readonly retryAt?: number,
  ) {
    super(messages[code]);
    this.name = "KucoinHistoryReadError";
  }
}

class JsonNumberToken {
  constructor(readonly text: string) {}
}
/** Node 22's source-aware reviver preserves tokens before any numeric use.
 * Never fall back to the rounded JS value on an older runtime. */
export function parseKucoinLosslessJson(body: string): unknown {
  if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES)
    throw new KucoinHistoryReadError("size");
  const stack: (Set<string> | null)[] = [];
  for (const token of body.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/g)) {
    const value = token[0];
    if (value === "{") stack.push(new Set());
    else if (value === "[") stack.push(null);
    else if (value === "}" || value === "]") stack.pop();
    else if (/^\s*:/.test(body.slice(token.index! + value.length))) {
      const keys = stack.at(-1),
        key = JSON.parse(value) as string;
      if (!keys || keys.has(key)) throw new KucoinHistoryReadError("invalid");
      keys.add(key);
    }
    if (stack.length > 32) throw new KucoinHistoryReadError("invalid");
  }
  let tokens = 0;
  return JSON.parse(
    body,
    (key: string, value: unknown, context?: { source?: string }) => {
      if (
        ++tokens > 200_000 ||
        ["__proto__", "constructor", "prototype"].includes(key)
      )
        throw new KucoinHistoryReadError("invalid");
      if (typeof value !== "number") return value;
      if (!context?.source || context.source.length > 256)
        throw new KucoinHistoryReadError("invalid");
      return new JsonNumberToken(context.source);
    },
  );
}

function exact(value: unknown) {
  return value instanceof JsonNumberToken ? value.text : value;
}
const object = z.record(z.string(), z.unknown());
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new KucoinHistoryReadError("timeout"));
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
function isObject(value: unknown): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof JsonNumberToken)
  );
}
const sensitiveKey =
  /^(?:.*[_-])?(?:api[_-]?key|secret|secret[_-]?key|password|passphrase|signature|authorization|cookie|access[_-]?token|refresh[_-]?token|session[_-]?token|private[_-]?key|access[_-]?key)$/i;
function sourceRow(value: unknown, credentials: readonly string[]) {
  if (!isObject(value)) throw new KucoinHistoryReadError("invalid");
  let nodes = 0;
  const jsonNumberPaths: string[] = [];
  const containsCredential = (text: string) =>
    credentials.some((secret) => secret.length > 0 && text.includes(secret));
  const walk = (item: unknown, pointer: string, depth: number): unknown => {
    if (++nodes > 4096 || depth > 12) throw new KucoinHistoryReadError("size");
    if (item instanceof JsonNumberToken) {
      if (containsCredential(item.text))
        throw new KucoinHistoryReadError("invalid");
      jsonNumberPaths.push(pointer);
      return item.text;
    }
    if (typeof item === "string") {
      if (containsCredential(item)) throw new KucoinHistoryReadError("invalid");
      return item;
    }
    if (Array.isArray(item))
      return item.map((child, index) =>
        walk(child, `${pointer}/${index}`, depth + 1),
      );
    if (isObject(item)) {
      const result: Record<string, unknown> = Object.create(null);
      for (const [key, child] of Object.entries(item)) {
        if (
          key.length > 128 ||
          ["__proto__", "constructor", "prototype"].includes(key) ||
          sensitiveKey.test(key) ||
          containsCredential(key)
        )
          throw new KucoinHistoryReadError("invalid");
        result[key] = walk(
          child,
          `${pointer}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`,
          depth + 1,
        );
      }
      return result;
    }
    if (item === null || typeof item === "boolean") return item;
    throw new KucoinHistoryReadError("invalid");
  };
  const projection = walk(value, "", 0),
    rawJson = JSON.stringify(projection);
  if (
    Buffer.byteLength(rawJson, "utf8") > 65_536 ||
    jsonNumberPaths.length > 2048
  )
    throw new KucoinHistoryReadError("size");
  return { projection, rawJson, jsonNumberPaths };
}

export function parseKucoinRawPage(
  value: unknown,
  accountId: string,
  credentials: readonly string[] = [],
) {
  const page = z
    .object({
      items: z.array(object).max(KUCOIN_HISTORY_PAGE_SIZE),
      lastId: z.unknown(),
    })
    .safeParse(value);
  if (!page.success) throw new KucoinHistoryReadError("invalid");
  const records: KucoinHistoryRecord[] = page.data.items.map((item) => {
    const evidence = sourceRow(item, credentials);
    const selected: Record<string, unknown> = {};
    const jsonNumberFields = KUCOIN_NUMERIC_FIELDS.filter(
      (key) => item[key] instanceof JsonNumberToken,
    );
    for (const key of Object.keys(kucoinHistoryRawSchema.shape)) {
      // Numeric source tokens are accepted only for the three documented integer fields.
      selected[key] = KUCOIN_NUMERIC_FIELDS.some((field) => field === key)
        ? exact(item[key])
        : item[key];
    }
    const raw = kucoinHistoryRawSchema.safeParse(selected);
    if (!raw.success) throw new KucoinHistoryReadError("invalid");
    return {
      raw: raw.data,
      rawJson: evidence.rawJson,
      jsonNumberPaths: evidence.jsonNumberPaths,
      jsonNumberFields,
      sourceId: kucoinHistorySourceId(
        accountId,
        raw.data.symbol,
        raw.data.tradeId,
      ),
    };
  });
  const cursor = kucoinIntegerTextSchema.safeParse(exact(page.data.lastId));
  if (records.length && !cursor.success)
    throw new KucoinHistoryReadError("cursor");
  return { records, cursor: cursor.success ? cursor.data : null };
}

/** Read-only raw evidence. No balances, transfers, key persistence or tax import.
 * No partial response is returned after a failed page, cap or account check. */
export async function readKucoinHistoryRaw(
  request: KucoinHistoryRequest,
): Promise<KucoinHistoryResult> {
  const validated = kucoinHistoryRequestSchema.safeParse(request);
  if (!validated.success) throw new KucoinHistoryReadError("input");
  const input = validated.data;
  const range = kucoinHistoryTimeRange({
    symbol: input.symbol,
    startDate: input.startDate,
    endDate: input.endDate,
  });
  if (!range) throw new KucoinHistoryReadError("input");
  const requestedAt = new Date().toISOString();
  const operation = AbortSignal.timeout(DEADLINE_MS);
  let requests = 0,
    totalBytes = 0;
  async function get(
    path: Path,
    params: Record<string, string> = {},
  ): Promise<unknown> {
    if (operation.aborted) throw new KucoinHistoryReadError("timeout");
    const isPublic = path === `/api/v2/symbols/${input.symbol}`;
    if (
      (!PATHS.has(path) && !isPublic) ||
      (isPublic && Object.keys(params).length) ||
      ++requests > MAX_REQUESTS
    )
      throw new KucoinHistoryReadError("size");
    try {
      const budget = await bounded(
        checkRateLimit(
          "exchange:kucoin:requests",
          getExchangeRequestRateLimit(),
        ),
        operation,
      );
      if (!budget.ok) throw new KucoinHistoryReadError("limit", budget.reset);
      const signal = AbortSignal.any([operation, AbortSignal.timeout(8000)]);
      // Strict alphanumeric/hyphen symbol and decimal parameters have identical
      // encoded/unencoded forms, as required by KuCoin's signature contract.
      const pairs = Object.entries(params).sort(([a], [b]) =>
        a.localeCompare(b),
      );
      if (
        pairs.some(
          ([key, value]) =>
            !/^[A-Za-z]+$/.test(key) || !/^[A-Za-z0-9-]+$/.test(value),
        )
      )
        throw new KucoinHistoryReadError("input");
      const query = pairs.map(([key, value]) => `${key}=${value}`).join("&");
      const endpoint = path + (query ? `?${query}` : "");
      const timestamp = String(Date.now());
      const sign = isPublic
        ? ""
        : createHmac("sha256", input.apiSecret)
            .update(timestamp + "GET" + endpoint)
            .digest("base64");
      const passphrase = isPublic
        ? ""
        : createHmac("sha256", input.apiSecret)
            .update(input.passphrase)
            .digest("base64");
      const response = await bounded(
        fetch(ORIGIN + endpoint, {
          method: "GET",
          cache: "no-store",
          redirect: "error",
          signal,
          headers: isPublic
            ? {}
            : {
                "KC-API-KEY": input.apiKey,
                "KC-API-SIGN": sign,
                "KC-API-TIMESTAMP": timestamp,
                "KC-API-PASSPHRASE": passphrase,
                "KC-API-KEY-VERSION": input.apiVersion,
                "Content-Type": "application/json",
              },
        }),
        signal,
      );
      try {
        if ([429, 418].includes(response.status)) {
          const retry = response.headers.get("retry-after");
          const seconds = retry && /^\d{1,6}$/.test(retry) ? Number(retry) : 60;
          throw new KucoinHistoryReadError(
            "limit",
            Date.now() + Math.max(1, seconds) * 1000,
          );
        }
        if ([403, 451].includes(response.status))
          throw new KucoinHistoryReadError("restricted");
        if (response.status === 401)
          throw new KucoinHistoryReadError("credentials");
        if (!response.ok) throw new KucoinHistoryReadError("unavailable");
        const length = response.headers.get("content-length");
        if (
          length !== null &&
          (!/^\d{1,12}$/.test(length) || Number(length) > MAX_BODY_BYTES)
        )
          throw new KucoinHistoryReadError("size");
        const reader = response.body?.getReader();
        if (!reader) throw new KucoinHistoryReadError("invalid");
        const decoder = new TextDecoder("utf-8", { fatal: true });
        let body = "",
          bytes = 0;
        try {
          while (true) {
            const part = await bounded(reader.read(), signal);
            if (part.done) break;
            bytes += part.value.byteLength;
            totalBytes += part.value.byteLength;
            if (bytes > MAX_BODY_BYTES || totalBytes > MAX_TOTAL_BYTES)
              throw new KucoinHistoryReadError("size");
            body += decoder.decode(part.value, { stream: true });
          }
          body += decoder.decode();
        } finally {
          void reader.cancel().catch(() => undefined);
        }
        let parsed: unknown;
        try {
          parsed = parseKucoinLosslessJson(body);
        } catch {
          throw new KucoinHistoryReadError("invalid");
        }
        const envelope = z
          .object({ code: z.string(), data: z.unknown() })
          .safeParse(parsed);
        if (!envelope.success) throw new KucoinHistoryReadError("invalid");
        // Error messages and envelope metadata are never returned as source evidence.
        if (envelope.data.code === "429000" || envelope.data.code === "110188")
          throw new KucoinHistoryReadError("limit", Date.now() + 60_000);
        if (envelope.data.code !== "200000")
          throw new KucoinHistoryReadError("unavailable");
        return envelope.data.data;
      } finally {
        if (!response.body?.locked)
          void response.body?.cancel().catch(() => undefined);
      }
    } catch (error) {
      if (error instanceof KucoinHistoryReadError) throw error;
      if (
        operation.aborted ||
        (error instanceof Error &&
          ["AbortError", "TimeoutError"].includes(error.name))
      )
        throw new KucoinHistoryReadError("timeout");
      throw new KucoinHistoryReadError("unavailable");
    }
  }
  async function account() {
    const raw = object.safeParse(await get("/api/v1/user/api-key"));
    if (!raw.success) throw new KucoinHistoryReadError("permission");
    if (raw.data.siteType !== "global")
      throw new KucoinHistoryReadError("mode");
    const info = z
      .object({
        uid: kucoinIntegerTextSchema,
        apiVersion: z.enum(["2", "3"]),
        isMaster: z.literal(true),
        permission: z.literal("General"),
      })
      .safeParse({
        ...raw.data,
        uid: exact(raw.data.uid),
        apiVersion: exact(raw.data.apiVersion),
      });
    if (!info.success || info.data.apiVersion !== input.apiVersion)
      throw new KucoinHistoryReadError("permission");
    const mode = z
      .object({ selfAccountMode: z.literal("CLASSIC") })
      .safeParse(await get("/api/ua/v2/account/mode"));
    if (!mode.success) throw new KucoinHistoryReadError("mode");
    return {
      uid: info.data.uid,
      apiVersion: info.data.apiVersion,
      mode: mode.data.selfAccountMode,
    };
  }
  try {
    const globalBudget = await bounded(
      checkRateLimit(
        "exchange:kucoin:operations",
        getKucoinOperationRateLimit(),
      ),
      operation,
    );
    if (!globalBudget.ok)
      throw new KucoinHistoryReadError("limit", globalBudget.reset);
    const before = await account();
    const accountId = createHash("sha256")
      .update(`kontaxt:kucoin:${input.ownerId}:${before.uid}`)
      .digest("hex");
    const uidHash = createHash("sha256")
      .update(`kontaxt:kucoin-budget:${before.uid}`)
      .digest("hex");
    const admission = await bounded(
      checkRateLimit(`kucoin:${uidHash}`, getExchangeImportRateLimit()),
      operation,
    );
    if (!admission.ok)
      throw new KucoinHistoryReadError("limit", admission.reset);
    const records: KucoinHistoryRecord[] = [];
    const identities = new Set<string>(),
      rowIds = new Set<string>(),
      cursors = new Set<string>();
    let resultBytes = 0;
    let cursor: string | null = null,
      pagesRead = 0;
    while (true) {
      // Reserve one public market read and two final account checks; a nonempty last page never implies completion.
      if (requests >= MAX_REQUESTS - 3)
        throw new KucoinHistoryReadError("size");
      const page = parseKucoinRawPage(
        await get(KUCOIN_HISTORY_ENDPOINT, {
          symbol: input.symbol,
          startAt: String(range.startTime),
          endAt: String(range.endTime),
          limit: String(KUCOIN_HISTORY_PAGE_SIZE),
          ...(cursor ? { lastId: cursor } : {}),
        }),
        accountId,
        [input.apiKey, input.apiSecret, input.passphrase],
      );
      pagesRead++;
      if (page.records.length === 0) break;
      if (records.length + page.records.length > KUCOIN_HISTORY_MAX_RECORDS)
        throw new KucoinHistoryReadError("size");
      for (const record of page.records) {
        if (
          record.raw.symbol !== input.symbol ||
          Number(record.raw.createdAt) < range.startTime ||
          Number(record.raw.createdAt) > range.endTime
        )
          throw new KucoinHistoryReadError("range");
        if (identities.has(record.sourceId) || rowIds.has(record.raw.id))
          throw new KucoinHistoryReadError("conflict");
        identities.add(record.sourceId);
        rowIds.add(record.raw.id);
        resultBytes += Buffer.byteLength(JSON.stringify(record), "utf8") + 1;
        if (resultBytes + 8192 > KUCOIN_HISTORY_MAX_RESULT_BYTES)
          throw new KucoinHistoryReadError("size");
        records.push(record);
      }
      if (!page.cursor || cursors.has(page.cursor))
        throw new KucoinHistoryReadError("cursor");
      // Provider orders by order update time; do not assume numeric ID ordering.
      cursors.add(page.cursor);
      cursor = page.cursor;
    }
    let marketEvidence: KucoinHistoryMarketEvidence | null = null;
    try {
      const native = await get(`/api/v2/symbols/${input.symbol}`);
      const evidence = sourceRow(native, [
        input.apiKey,
        input.apiSecret,
        input.passphrase,
      ]);
      if (!isObject(evidence.projection))
        throw new KucoinHistoryReadError("invalid");
      const { symbol, baseCurrency, quoteCurrency } = evidence.projection;
      marketEvidence = kucoinHistoryMarketEvidenceSchema.parse({
        symbol,
        baseCurrency,
        quoteCurrency,
        rawJson: evidence.rawJson,
        jsonNumberPaths: evidence.jsonNumberPaths,
      });
      if (marketEvidence.symbol !== input.symbol)
        throw new KucoinHistoryReadError("invalid");
      if (
        resultBytes +
          Buffer.byteLength(JSON.stringify(marketEvidence), "utf8") +
          8192 >
        KUCOIN_HISTORY_MAX_RESULT_BYTES
      )
        throw new KucoinHistoryReadError("size");
    } catch {
      // Keep private fill evidence on public product outages. Final identity and
      // permission checks must still succeed under the original operation budget.
      marketEvidence = null;
    }
    const after = await account();
    if (JSON.stringify(before) !== JSON.stringify(after))
      throw new KucoinHistoryReadError("account");
    if (operation.aborted) throw new KucoinHistoryReadError("timeout");
    const finalRange = kucoinHistoryTimeRange({
      symbol: input.symbol,
      startDate: input.startDate,
      endDate: input.endDate,
    });
    if (
      !finalRange ||
      finalRange.startTime !== range.startTime ||
      finalRange.endTime !== range.endTime
    )
      throw new KucoinHistoryReadError("range");
    const result = kucoinHistoryResultSchema.parse({
      schemaVersion: 2,
      sourceVersion: KUCOIN_HISTORY_SOURCE_VERSION,
      marketEvidenceStatus: marketEvidence ? "available" : "unavailable",
      marketEvidence,
      ownerId: input.ownerId,
      accountId,
      scope: {
        symbol: input.symbol,
        startDate: input.startDate,
        endDate: input.endDate,
      },
      requestedRange: range,
      requestedAt,
      fetchedAt: new Date().toISOString(),
      source: "KuCoin Classic SPOT",
      endpoint: KUCOIN_HISTORY_ENDPOINT,
      accountMode: "CLASSIC",
      accountRole: "main",
      status: "empty-page-observed",
      coverageBasis: "unverified",
      pagesRead,
      records,
      numberEncoding: "exact-text-with-json-number-fields",
      connectorValidation: "synthetic-only",
    });
    if (
      Buffer.byteLength(JSON.stringify(result), "utf8") >
      KUCOIN_HISTORY_MAX_RESULT_BYTES
    )
      throw new KucoinHistoryReadError("size");
    return result;
  } finally {
    input.apiKey = "";
    input.apiSecret = "";
    input.passphrase = "";
  }
}
