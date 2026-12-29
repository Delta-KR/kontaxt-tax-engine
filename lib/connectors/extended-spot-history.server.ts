import "server-only";
import { fetchSourceHttps, HttpsSourceTransportError } from "./https-source-transport.server";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { checkRateLimit, getExchangeRequestRateLimit } from "@/lib/rate-limit";
import {
  EXTENDED_SPOT_PROVIDERS,
  EXTENDED_SPOT_VERSION,
  EXTENDED_SPOT_MAX_RECORDS,
  EXTENDED_SPOT_MAX_RESULT_BYTES,
  extendedSpotHistoryRequestSchema,
  extendedSpotHistoryResultSchema,
  extendedSpotHistoryTimeRange,
  type ExtendedSpotExchangeId,
  type ExtendedSpotHistoryRecord,
  type ExtendedSpotHistoryResult,
} from "./extended-spot-history";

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
export class ExtendedSpotHistoryReadError extends Error {
  constructor(
    readonly code: keyof typeof errors,
    readonly retryAt?: number,
  ) {
    super(errors[code]);
    this.name = "ExtendedSpotHistoryReadError";
  }
}
export interface ExtendedSpotHistoryDependencies {
  fetch?: typeof globalThis.fetch;
  requestBudget?: (
    adapterId: string,
  ) => Promise<{ ok: boolean; reset?: number }>;
  now?: () => number;
  nonce?: () => string;
  signal?: AbortSignal;
}
const HOSTS: Record<ExtendedSpotExchangeId, string> = {
  blofin: "openapi.blofin.com",
  mgbx: "open.mgbx.com",
  azbit: "data.azbit.com",
  orangex: "api.orangex.com",
  echobit: "uapi.echobit.com",
  bitunix: "openapi.bitunix.com",
};
const ENDPOINTS: Record<ExtendedSpotExchangeId, readonly string[]> = {
  blofin: ["GET /api/v1/spot/trade/fills-history"],
  mgbx: ["GET /spot/v1/u/trade/order/deal"],
  azbit: ["GET /api/user/deals"],
  orangex: ["POST /api/v1"],
  echobit: ["GET /uapi/spot/v1/order/history/trades"],
  bitunix: [
    "GET /api/spot/v1/common/coin_pair/list",
    "POST /api/spot/v1/order/history/page",
    "POST /api/spot/v1/order/deal/list",
  ],
};
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 6 * 1024 * 1024;
const fail = (code: keyof typeof errors): never => {
  throw new ExtendedSpotHistoryReadError(code);
};
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new ExtendedSpotHistoryReadError("timeout"));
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
  max = EXTENDED_SPOT_MAX_RECORDS,
): Record<string, unknown>[] {
  if (!Array.isArray(value)) return fail("invalid");
  if (value.length > max) return fail("size");
  return value.map(object);
}
function data(value: unknown): unknown {
  const envelope = object(value);
  if (scalar(envelope.code) !== "0") return fail("unavailable");
  return envelope.data;
}
function timestamp(value: unknown, iso = false): number {
  const source = scalar(value);
  if (!source) return fail("invalid");
  const time =
    iso && /^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/.test(source)
      ? Date.parse(source)
      : !iso && /^\d{1,16}$/.test(source)
        ? Number(source)
        : NaN;
  if (!Number.isSafeInteger(time) || time < 0) return fail("invalid");
  return time;
}
function direction(value: unknown, numeric = false): "buy" | "sell" | null {
  const s = scalar(value);
  if (s == null) return null;
  if (numeric) return s === "1" ? "sell" : s === "2" ? "buy" : null;
  return s.toLowerCase() === "buy"
    ? "buy"
    : s.toLowerCase() === "sell"
      ? "sell"
      : null;
}
function fee(cost: unknown, currency: unknown) {
  if (cost === undefined && currency === undefined) return [];
  return [{ cost: scalar(cost), currency: scalar(currency) }];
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
const sha = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");
const hmac = (secret: string, value: string) =>
  createHmac("sha256", secret).update(value, "utf8").digest("hex");
const query = (params: Record<string, string>) =>
  new URLSearchParams(params).toString();

/** Manual evidence only. The caller must supply ownerId from the authenticated
 * server session, never from an untrusted form. No persistence or tax import. */
export async function readExtendedSpotHistoryRaw(
  request: unknown,
  dependencies: ExtendedSpotHistoryDependencies = {},
): Promise<ExtendedSpotHistoryResult> {
  const parsed = extendedSpotHistoryRequestSchema.safeParse(request);
  if (!parsed.success) return fail("input");
  const input = parsed.data;
  const now = dependencies.now ?? Date.now;
  const requestedTime = now();
  const range = extendedSpotHistoryTimeRange(input, requestedTime);
  if (!range) return fail("input");
  const requestedAt = new Date(requestedTime).toISOString();
  const cancellation = new AbortController();
  const operation = AbortSignal.any([
    cancellation.signal,
    AbortSignal.timeout(30_000),
    ...(dependencies.signal ? [dependencies.signal] : []),
  ]);
  const secrets = Object.values(input.credentials).filter(
    (v): v is string => typeof v === "string",
  );
  const credentialFingerprint = sha(
    JSON.stringify({
      owner: input.ownerId,
      exchange: input.exchangeSlug,
      apiKey: input.credentials.apiKey,
    }),
  );
  const [base, quoteAsset] = input.symbol.split("/");
  let requestsMade = 0,
    totalBytes = 0;
  let bearer = "";
  const nonce = () => {
    const value = (
      dependencies.nonce ?? (() => randomUUID().replaceAll("-", ""))
    )();
    if (!/^[a-zA-Z0-9_-]{8,64}$/.test(value)) return fail("input");
    return value;
  };
  async function send(
    path: string,
    method: "GET" | "POST",
    params: Record<string, string> = {},
    payload?: Record<string, unknown>,
    publicOnly = false,
  ): Promise<unknown> {
    if (operation.aborted) return fail("timeout");
    if (!ENDPOINTS[input.exchangeSlug].includes(`${method} ${path}`))
      return fail("transport");
    if (++requestsMade > 8) return fail("size");
    const budget = await bounded(
      dependencies.requestBudget
        ? dependencies.requestBudget(`extended:${input.exchangeSlug}`)
        : checkRateLimit(
            `exchange:extended:${input.exchangeSlug}:requests`,
            getExchangeRequestRateLimit(),
          ),
      operation,
    );
    if (!budget.ok)
      throw new ExtendedSpotHistoryReadError("limit", budget.reset);
    // Bound this operation's burst as well as the shared provider request budget.
    if (requestsMade > 1)
      await bounded(
        new Promise<void>((resolve) => setTimeout(resolve, 200)),
        operation,
      );
    const time = String(now());
    const headers: Record<string, string> = {
      "User-Agent": "read-only-trade-history/1",
      Accept: "application/json",
    };
    let body = payload === undefined ? undefined : JSON.stringify(payload);
    let search = query(params);
    const origin = `https://${HOSTS[input.exchangeSlug]}`;
    if (!publicOnly)
      switch (input.exchangeSlug) {
        case "blofin": {
          const n = nonce();
          const digest = hmac(
            input.credentials.secret,
            path +
              (search ? `?${search}` : "") +
              method +
              time +
              n +
              (body ?? ""),
          );
          Object.assign(headers, {
            "ACCESS-KEY": input.credentials.apiKey,
            "ACCESS-TIMESTAMP": time,
            "ACCESS-NONCE": n,
            "ACCESS-PASSPHRASE": input.credentials.password!,
            "ACCESS-SIGN": Buffer.from(digest, "utf8").toString("base64"),
          });
          break;
        }
        case "mgbx": {
          const sorted = Object.entries(params).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          );
          search = query(Object.fromEntries(sorted));
          const plaintext = sorted.map(([k, v]) => `${k}=${v}`).join("&");
          Object.assign(headers, {
            "X-Access-Key": input.credentials.apiKey,
            "X-Request-Timestamp": time,
            "X-Request-Nonce": nonce(),
            "X-Signature": hmac(
              input.credentials.secret,
              `${plaintext}${plaintext ? "&" : ""}timestamp=${time}`,
            ),
          });
          break;
        }
        case "azbit":
          Object.assign(headers, {
            "API-PublicKey": input.credentials.apiKey,
            "API-Signature": hmac(
              input.credentials.secret,
              input.credentials.apiKey +
                origin +
                path +
                (search ? `?${search}` : "") +
                (body ?? ""),
            ),
          });
          break;
        case "echobit":
          search = query({ ...params, timestamp: time });
          search += `&signature=${hmac(input.credentials.secret, search)}`;
          headers["X-EC-APIKEY"] = input.credentials.apiKey;
          break;
        case "bitunix": {
          const n = nonce();
          const sorted = Object.entries(params)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([k, v]) => `${k}=${v}`)
            .join("");
          Object.assign(headers, {
            "api-key": input.credentials.apiKey,
            nonce: n,
            timestamp: time,
            sign: sha(
              sha(n + time + input.credentials.apiKey + sorted + (body ?? "")) +
                input.credentials.secret,
            ),
          });
          break;
        }
        case "orangex":
          if (
            payload?.method !== "/public/auth" &&
            payload?.method !== "/private/get_user_trades_by_instrument"
          )
            return fail("transport");
          if (payload.method === "/private/get_user_trades_by_instrument") {
            if (!bearer) return fail("credentials");
            headers.Authorization = `Bearer ${bearer}`;
          }
          break;
      }
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const url = origin + path + (search ? `?${search}` : "");
    const signal = AbortSignal.any([operation, AbortSignal.timeout(8_000)]);
    try {
      const response = await bounded(
        (dependencies.fetch ?? (publicOnly ? globalThis.fetch : fetchSourceHttps))(url, {
          method,
          headers,
          body,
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
        (!/^\d+$/.test(lengthHeader) || Number(lengthHeader) > MAX_BODY_BYTES)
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
          if (length > MAX_BODY_BYTES || totalBytes > MAX_TOTAL_BYTES)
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
    } catch (error) {
      if (error instanceof ExtendedSpotHistoryReadError) throw error;
      if (error instanceof HttpsSourceTransportError) return fail(error.code);
      return fail(signal.aborted ? "timeout" : "unavailable");
    } finally {
      // Release owned references; JavaScript does not guarantee memory zeroization.
      for (const key of Object.keys(headers)) headers[key] = "";
      body = undefined;
    }
  }
  type Candidate = {
    raw: Record<string, unknown>;
    context?: Record<string, unknown>;
  };
  try {
    let candidates: Candidate[] = [];
    let nativeSymbol = input.symbol;
    switch (input.exchangeSlug) {
      case "blofin":
        nativeSymbol = `${base}-${quoteAsset}`;
        candidates = array(
          data(
            await send("/api/v1/spot/trade/fills-history", "GET", {
              instType: "SPOT",
              instId: nativeSymbol,
              begin: String(range.startTime),
              end: String(range.endTime),
              limit: "100",
            }),
          ),
        ).map((raw) => ({ raw }));
        break;
      case "mgbx":
        nativeSymbol = `${base}_${quoteAsset}`;
        candidates = array(
          object(
            data(
              await send("/spot/v1/u/trade/order/deal", "GET", {
                symbol: nativeSymbol,
                page: "1",
                size: "100",
              }),
            ),
          ).items,
        ).map((raw) => ({ raw }));
        break;
      case "azbit":
        nativeSymbol = `${base}_${quoteAsset}`;
        candidates = array(
          await send("/api/user/deals", "GET", {
            currencyPairCode: nativeSymbol,
            sinceDate: new Date(range.startTime).toISOString(),
            endDate: new Date(range.endTime).toISOString(),
            pageNumber: "1",
            pageSize: "100",
          }),
        ).map((raw) => ({ raw }));
        break;
      case "echobit":
        nativeSymbol = base + quoteAsset;
        candidates = array(
          data(
            await send("/uapi/spot/v1/order/history/trades", "GET", {
              symbolId: nativeSymbol,
              startTime: String(range.startTime),
              endTime: String(range.endTime),
              pageSize: "100",
              orderSide: "0",
            }),
          ),
        ).map((raw) => ({ raw }));
        break;
      case "orangex": {
        nativeSymbol = `${base}-${quoteAsset}-SPOT`;
        const n = nonce(),
          time = String(now());
        const tokenEnvelope = object(
          await send(
            "/api/v1",
            "POST",
            {},
            {
              jsonrpc: "2.0",
              id: 1,
              method: "/public/auth",
              params: {
                grant_type: "client_signature",
                client_id: input.credentials.apiKey,
                timestamp: time,
                nonce: n,
                signature: hmac(
                  input.credentials.secret,
                  `${input.credentials.apiKey}\n${time}\n${n}\n`,
                ),
                scope: "trade:read account:none wallet:none",
              },
            },
          ),
        );
        if (tokenEnvelope.error !== undefined) return fail("credentials");
        const token = object(tokenEnvelope.result);
        if (token.token_type !== "bearer") return fail("credentials");
        const scopes = scalar(token.scope)?.split(/\s+/) ?? [];
        if (
          !scopes.includes("trade:read") ||
          scopes.some((s) => !/^[a-z_]+:(read|none)$/.test(s))
        )
          return fail("credentials");
        if (
          typeof token.access_token !== "string" ||
          !/^[\x21-\x7e]{8,8192}$/.test(token.access_token)
        )
          return fail("credentials");
        bearer = token.access_token;
        secrets.push(bearer);
        if (typeof token.refresh_token === "string")
          secrets.push(token.refresh_token);
        token.access_token = "";
        token.refresh_token = "";
        const response = object(
          await send(
            "/api/v1",
            "POST",
            {},
            {
              jsonrpc: "2.0",
              id: 2,
              method: "/private/get_user_trades_by_instrument",
              params: {
                instrument_name: nativeSymbol,
                start_timestamp: range.startTime,
                end_timestamp: range.endTime,
                count: 100,
                sorting: "desc",
              },
            },
          ),
        );
        if (response.error !== undefined) return fail("unavailable");
        candidates = array(object(response.result).trades).map((raw) => ({
          raw,
        }));
        break;
      }
      case "bitunix": {
        const markets = array(
          data(
            await send(
              "/api/spot/v1/common/coin_pair/list",
              "GET",
              {},
              undefined,
              true,
            ),
          ),
          10_000,
        );
        const matches = markets.filter(
          (m) => scalar(m.base) === base && scalar(m.quote) === quoteAsset,
        );
        if (
          matches.length !== 1 ||
          typeof matches[0].symbol !== "string" ||
          !/^[a-zA-Z0-9]{2,40}$/.test(matches[0].symbol)
        )
          return fail("invalid");
        nativeSymbol = matches[0].symbol;
        const orders = array(
          object(
            data(
              await send(
                "/api/spot/v1/order/history/page",
                "POST",
                {},
                { symbol: nativeSymbol, page: 1, pageSize: 5 },
              ),
            ),
          ).data,
          5,
        );
        for (const order of orders) {
          const orderId = scalar(order.orderId);
          if (!orderId || scalar(order.symbol) !== nativeSymbol)
            return fail("invalid");
          // The official field table calls data an object, while the endpoint is
          // named a list. Preserve either documented row or explicit row array.
          const fillData = data(
            await send(
              "/api/spot/v1/order/deal/list",
              "POST",
              {},
              { orderId, symbol: nativeSymbol },
            ),
          );
          const fills = Array.isArray(fillData)
            ? array(fillData)
            : [object(fillData)];
          if (candidates.length + fills.length > EXTENDED_SPOT_MAX_RECORDS)
            return fail("size");
          candidates.push(...fills.map((raw) => ({ raw, context: order })));
        }
        break;
      }
    }
    const records: ExtendedSpotHistoryRecord[] = [];
    let recordsOutsideRange = 0;
    for (const [index, { raw, context }] of candidates.entries()) {
      let id: unknown,
        orderId: unknown,
        time: number,
        side: "buy" | "sell" | null;
      let price: unknown,
        amount: unknown,
        fees: ExtendedSpotHistoryRecord["fees"];
      switch (input.exchangeSlug) {
        case "blofin":
          if (scalar(raw.instId) !== nativeSymbol) return fail("invalid");
          id = raw.tradeId;
          orderId = raw.orderId;
          time = timestamp(raw.ts);
          side = direction(raw.side);
          price = raw.fillPrice;
          amount = raw.fillSize;
          fees = fee(
            raw.fee,
            ["base_currency", "quote_currency"].includes(
              scalar(raw.feeCurrency) ?? "",
            )
              ? null
              : raw.feeCurrency,
          );
          break;
        case "mgbx":
          if (scalar(raw.symbol) !== nativeSymbol) return fail("invalid");
          id = raw.execId;
          orderId = raw.orderId;
          time = timestamp(raw.timestamp);
          side = direction(raw.orderSide);
          price = raw.price;
          amount = raw.quantity;
          fees = fee(raw.fee, raw.feeCoin);
          break;
        case "azbit":
          if (
            scalar(raw.currencyPairCode) !== nativeSymbol ||
            (typeof raw.isBuy !== "boolean" && raw.isBuy != null)
          )
            return fail("invalid");
          if (
            raw.isUserBuyer != null &&
            raw.isBuy != null &&
            raw.isUserBuyer !== raw.isBuy
          )
            return fail("invalid");
          id = raw.id;
          orderId = raw.orderId;
          time = timestamp(raw.dealDateUtc, true);
          side = raw.isBuy == null ? null : raw.isBuy ? "buy" : "sell";
          price = raw.price;
          amount = raw.volume;
          fees = fee(raw.commissionAmount, raw.commissionCurrencyCode);
          break;
        case "echobit":
          if (
            scalar(raw.symbolId) !== nativeSymbol ||
            scalar(raw.basicTokenId) !== base ||
            scalar(raw.pricingTokenId) !== quoteAsset
          )
            return fail("invalid");
          if (
            raw.costCoinId != null &&
            raw.costTokenId != null &&
            scalar(raw.costCoinId) !== scalar(raw.costTokenId)
          )
            return fail("invalid");
          id = raw.tradeId;
          orderId = raw.orderId;
          time = timestamp(raw.time);
          side =
            scalar(raw.side) === "1"
              ? "buy"
              : scalar(raw.side) === "2"
                ? "sell"
                : null;
          price = raw.tradePrice;
          amount = raw.tradeQuantity;
          fees = fee(raw.cost, raw.costTokenId ?? raw.costCoinId);
          break;
        case "orangex":
          if (scalar(raw.instrument_name) !== nativeSymbol)
            return fail("invalid");
          id = raw.trade_id;
          orderId = raw.order_id;
          time = timestamp(raw.timestamp);
          side = direction(raw.direction);
          price = raw.price;
          amount = raw.amount;
          fees = fee(raw.fee, raw.fee_coin_type);
          break;
        case "bitunix":
          if (
            (raw.orderId != null &&
              scalar(raw.orderId) !== scalar(context?.orderId)) ||
            (raw.symbol != null && scalar(raw.symbol) !== nativeSymbol)
          )
            return fail("invalid");
          id = raw.id;
          orderId = context?.orderId;
          time = timestamp(raw.ctime, true);
          side = direction(context?.side, true);
          price = raw.price;
          amount = raw.volume;
          fees = fee(raw.fee, raw.feeCoin);
          break;
      }
      if (time < range.startTime || time > range.endTime) {
        recordsOutsideRange++;
        continue;
      }
      records.push({
        row: index,
        id: scalar(id),
        orderId: scalar(orderId),
        timestamp: time,
        symbol: input.symbol,
        side,
        price: scalar(price),
        amount: scalar(amount),
        cost: null,
        fees,
        normalization: "source-fields-unverified",
        ...sourceRow(context ? { order: context, fill: raw } : raw, secrets),
      });
    }
    const result = extendedSpotHistoryResultSchema.parse({
      schemaVersion: 1,
      ownerId: input.ownerId,
      exchangeSlug: input.exchangeSlug,
      adapterId: `extended:${input.exchangeSlug}`,
      adapterVersion: EXTENDED_SPOT_VERSION,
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
      requestsMade,
      constraints: [...EXTENDED_SPOT_PROVIDERS[input.exchangeSlug].constraints],
      recordsReceived: candidates.length,
      recordsOutsideRange,
      records,
    });
    const serialized = JSON.stringify(result);
    if (secrets.some((secret) => secret && serialized.includes(secret)))
      return fail("invalid");
    if (Buffer.byteLength(serialized, "utf8") > EXTENDED_SPOT_MAX_RESULT_BYTES)
      return fail("size");
    return result;
  } catch (error) {
    if (error instanceof ExtendedSpotHistoryReadError) throw error;
    return fail(operation.aborted ? "timeout" : "unavailable");
  } finally {
    cancellation.abort();
    input.credentials.apiKey = "";
    input.credentials.secret = "";
    input.credentials.password = "";
    bearer = "";
    secrets.fill("");
  }
}
