import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  fetchSourceHttps,
  HttpsSourceTransportError,
} from "./https-source-transport.server";
import {
  MERCADO_BITCOIN_SOURCE_PROVIDER as PROVIDER,
  MERCADO_BITCOIN_SOURCE_LIMITS as LIMITS,
  MERCADO_BITCOIN_SOURCE_FIELDS as FIELDS,
  MERCADO_BITCOIN_SOURCE_NUMBER_FIELDS as NUMBER_FIELDS,
  MERCADO_BITCOIN_SOURCE_VERSION,
  mercadoBitcoinSourceHistoryRequestSchema,
  mercadoBitcoinSourceHistoryRecordSchema,
  mercadoBitcoinSourceHistoryResultSchema,
  type MercadoBitcoinSourceHistoryResult,
} from "./mercado-bitcoin-source-history";

const messages = {
  input: "Mercado Bitcoin 거래쌍·계정 ID·읽기 전용 API 키를 확인해 주세요.",
  owner: "로그인 계정이 바뀌었어요. 현재 계정에서 다시 조회해 주세요.",
  credentials: "Mercado Bitcoin API 키의 읽기 권한과 입력값을 확인해 주세요.",
  account_selection:
    "Mercado Bitcoin 계정이 여러 개예요. 조회할 계정 ID를 입력해 주세요.",
  account: "Mercado Bitcoin API 키에 속한 계정 ID를 확인하지 못했어요.",
  invalid:
    "Mercado Bitcoin 주문의 거래쌍·식별자·원문 형식을 확인하지 못했어요.",
  unavailable:
    "Mercado Bitcoin 주문 자료를 받지 못했어요. 잠시 뒤 다시 조회해 주세요.",
  size: "Mercado Bitcoin 응답이 이번 조회 용량이나 주문 100건 한도를 넘었어요.",
  rate: "Mercado Bitcoin 조회 요청이 많았어요. 잠시 뒤 다시 조회해 주세요.",
  timeout: "Mercado Bitcoin 조회 시간이 지났어요. 잠시 뒤 다시 조회해 주세요.",
  aborted: "Mercado Bitcoin 주문 조회를 중단했어요.",
} as const;
export class MercadoBitcoinSourceHistoryReadError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = "MercadoBitcoinSourceHistoryReadError";
  }
}
const fail = (code: keyof typeof messages): never => {
  throw new MercadoBitcoinSourceHistoryReadError(code);
};
export interface MercadoBitcoinSourceHistoryDependencies {
  authenticatedOwnerId: string;
  fetch?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
  requestBudget: (provider: "mercado-bitcoin") => Promise<{ ok: boolean }>;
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

/** Uses the specific generated Authorize operation, despite the contradictory
 * overview exception. No alternate token route, refresh flow or retry is tried.
 * Three bounded requests: token, owned accounts, one recent-order response. */
export async function readMercadoBitcoinSourceHistory(
  raw: unknown,
  deps: MercadoBitcoinSourceHistoryDependencies,
): Promise<MercadoBitcoinSourceHistoryResult> {
  const parsed = mercadoBitcoinSourceHistoryRequestSchema.safeParse(raw);
  if (!parsed.success) return fail("input");
  const q = parsed.data,
    controller = new AbortController(),
    signal = controller.signal;
  const secrets = [q.credentials.apiKey, q.credentials.secret];
  const requests: { headers: Record<string, string>; init: RequestInit }[] = [];
  const cancel = () =>
    controller.abort(new MercadoBitcoinSourceHistoryReadError("aborted"));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let token = "",
    body = "",
    providerBytes = 0,
    requestsMade = 0;
  const rememberSecret = (value: string) => {
    secrets.push(
      value,
      encodeURIComponent(value),
      new URLSearchParams({ v: value }).toString().slice(2),
    );
  };
  rememberSecret(q.credentials.apiKey);
  rememberSecret(q.credentials.secret);
  const containsSecret = (value: string) =>
    secrets.some((s) => s && value.includes(s));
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
      () =>
        controller.abort(new MercadoBitcoinSourceHistoryReadError("timeout")),
      LIMITS.durationMs,
    );
    const active = () => {
      if (signal.aborted) throw signal.reason;
      const time = now();
      if (
        !Number.isSafeInteger(time) ||
        time < started ||
        time - started >= LIMITS.durationMs
      )
        return fail("timeout");
    };
    const send = async (
      url: string,
      byteLimit: number,
      form?: string,
    ): Promise<unknown> => {
      active();
      if (requestsMade >= LIMITS.requests) return fail("size");
      if (!(await bounded(deps.requestBudget("mercado-bitcoin"), signal)).ok)
        return fail("rate");
      active();
      const headers: Record<string, string> = { Accept: "application/json" };
      if (form === undefined) headers.Authorization = `Bearer ${token}`;
      else headers["Content-Type"] = "application/x-www-form-urlencoded";
      const init: RequestInit = {
        method: form === undefined ? "GET" : "POST",
        headers,
        ...(form === undefined ? {} : { body: form }),
        cache: "no-store",
        redirect: "error",
        signal,
      };
      requests.push({ headers, init });
      requestsMade++;
      const pending = (deps.fetch ?? fetchSourceHttps)(url, init);
      void pending.then(
        (r) => {
          if (signal.aborted) void r.body?.cancel().catch(() => undefined);
        },
        () => undefined,
      );
      const response = await bounded(pending, signal);
      const stop = () => {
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
      const declared = response.headers.get("content-length");
      if (
        declared !== null &&
        (!/^\d+$/.test(declared) || Number(declared) > byteLimit)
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
      let received = 0;
      body = "";
      const decoder = new TextDecoder("utf-8", { fatal: true });
      try {
        while (true) {
          const chunk = await bounded(reader.read(), signal);
          active();
          if (chunk.done) break;
          received += chunk.value.byteLength;
          providerBytes += chunk.value.byteLength;
          if (received > byteLimit || providerBytes > LIMITS.providerBytes)
            return fail("size");
          body += decoder.decode(chunk.value, { stream: true });
        }
        body += decoder.decode();
      } finally {
        signal.removeEventListener("abort", stopReader);
        stopReader();
      }
      const data = exactJson(body);
      body = "";
      return data;
    };
    const auth = object(
      await send(
        PROVIDER.origin + PROVIDER.authenticationPath,
        LIMITS.tokenBytes,
        new URLSearchParams({
          grant_type: "client_credentials",
          scope: "global",
          client_id: q.credentials.apiKey,
          client_secret: q.credentials.secret,
        }).toString(),
      ),
    );
    if (
      typeof auth.access_token !== "string" ||
      auth.access_token.length < 1 ||
      auth.access_token.length > 8192 ||
      !/^[\x21-\x7e]+$/.test(auth.access_token) ||
      typeof auth.token_type !== "string" ||
      auth.token_type.toLowerCase() !== "bearer"
    )
      return fail("credentials");
    if (Object.hasOwn(auth, "scope") && auth.scope !== "global")
      return fail("credentials");
    if (
      Object.hasOwn(auth, "expires_in") &&
      (!(auth.expires_in instanceof SourceNumber) ||
        !/^[1-9]\d{0,15}$/.test(auth.expires_in.text) ||
        !Number.isSafeInteger(Number(auth.expires_in.text)))
    )
      return fail("invalid");
    token = auth.access_token;
    auth.access_token = "";
    rememberSecret(token);

    const accountResponse = await send(
      PROVIDER.origin + PROVIDER.accountsPath,
      LIMITS.accountsBytes,
    );
    if (!Array.isArray(accountResponse)) return fail("invalid");
    if (accountResponse.length > LIMITS.accounts) return fail("size");
    const accountSchema =
      mercadoBitcoinSourceHistoryResultSchema.shape.scope.shape
        .accountId;
    const accounts = accountResponse.map((entry) => {
      const account = object(entry);
      if (
        !accountSchema.safeParse(account.id).success ||
        containsSecret(String(account.id))
      )
        return fail("account");
      return account.id as string;
    });
    if (new Set(accounts).size !== accounts.length) return fail("invalid");
    if (accounts.length === 0) return fail("account");
    if (q.accountId === undefined && accounts.length !== 1)
      return fail("account_selection");
    const selectedAccount = q.accountId ?? accounts[0];
    if (!accounts.includes(selectedAccount) || containsSecret(selectedAccount))
      return fail("account");
    const url = new URL(
      `${PROVIDER.origin}/api/v4/accounts/${encodeURIComponent(selectedAccount)}/orders`,
    );
    url.search = new URLSearchParams({
      has_executions: "true",
      symbol: q.symbol,
      size: String(LIMITS.records),
    }).toString();
    const envelope = object(await send(url.toString(), LIMITS.responseBytes));
    if (!Array.isArray(envelope.items)) return fail("invalid");
    if (envelope.items.length > LIMITS.records) return fail("size");
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          q.ownerId,
          "mercado-bitcoin",
          q.credentials.apiKey,
          selectedAccount,
        ]),
      )
      .digest("hex");
    const records = envelope.items.map((entry, row) => {
      const input = object(entry),
        values: Record<string, string | null> = Object.create(null);
      if (Object.keys(input).length > 1000) return fail("size");
      for (const key of FIELDS) {
        if (!Object.hasOwn(input, key)) continue;
        const value = input[key],
          isNumberField = (NUMBER_FIELDS as readonly string[]).includes(key);
        if (
          value !== null &&
          (isNumberField
            ? !(value instanceof SourceNumber)
            : typeof value !== "string")
        )
          return fail("invalid");
        const text = value instanceof SourceNumber ? value.text : value;
        if (
          text !== null &&
          (typeof text !== "string" ||
            text.length > 256 ||
            /[\u0000-\u001f\u007f]/.test(text) ||
            containsSecret(text))
        )
          return fail("invalid");
        values[key] = text as string | null;
      }
      const get = (key: string) => values[key] ?? null;
      const result = mercadoBitcoinSourceHistoryRecordSchema.safeParse({
        row,
        sourceId: `mercado-bitcoin:${fingerprint}:${q.symbol}:order:${get("id")}`,
        sourcePointer: "/items/" + row,
        sourceUnit: "order",
        orderId: get("id"),
        symbol: get("instrument"),
        sideRaw: get("side"),
        side:
          get("side") === "buy" || get("side") === "sell" ? get("side") : null,
        statusRaw: get("status"),
        orderTypeRaw: get("type"),
        orderAmount: get("qty"),
        filledAmount: get("filledQty"),
        limitPrice: get("limitPrice"),
        stopPrice: get("stopPrice"),
        sourceTimeRaw: get("created_at"),
        updatedTimeRaw: get("updated_at"),
        createdAtMicrosecondsRaw: get("created_at_microseconds"),
        updatedAtMicrosecondsRaw: get("updated_at_microseconds"),
        externalId: get("external_id"),
        timestamp: null,
        timeBasis: "raw-utc-order-timestamps",
        fee: null,
        feeCurrency: null,
        rawJson: JSON.stringify(values),
        jsonNumberPaths: NUMBER_FIELDS.filter(
          (key) => input[key] instanceof SourceNumber,
        ).map((key) => "/" + key),
        missingFields: FIELDS.filter((key) => !Object.hasOwn(values, key)),
        omittedFieldCount:
          Object.keys(input).length - Object.keys(values).length,
      });
      if (!result.success) return fail("invalid");
      return result.data;
    });
    active();
    const fetched = now();
    const result = mercadoBitcoinSourceHistoryResultSchema.safeParse({
      schemaVersion: 1,
      adapterVersion: MERCADO_BITCOIN_SOURCE_VERSION,
      adapterId: "native:mercado-bitcoin",
      ownerId: q.ownerId,
      exchangeSlug: "mercado-bitcoin",
      credentialFingerprint: fingerprint,
      scope: {
        exchangeSlug: "mercado-bitcoin",
        symbol: q.symbol,
        accountId: selectedAccount,
        requestedAccountId: q.accountId ?? null,
        hasExecutions: true,
        limit: 100,
      },
      requestedAt: new Date(started).toISOString(),
      fetchedAt: new Date(fetched).toISOString(),
      source: {
        ...PROVIDER,
        method: "GET",
        authenticationBasis: "specific-generated-authorize-operation",
        authenticationCaveat: "overview-excludes-oauth2-token-from-api-v4",
        accountOwnership: "returned-by-authenticated-accounts-endpoint",
        accountSelection:
          q.accountId === undefined
            ? "only-returned-account"
            : "explicit-returned-account",
        accountCount: accounts.length,
        ordering: "most-recent-first",
      },
      sourceUnit: "order",
      status: "single-response",
      coverage: "incomplete",
      dateFilter: "not-applied",
      permissionVerification: "not-verified",
      connectorValidation: "synthetic-only",
      economicValidation: "unverified",
      taxImport: false,
      retention: null,
      pagination: null,
      providerHasMore: null,
      nextPage: null,
      recordLimitReached: records.length === LIMITS.records,
      recordsTruncated: false,
      recordsReceived: records.length,
      requestsMade,
      providerBytes,
      durationMs: fetched - started,
      numberEncoding: "source-number-text-with-json-pointers",
      records,
    });
    if (!result.success) return fail("invalid");
    const serialized = JSON.stringify(result.data);
    if (Buffer.byteLength(serialized, "utf8") > LIMITS.resultBytes)
      return fail("size");
    if (containsSecret(serialized)) return fail("invalid");
    return result.data;
  } catch (error) {
    if (error instanceof MercadoBitcoinSourceHistoryReadError) throw error;
    if (error instanceof HttpsSourceTransportError)
      return fail(
        error.code === "timeout" || error.code === "size"
          ? error.code
          : "unavailable",
      );
    return fail("unavailable");
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort(new MercadoBitcoinSourceHistoryReadError("aborted"));
    deps?.signal?.removeEventListener("abort", cancel);
    q.credentials.apiKey = "";
    q.credentials.secret = "";
    token = "";
    body = "";
    secrets.fill("");
    for (const request of requests) {
      for (const key of Object.keys(request.headers))
        delete request.headers[key];
      if (request.init.body !== undefined) request.init.body = "";
    }
  }
}
