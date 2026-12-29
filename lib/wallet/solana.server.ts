import "server-only";
import { createHash } from "node:crypto";
import { checkRateLimit, getWalletRequestRateLimit } from "@/lib/rate-limit";
import {
  SOLANA_MAINNET_GENESIS,
  SOLANA_RPC_URL,
  SOLANA_SOURCE_LIMITS,
  isSolanaBase58Bytes,
  solanaWalletRequestSchema,
  solanaWalletResultSchema,
  type SolanaWalletIssueCode,
  type SolanaWalletResult,
  type SolanaWalletTransaction,
} from "./solana";
import {
  SOLANA_DEX_PROGRAMS,
  SOLANA_PROGRAMS_VERSION,
  SOLANA_TOKEN_PROGRAMS,
} from "./solana-programs";

const messages: Record<SolanaWalletIssueCode, string> = {
  input: "로그인 계정과 Solana 공개 주소를 확인해 주세요.",
  "invalid-response": "Solana 응답의 주소나 기록 형식을 확인하지 못했어요.",
  unavailable: "Solana 공개 조회 제공처에 연결하지 못했어요.",
  "rate-limited": "Solana 조회 요청이 많아요. 잠시 뒤 다시 시도해 주세요.",
  timeout: "Solana 조회 시간 한도를 넘었어요. 잠시 뒤 다시 시도해 주세요.",
  "response-limit": "Solana 응답이 이번 조회 크기 한도를 넘었어요.",
  "request-limit": "Solana 외부 요청이 이번 조회 한도에 도달했어요.",
  "network-mismatch": "Solana 메인넷 연결을 확인하지 못해 조회를 멈췄어요.",
  "unsupported-version": "이번 Solana 트랜잭션 버전은 아직 읽을 수 없어요.",
  "record-limit": "이번 조회 건수 한도 밖의 Solana 기록이 있어요.",
  "transaction-unavailable":
    "공개 제공처에서 일부 Solana 트랜잭션 원본을 받지 못했어요.",
};
export class SolanaWalletReadError extends Error {
  constructor(readonly code: SolanaWalletIssueCode) {
    super(messages[code]);
    this.name = "SolanaWalletReadError";
  }
}
export interface SolanaWalletDependencies {
  fetch?: typeof globalThis.fetch;
  requestBudget?: () => Promise<{ ok: boolean }>;
  now?: () => number;
  signal?: AbortSignal;
}
const fail = (code: SolanaWalletIssueCode): never => {
  throw new SolanaWalletReadError(code);
};
const invalid = (): never => fail("invalid-response");
class ExactNumber {
  constructor(readonly source: string) {}
}
function parseExact(text: string): unknown {
  let nodes = 0;
  try {
    return JSON.parse(
      text,
      (key: string, value: unknown, context?: { source?: string }) => {
        if (
          ++nodes > 100_000 ||
          ["__proto__", "prototype", "constructor"].includes(key)
        )
          return invalid();
        if (typeof value !== "number") return value;
        if (!context?.source || context.source.length > 128) return invalid();
        return new ExactNumber(context.source);
      },
    );
  } catch {
    return invalid();
  }
}
function object(value: unknown): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value instanceof ExactNumber
  )
    return invalid();
  return value as Record<string, unknown>;
}
function array(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value)) return invalid();
  if (value.length > max) return fail("response-limit");
  return value;
}
function integer(value: unknown, signed = false): string {
  const s = value instanceof ExactNumber ? value.source : value;
  if (
    typeof s !== "string" ||
    !(signed ? /^-?(0|[1-9]\d{0,18})$/ : /^(0|[1-9]\d{0,19})$/).test(s)
  )
    return invalid();
  const n = BigInt(s);
  if (
    signed
      ? n < -9223372036854775808n || n > 9223372036854775807n
      : n > 18446744073709551615n
  )
    return invalid();
  return s;
}
function small(value: unknown, max: number): number {
  const s = integer(value);
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n > max) return invalid();
  return n;
}
function address(value: unknown): string {
  return isSolanaBase58Bytes(value, 32) ? value : invalid();
}
function signature(value: unknown): string {
  return isSolanaBase58Bytes(value, 64) ? value : invalid();
}
function blockTime(value: unknown): string | null {
  return value === null ? null : integer(value, true);
}
function source(value: unknown, maxBytes: number) {
  let nodes = 0;
  const jsonNumberPaths: string[] = [];
  const walk = (item: unknown, pointer: string, depth: number): unknown => {
    if (++nodes > 12_000 || depth > 24 || pointer.length > 512)
      return fail("response-limit");
    if (item instanceof ExactNumber) {
      jsonNumberPaths.push(pointer);
      return item.source;
    }
    if (item === null || typeof item === "boolean") return item;
    if (typeof item === "string") {
      if (item.length > 64_000) return fail("response-limit");
      return item;
    }
    if (Array.isArray(item))
      return item.map((v, i) => walk(v, `${pointer}/${i}`, depth + 1));
    const obj = object(item);
    return Object.fromEntries(
      Object.entries(obj).map(([key, v]) => [
        key,
        walk(
          v,
          `${pointer}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`,
          depth + 1,
        ),
      ]),
    );
  };
  const row = { rawJson: JSON.stringify(walk(value, "", 0)), jsonNumberPaths };
  if (Buffer.byteLength(JSON.stringify(row), "utf8") > maxBytes)
    return fail("response-limit");
  return row;
}
function errorState(value: unknown): "success" | "failed" {
  if (value === null) return "success";
  if (
    typeof value === "string" ||
    (value &&
      typeof value === "object" &&
      !(value instanceof ExactNumber) &&
      !Array.isArray(value))
  )
    return "failed";
  return invalid();
}
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new SolanaWalletReadError("timeout"));
    if (signal.aborted) {
      void promise.catch(() => undefined);
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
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

function tokenAccount(
  value: unknown,
  owner: string,
  programId: (typeof SOLANA_TOKEN_PROGRAMS)[number],
  slot: string,
): SolanaWalletResult["tokenAccounts"][number] {
  const row = object(value),
    account = object(row.account),
    data = object(account.data),
    parsed = object(data.parsed),
    info = object(parsed.info),
    amount = object(info.tokenAmount);
  if (
    account.owner !== programId ||
    info.owner !== owner ||
    parsed.type !== "account" ||
    account.executable !== false
  )
    return invalid();
  const state = info.state;
  if (
    state !== undefined &&
    !["initialized", "frozen", "uninitialized"].includes(String(state))
  )
    return invalid();
  return {
    tokenAccount: address(row.pubkey),
    owner,
    programId,
    mint: address(info.mint),
    amount: integer(amount.amount),
    decimals: small(amount.decimals, 255),
    slot,
    state: (state ?? null) as "initialized" | "frozen" | "uninitialized" | null,
    symbol: null,
    name: null,
    valuation: null,
    ...source(row, SOLANA_SOURCE_LIMITS.rawTokenAccountBytes),
  };
}

function transaction(
  value: unknown,
  wallet: string,
  expected: SolanaWalletResult["signatures"][number],
): SolanaWalletTransaction {
  const row = object(value),
    tx = object(row.transaction),
    message = object(tx.message);
  const signatures = array(tx.signatures, 64).map(signature);
  if (signatures[0] !== expected.signature) return invalid();
  const slot = integer(row.slot),
    time = blockTime(row.blockTime);
  if (
    slot !== expected.slot ||
    (time !== null &&
      expected.blockTime !== null &&
      time !== expected.blockTime)
  )
    return invalid();
  let version: SolanaWalletTransaction["version"] = null;
  if (row.version === "legacy") version = "legacy";
  else if (row.version !== undefined) {
    if (integer(row.version) !== "0") return fail("unsupported-version");
    version = 0;
  }
  const meta = row.meta === null ? null : object(row.meta);
  const staticKeys = array(message.accountKeys, 256).map(address);
  if (!staticKeys.length) return invalid();
  const lookups =
    message.addressTableLookups === undefined
      ? []
      : array(message.addressTableLookups, 64);
  let loadedKeys: string[] = [];
  if (meta?.loadedAddresses !== undefined) {
    const loaded = object(meta.loadedAddresses);
    loadedKeys = [
      ...array(loaded.writable, 256),
      ...array(loaded.readonly, 256),
    ].map(address);
  } else if (lookups.length) return invalid();
  if (version !== 0 && (lookups.length || loadedKeys.length)) return invalid();
  const accountKeys = [...staticKeys, ...loadedKeys];
  if (accountKeys.length > 256 || !accountKeys.includes(wallet))
    return invalid();
  const referenced = new Set<string>();
  const inspectInstruction = (value: unknown) => {
    const instruction = object(value);
    const programIdIndex = small(
      instruction.programIdIndex,
      accountKeys.length - 1,
    );
    array(instruction.accounts, 256).forEach((i) =>
      small(i, accountKeys.length - 1),
    );
    if (typeof instruction.data !== "string") return invalid();
    referenced.add(accountKeys[programIdIndex]);
  };
  const instructions = array(message.instructions, 256);
  instructions.forEach(inspectInstruction);
  if (meta?.innerInstructions != null)
    for (const value of array(meta.innerInstructions, 256)) {
      const inner = object(value);
      small(inner.index, instructions.length - 1);
      array(inner.instructions, 1024).forEach(inspectInstruction);
    }
  const preBalances = meta
    ? array(meta.preBalances, 256).map((v) => integer(v))
    : null;
  const postBalances = meta
    ? array(meta.postBalances, 256).map((v) => integer(v))
    : null;
  if (
    meta &&
    (preBalances?.length !== accountKeys.length ||
      postBalances?.length !== accountKeys.length)
  )
    return invalid();
  const executionStatus = meta ? errorState(meta.err) : "unknown";
  if (
    meta &&
    (executionStatus !== expected.executionStatus ||
      source(meta.err, 20_000).rawJson !==
        source(object(parseExact(expected.rawJson)).err, 20_000).rawJson)
  )
    return invalid();
  // Only anchored runtime log entries, corroborated by a compiled instruction.
  // Program account presence alone (or a user-generated "Program log:") is not
  // invocation evidence. Failed transaction invocations remain failed evidence.
  const logs = meta?.logMessages == null ? null : array(meta.logMessages, 2048);
  const protocolInvocations: SolanaWalletTransaction["protocolInvocations"] =
    [];
  if (logs)
    logs.forEach((value, index) => {
      if (typeof value !== "string") return invalid();
      const match =
        /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[([1-9]\d*)\]$/.exec(
          value,
        );
      if (!match || !referenced.has(match[1])) return;
      const program = SOLANA_DEX_PROGRAMS.find((p) => p.programId === match[1]);
      if (!program) return;
      let protocol = protocolInvocations.find(
        (p) => p.protocolId === program.protocolId,
      );
      if (!protocol) {
        protocol = {
          protocolId: program.protocolId,
          classification: "program-invocation",
          evidence: "runtime-invoke-log-and-instruction-reference",
          programIds: [],
          logIndexes: [],
          economicValidation: "unverified",
        };
        protocolInvocations.push(protocol);
      }
      if (!protocol.programIds.includes(program.programId))
        protocol.programIds.push(program.programId);
      protocol.logIndexes.push(index);
    });
  return {
    signature: expected.signature,
    slot,
    blockTime: time,
    version,
    executionStatus,
    feeLamports: meta ? integer(meta.fee) : null,
    feePayer: staticKeys[0],
    accountKeys,
    preBalances,
    postBalances,
    protocolInvocations,
    protocolDetection: logs === null ? "logs-unavailable" : "runtime-logs",
    valuation: null,
    taxImport: false,
    ...source(row, SOLANA_SOURCE_LIMITS.rawTransactionBytes),
  };
}

/** Caller derives ownerId from an authenticated session and rechecks that session
 * before displaying results. A public address is a query, not ownership proof.
 * No storage, signatures, private methods, retry, paid fallback or URL input. */
export async function readSolanaWalletSource(
  request: unknown,
  dependencies: SolanaWalletDependencies = {},
): Promise<SolanaWalletResult> {
  const parsed = solanaWalletRequestSchema.safeParse(request);
  if (!parsed.success) return fail("input");
  const { ownerId, address: wallet } = parsed.data;
  const now = dependencies.now ?? Date.now;
  const start = now();
  if (
    !Number.isSafeInteger(start) ||
    start < 0 ||
    !Number.isFinite(new Date(start).getTime())
  )
    return fail("input");
  const controller = new AbortController();
  const deadline = setTimeout(
    () => controller.abort(),
    SOLANA_SOURCE_LIMITS.deadlineMs,
  );
  const signal = AbortSignal.any([
    controller.signal,
    ...(dependencies.signal ? [dependencies.signal] : []),
  ]);
  const fetcher = dependencies.fetch ?? globalThis.fetch;
  const budget =
    dependencies.requestBudget ??
    (() => checkRateLimit("solana-mainnet", getWalletRequestRateLimit()));
  let requestsMade = 0,
    providerBytes = 0;
  const allowed = new Set([
    "getGenesisHash",
    "getBalance",
    "getTokenAccountsByOwner",
    "getSignaturesForAddress",
    "getTransaction",
  ]);
  const check = () => {
    if (signal.aborted || now() - start >= SOLANA_SOURCE_LIMITS.deadlineMs)
      return fail("timeout");
  };
  async function rpc(method: string, params: unknown[]): Promise<unknown> {
    check();
    if (!allowed.has(method)) return fail("input");
    if (requestsMade >= SOLANA_SOURCE_LIMITS.requests)
      return fail("request-limit");
    if (providerBytes >= SOLANA_SOURCE_LIMITS.providerBytes)
      return fail("response-limit");
    if (requestsMade > 0)
      await bounded(
        new Promise<void>((resolve) => setTimeout(resolve, 100)),
        signal,
      );
    let permit: { ok: boolean };
    try {
      permit = await bounded(budget(), signal);
    } catch (error) {
      if (error instanceof SolanaWalletReadError) throw error;
      return fail("rate-limited");
    }
    if (!permit.ok) return fail("rate-limited");
    check();
    const id = `solana-source-${++requestsMade}`;
    const requestController = new AbortController();
    const timeout = setTimeout(
      () => requestController.abort(),
      SOLANA_SOURCE_LIMITS.requestTimeoutMs,
    );
    const requestSignal = AbortSignal.any([signal, requestController.signal]);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await bounded(
        fetcher(SOLANA_RPC_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
          cache: "no-store",
          redirect: "error",
          credentials: "omit",
          signal: requestSignal,
        }),
        requestSignal,
      );
      if (!response.ok)
        return fail(response.status === 429 ? "rate-limited" : "unavailable");
      if (
        response.redirected ||
        (response.url &&
          response.url !== SOLANA_RPC_URL &&
          response.url !== `${SOLANA_RPC_URL}/`)
      )
        return fail("network-mismatch");
      const length = response.headers.get("content-length");
      if (
        length &&
        (!/^\d+$/.test(length) ||
          Number(length) >
            Math.min(
              SOLANA_SOURCE_LIMITS.responseBytes,
              SOLANA_SOURCE_LIMITS.providerBytes - providerBytes,
            ))
      )
        return fail("response-limit");
      reader = response.body?.getReader();
      if (!reader) return invalid();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let text = "",
        bytes = 0;
      while (true) {
        const chunk = await bounded(reader.read(), requestSignal);
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        providerBytes += chunk.value.byteLength;
        if (
          bytes > SOLANA_SOURCE_LIMITS.responseBytes ||
          providerBytes > SOLANA_SOURCE_LIMITS.providerBytes
        )
          return fail("response-limit");
        text += decoder.decode(chunk.value, { stream: true });
        check();
      }
      text += decoder.decode();
      const body = object(parseExact(text));
      check();
      if (body.jsonrpc !== "2.0" || body.id !== id) return invalid();
      if (body.error !== undefined) {
        const error = object(body.error);
        const code = integer(error.code, true);
        return fail(
          code === "-32015"
            ? "unsupported-version"
            : code === "429"
              ? "rate-limited"
              : "unavailable",
        );
      }
      if (!Object.hasOwn(body, "result")) return invalid();
      return body.result;
    } catch (error) {
      if (error instanceof SolanaWalletReadError) throw error;
      return fail(requestSignal.aborted ? "timeout" : "unavailable");
    } finally {
      clearTimeout(timeout);
      requestController.abort();
      if (reader) void reader.cancel().catch(() => undefined);
    }
  }
  try {
    if ((await rpc("getGenesisHash", [])) !== SOLANA_MAINNET_GENESIS)
      return fail("network-mismatch");
    const result: SolanaWalletResult = {
      ownerId,
      address: wallet,
      scopeFingerprint: createHash("sha256")
        .update(
          JSON.stringify({
            ownerId,
            address: wallet,
            genesisHash: SOLANA_MAINNET_GENESIS,
          }),
        )
        .digest("hex"),
      source: "solana-public-rpc",
      provider: SOLANA_RPC_URL,
      network: "mainnet",
      genesisHash: SOLANA_MAINNET_GENESIS,
      adapterVersion: SOLANA_PROGRAMS_VERSION,
      commitment: "finalized",
      startedAt: new Date(start).toISOString(),
      finishedAt: new Date(start).toISOString(),
      snapshotConsistency: "non-atomic",
      coverage: "bounded-recent",
      historyAddressScope: "queried-address-account-keys-only",
      verification: "single-provider-no-independent-inclusion-proof",
      incomplete: true,
      taxImport: false,
      valuation: null,
      nativeBalance: null,
      tokenAccounts: [],
      tokenAccountScopes: SOLANA_TOKEN_PROGRAMS.map((programId) => ({
        programId,
        slot: null,
        status: "unavailable",
        received: null,
        included: 0,
        omitted: null,
      })),
      signatures: [],
      signaturesStatus: "unavailable",
      transactions: [],
      counts: {
        signaturesReceived: null,
        signaturesIncluded: 0,
        transactionsAttempted: 0,
        transactionsIncluded: 0,
        transactionDetailsOmitted: 0,
        requestsMade: 0,
        providerBytes: 0,
      },
      truncation: {
        tokenAccounts: false,
        signatures: false,
        transactionDetails: false,
      },
      issues: [],
    };
    const issue = (
      stage: SolanaWalletResult["issues"][number]["stage"],
      error: unknown,
      extra: {
        programId?: (typeof SOLANA_TOKEN_PROGRAMS)[number];
        signature?: string;
      } = {},
    ) => {
      const code =
        error instanceof SolanaWalletReadError
          ? error.code
          : "invalid-response";
      result.issues.push({ stage, code, ...extra });
    };
    try {
      const row = object(
        await rpc("getBalance", [wallet, { commitment: "finalized" }]),
      );
      result.nativeBalance = {
        lamports: integer(row.value),
        slot: integer(object(row.context).slot),
        decimals: 9,
        symbol: "SOL",
        valuation: null,
        ...source(row, 8000),
      };
    } catch (error) {
      issue("native-balance", error);
    }
    for (const scope of result.tokenAccountScopes) {
      try {
        const row = object(
          await rpc("getTokenAccountsByOwner", [
            wallet,
            { programId: scope.programId },
            { commitment: "finalized", encoding: "jsonParsed" },
          ]),
        );
        const slot = integer(object(row.context).slot),
          rows = array(row.value, 2000);
        // Validate ownership on every included record, and reject repeated account
        // identities without merging positions or doubling a token's quantity.
        const included = rows
          .slice(0, SOLANA_SOURCE_LIMITS.tokenAccountsPerProgram)
          .map((v) => tokenAccount(v, wallet, scope.programId, slot));
        const accounts = new Set(
          result.tokenAccounts.map((v) => v.tokenAccount),
        );
        for (const value of included) {
          if (accounts.has(value.tokenAccount)) return invalid();
          accounts.add(value.tokenAccount);
        }
        result.tokenAccounts.push(...included);
        Object.assign(scope, {
          slot,
          status: rows.length > included.length ? "truncated" : "received",
          received: rows.length,
          included: included.length,
          omitted: rows.length - included.length,
        });
        if (rows.length > included.length) {
          result.truncation.tokenAccounts = true;
          issue("token-accounts", new SolanaWalletReadError("record-limit"), {
            programId: scope.programId,
          });
        }
      } catch (error) {
        issue("token-accounts", error, { programId: scope.programId });
      }
    }
    try {
      const rows = array(
        await rpc("getSignaturesForAddress", [
          wallet,
          { commitment: "finalized", limit: SOLANA_SOURCE_LIMITS.signatures },
        ]),
        1000,
      );
      const seen = new Set<string>();
      const signatures = rows
        .slice(0, SOLANA_SOURCE_LIMITS.signatures)
        .map((value) => {
          const row = object(value),
            id = signature(row.signature);
          if (seen.has(id) || row.confirmationStatus !== "finalized")
            return invalid();
          seen.add(id);
          return {
            signature: id,
            slot: integer(row.slot),
            blockTime: blockTime(row.blockTime),
            executionStatus: errorState(row.err),
            confirmationStatus: "finalized" as const,
            ...source(row, 8000),
          };
        });
      for (let i = 1; i < signatures.length; i++)
        if (BigInt(signatures[i].slot) > BigInt(signatures[i - 1].slot))
          return invalid();
      result.signatures = signatures;
      result.signaturesStatus = "received";
      result.counts.signaturesReceived = rows.length;
      result.truncation.signatures =
        rows.length >= SOLANA_SOURCE_LIMITS.signatures;
    } catch (error) {
      issue("signatures", error);
    }
    for (const expected of result.signatures.slice(
      0,
      SOLANA_SOURCE_LIMITS.detailedTransactions,
    )) {
      try {
        check();
        result.counts.transactionsAttempted++;
        const value = await rpc("getTransaction", [
          expected.signature,
          {
            commitment: "finalized",
            encoding: "json",
            maxSupportedTransactionVersion: 0,
          },
        ]);
        if (value === null) {
          issue(
            "transaction",
            new SolanaWalletReadError("transaction-unavailable"),
            { signature: expected.signature },
          );
          continue;
        }
        result.transactions.push(transaction(value, wallet, expected));
      } catch (error) {
        issue("transaction", error, { signature: expected.signature });
      }
    }
    result.finishedAt = new Date(now()).toISOString();
    Object.assign(result.counts, {
      signaturesIncluded: result.signatures.length,
      transactionsIncluded: result.transactions.length,
      transactionDetailsOmitted:
        result.signatures.length - result.transactions.length,
      requestsMade,
      providerBytes,
    });
    result.truncation.transactionDetails =
      result.counts.transactionDetailsOmitted > 0;
    if (
      Buffer.byteLength(JSON.stringify(result), "utf8") >
      SOLANA_SOURCE_LIMITS.resultBytes
    )
      return fail("response-limit");
    const validated = solanaWalletResultSchema.safeParse(result);
    if (!validated.success) return invalid();
    return validated.data;
  } finally {
    clearTimeout(deadline);
    controller.abort();
  }
}
