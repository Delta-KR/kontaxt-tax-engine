import "server-only";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  type KeyObject,
} from "node:crypto";
import { checkRateLimit, getExchangeRequestRateLimit } from "@/lib/rate-limit";
import {
  REVOLUTX_SPOT_PROVIDERS,
  REVOLUTX_SPOT_VERSION,
  REVOLUTX_SPOT_MAX_RECORDS,
  REVOLUTX_SPOT_MAX_RESULT_BYTES,
  revolutxSpotHistoryRequestSchema,
  revolutxSpotHistoryResultSchema,
  revolutxSpotHistoryTimeRange,
  type RevolutxSpotHistoryRecord,
  type RevolutxSpotHistoryResult,
} from "./revolutx-spot-history";

const errors = {
  input:
    "Revolut X 거래쌍·조회 기간·API 서명용 Ed25519 PEM 입력을 확인해 주세요.",
  invalid:
    "Revolut X 응답을 확인하지 못했어요. 이번 조회 결과는 반영하지 않았어요.",
  credentials:
    "Revolut X API 키의 읽기 권한·입력값·IP 허용 설정을 확인해 주세요.",
  limit:
    "Revolut X 조회 요청이 많아 잠시 멈췄어요. 잠시 뒤 다시 조회해 주세요.",
  size: "Revolut X 응답이 이번 조회 한도를 넘었어요. 거래내역 파일로 준비해 주세요.",
  timeout:
    "30초 안에 Revolut X 조회를 끝내지 못했어요. 잠시 뒤 다시 조회해 주세요.",
  transport:
    "Revolut X API 주소나 조회 방식을 확인하지 못해 이번 조회를 중단했어요.",
  unavailable:
    "Revolut X 체결 내역을 받지 못했어요. 이번 조회 결과는 반영하지 않았어요.",
  market:
    "Revolut X의 현물 시장과 입력한 거래쌍을 확인하지 못했어요. 시장 코드를 확인해 주세요.",
  clock: "Revolut X 요청 시각을 확인하지 못했어요. 잠시 뒤 다시 조회해 주세요.",
} as const;
export class RevolutxSpotHistoryReadError extends Error {
  constructor(
    readonly code: keyof typeof errors,
    readonly retryAt?: number,
  ) {
    super(errors[code]);
    this.name = "RevolutxSpotHistoryReadError";
  }
}
export interface RevolutxSpotHistoryDependencies {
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
  throw new RevolutxSpotHistoryReadError(code);
};
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new RevolutxSpotHistoryReadError("timeout"));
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
  max = REVOLUTX_SPOT_MAX_RECORDS,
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
const HOST = "revx.revolut.com";
// This key is exclusively an API signer. This reader has no wallet RPC or signing path.
function apiSigner(pem: string): KeyObject {
  try {
    const key = createPrivateKey({ key: pem, format: "pem", type: "pkcs8" });
    if (key.asymmetricKeyType !== "ed25519") return fail("input");
    return key;
  } catch {
    return fail("input");
  }
}
/** Source evidence only. Caller must derive request.ownerId from the authenticated session. */
export async function readRevolutxSpotHistoryRaw(
  request: unknown,
  dependencies: RevolutxSpotHistoryDependencies = {},
): Promise<RevolutxSpotHistoryResult> {
  const parsed = revolutxSpotHistoryRequestSchema.safeParse(request);
  if (!parsed.success) return fail("input");
  const input = parsed.data;
  if (
    dependencies.authenticatedOwnerId !== undefined &&
    dependencies.authenticatedOwnerId !== input.ownerId
  )
    return fail("input");
  const now = dependencies.now ?? Date.now;
  const requestedTime = now();
  const range = revolutxSpotHistoryTimeRange(input, requestedTime);
  if (!range) return fail("input");
  const requestedAt = new Date(requestedTime).toISOString();
  const cancellation = new AbortController();
  const signal = AbortSignal.any([
    cancellation.signal,
    AbortSignal.timeout(30_000),
    ...(dependencies.signal ? [dependencies.signal] : []),
  ]);
  let signer: KeyObject | undefined = apiSigner(
    input.credentials.apiPrivateKeyPem,
  );
  const der = signer.export({ format: "der", type: "pkcs8" });
  const secrets = [
    input.credentials.apiKey,
    input.credentials.apiPrivateKeyPem,
    der.toString("base64"),
    der.subarray(-32).toString("base64"),
    der.subarray(-32).toString("hex"),
  ];
  der.fill(0);
  const credentialFingerprint = sha(
    JSON.stringify({
      owner: input.ownerId,
      exchange: input.exchangeSlug,
      apiKey: input.credentials.apiKey,
      apiSigner: createPublicKey(signer)
        .export({ format: "der", type: "spki" })
        .toString("base64"),
    }),
  );
  const requestBudgetUnits = Math.ceil(
    (range.endTime - range.startTime + 1) / 86_400_000,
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
      !privateRequest ||
      path !== `/api/1.0/trades/private/${input.symbol.replace("/", "-")}`
    )
      return fail("transport");
    if (requestsMade >= 1) return fail("size");
    // Reserve provider weight before sending anything; partial reservations are not refunded.
    for (let unit = 0; unit < requestBudgetUnits; unit++) {
      const budget = await bounded(
        dependencies.requestBudget
          ? dependencies.requestBudget("native:revolutx")
          : checkRateLimit(
              "exchange:native:revolutx:requests",
              getExchangeRequestRateLimit(),
            ),
        signal,
      );
      if (!budget.ok)
        throw new RevolutxSpotHistoryReadError("limit", budget.reset);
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
      if (!signer) return fail("credentials");
      headers["X-Revx-API-Key"] = input.credentials.apiKey;
      headers["X-Revx-Timestamp"] = String(clock);
      headers["X-Revx-Signature"] = sign(
        null,
        Buffer.from(String(clock) + "GET" + path + query, "utf8"),
        signer,
      ).toString("base64");
      secrets.push(headers["X-Revx-Signature"]);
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
        const retry = response.headers.get("Retry-After");
        if (retry && /^\d{1,7}$/.test(retry) && Number(retry) <= 3_600_000)
          throw new RevolutxSpotHistoryReadError(
            "limit",
            clock + Number(retry),
          );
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
          Number(declared) > REVOLUTX_SPOT_MAX_RESULT_BYTES ||
          Number(declared) + totalBytes > 2 * REVOLUTX_SPOT_MAX_RESULT_BYTES)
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
            length > REVOLUTX_SPOT_MAX_RESULT_BYTES ||
            totalBytes > 2 * REVOLUTX_SPOT_MAX_RESULT_BYTES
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
    const envelope = object(
      await read(
        `/api/1.0/trades/private/${input.symbol.replace("/", "-")}`,
        {
          start_date: String(range.startTime),
          end_date: String(range.endTime),
          limit: "100",
        },
        true,
      ),
    );
    const rows = array(envelope.data);
    const metadata = object(envelope.metadata);
    sourceRow(metadata, secrets);
    const generated = timestamp(metadata.timestamp);
    if (generated > requestedTime + 30_000) return fail("invalid");
    const pagination = continuation(metadata.next_cursor, secrets);
    const records: RevolutxSpotHistoryRecord[] = [];
    let recordsOutsideRange = 0;
    const seenIds = new Set<string>();
    const [baseAsset, quoteAsset] = input.symbol.split("/");
    for (const [index, raw] of rows.entries()) {
      if (
        scalar(raw.pc) !== quoteAsset ||
        scalar(raw.qc) !== baseAsset ||
        (raw.aid !== undefined && scalar(raw.aid) !== baseAsset) ||
        scalar(raw.ve) !== "REVX" ||
        scalar(raw.vp) !== "REVX" ||
        scalar(raw.pn) !== "MONE" ||
        scalar(raw.qn) !== "UNIT"
      )
        return fail("invalid");
      const id = scalar(raw.tid),
        time = timestamp(raw.tdt);
      if (!id || seenIds.has(id)) return fail("invalid");
      seenIds.add(id);
      if (time > requestedTime) return fail("invalid");
      const source = sourceRow(raw, secrets);
      const row: RevolutxSpotHistoryRecord = {
        row: index,
        id,
        orderId: scalar(raw.oid),
        timestamp: time,
        symbol: input.symbol,
        side: direction(raw.s),
        price: scalar(raw.p),
        amount: scalar(raw.q),
        cost: null,
        fees: [],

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
    const result = revolutxSpotHistoryResultSchema.parse({
      schemaVersion: 1,
      ownerId: input.ownerId,
      exchangeSlug: input.exchangeSlug,
      adapterId: "native:revolutx",
      adapterVersion: REVOLUTX_SPOT_VERSION,
      credentialFingerprint,
      scope: {
        exchangeSlug: input.exchangeSlug,
        symbol: input.symbol,
        startDate: input.startDate,
        endDate: input.endDate,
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
      constraints: [...REVOLUTX_SPOT_PROVIDERS.revolutx.constraints],
      recordsReceived: rows.length,
      recordsOutsideRange,
      records,
      pageLimitReached: rows.length === 100,
      ...pagination,
      requestBudgetUnits,
    });
    if (
      new TextEncoder().encode(JSON.stringify(result)).byteLength >
      REVOLUTX_SPOT_MAX_RESULT_BYTES
    )
      return fail("size");
    return result;
  } catch (error) {
    if (error instanceof RevolutxSpotHistoryReadError) throw error;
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
    input.credentials.apiPrivateKeyPem = "";
    signer = undefined;
    secrets.fill("");
  }
}
