import "server-only";
import { z } from "zod";
import { checkRateLimit, getWalletRequestRateLimit } from "@/lib/rate-limit";
import {
  BSC_HOLDINGS_LIMITS as LIMITS,
  BSC_HOLDINGS_NETWORK,
  formatBscHoldingAmount,
  bscHoldingsRequestSchema,
  bscHoldingsResultSchema,
  type BscHoldingAsset,
  type BscHoldingIssue,
  type BscHoldingsResult,
} from "./bsc-holdings";

type ReadErrorCode =
  | BscHoldingIssue
  | "invalid-request"
  | "owner-mismatch"
  | "wrong-chain"
  | "snapshot-unavailable"
  | "snapshot-changed"
  | "aborted";
const messages: Record<ReadErrorCode, string> = {
  "invalid-request": "지갑 주소와 네트워크를 다시 확인해 주세요.",
  "owner-mismatch":
    "로그인 계정이 바뀌었어요. 현재 계정에서 다시 조회해 주세요.",
  "wrong-chain": "제공처의 네트워크가 선택한 네트워크와 달라 조회를 멈췄어요.",
  "snapshot-unavailable":
    "최근 1시간 안의 확정 블록을 확인하지 못했어요. 잠시 후 다시 조회해 주세요.",
  "snapshot-changed":
    "조회 중 기준 블록이 달라졌거나 확인되지 않았어요. 잔액을 다시 조회해 주세요.",
  aborted: "지갑 조회를 중단했어요.",
  "rpc-error": "제공처에서 이 잔액이나 토큰 정보를 확인하지 못했어요.",
  "invalid-response": "제공처의 잔액 기록 형식을 확인하지 못했어요.",
  "provider-unavailable":
    "잔액 제공처에 연결하지 못했어요. 잠시 후 다시 조회해 주세요.",
  "rate-limit":
    "잔액 제공처의 조회 한도에 도달했어요. 잠시 후 다시 조회해 주세요.",
  "time-limit": "조회 시간이 길어져 아직 확인하지 못한 잔액이 있어요.",
  "byte-limit": "잔액 응답이 커서 조회를 멈췄어요.",
  "request-limit": "한 번에 확인할 수 있는 조회 횟수에 도달했어요.",
};
export class BscHoldingsReadError extends Error {
  constructor(readonly code: ReadErrorCode) {
    super(messages[code]);
    this.name = "BscHoldingsReadError";
  }
}
export interface BscHoldingsDependencies {
  /** Supplied by the authenticated caller, never taken from request.ownerId. */
  expectedOwnerId: string;
  fetch?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
  /** Called once per logical RPC call, including each member of a batch and final verification. */
  requestBudget?: (network: "bsc") => Promise<{ ok: boolean }>;
}

const quantity = z.string().regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/);
const word = z.string().regex(/^0x[0-9a-f]{64}$/);
const blockSchema = z
  .object({ number: quantity, hash: word, timestamp: quantity })
  .passthrough();
type RpcOutcome =
  | { ok: true; value: unknown }
  | { ok: false; issue: BscHoldingIssue };
type RpcCall = {
  method:
    | "eth_chainId"
    | "eth_getBlockByNumber"
    | "eth_getBalance"
    | "eth_call";
  params: unknown[];
};
function issueFrom(error: unknown): BscHoldingIssue {
  if (
    error instanceof BscHoldingsReadError &&
    [
      "rpc-error",
      "invalid-response",
      "provider-unavailable",
      "rate-limit",
      "time-limit",
      "byte-limit",
      "request-limit",
    ].includes(error.code)
  )
    return error.code as BscHoldingIssue;
  return "provider-unavailable";
}

/** Public, read-only evidence. This reader neither persists data nor writes tax transactions. */
export async function readBscHoldings(
  rawRequest: unknown,
  dependencies: BscHoldingsDependencies,
): Promise<BscHoldingsResult> {
  const parsed = bscHoldingsRequestSchema.safeParse(rawRequest);
  if (!parsed.success) throw new BscHoldingsReadError("invalid-request");
  const request = parsed.data;
  if (
    !z.string().guid().safeParse(dependencies?.expectedOwnerId).success ||
    request.ownerId !== dependencies.expectedOwnerId
  )
    throw new BscHoldingsReadError("owner-mismatch");
  const network = BSC_HOLDINGS_NETWORK;
  const fetcher = dependencies.fetch ?? fetch;
  const now = dependencies.now ?? Date.now;
  const startedAt = now();
  if (
    !Number.isSafeInteger(startedAt) ||
    startedAt < 0 ||
    startedAt > 8_640_000_000_000_000 - LIMITS.maxDurationMs
  )
    throw new BscHoldingsReadError("invalid-request");
  const deadline = startedAt + LIMITS.maxDurationMs;
  const collectionDeadline = deadline - 6_000;
  const lifetimeSignal = AbortSignal.any([
    AbortSignal.timeout(LIMITS.maxDurationMs),
    ...(dependencies.signal ? [dependencies.signal] : []),
  ]);
  let requests = 0;
  let httpAttempts = 0;
  let responseBytes = 0;
  let sequence = 0;
  let reservedLogical = 0;
  let logicalRpcRequests = 0;
  let collectionStopped: BscHoldingIssue | null = null;
  const assertActive = () => {
    if (dependencies.signal?.aborted) throw new BscHoldingsReadError("aborted");
    if (
      lifetimeSignal.aborted ||
      !Number.isSafeInteger(now()) ||
      now() < startedAt ||
      now() >= deadline
    )
      throw new BscHoldingsReadError("time-limit");
  };

  async function http(
    url: string,
    body: string,
    logicalCount: number,
    finalCheck = false,
  ): Promise<unknown> {
    assertActive();
    if (url !== network.rpcUrl)
      throw new BscHoldingsReadError("invalid-request");
    if (!finalCheck && (collectionStopped || now() >= collectionDeadline))
      throw new BscHoldingsReadError(collectionStopped ?? "time-limit");
    if (
      httpAttempts >=
      (finalCheck ? LIMITS.maxHttpRequests : LIMITS.maxHttpRequests - 1)
    )
      throw new BscHoldingsReadError("request-limit");
    const byteCeiling = finalCheck
      ? LIMITS.maxTotalBytes
      : LIMITS.maxTotalBytes - LIMITS.maxResponseBytes;
    if (responseBytes >= byteCeiling)
      throw new BscHoldingsReadError("byte-limit");
    httpAttempts += 1;
    const controller = new AbortController();
    const onAbort = () =>
      controller.abort(
        new BscHoldingsReadError(
          dependencies.signal?.aborted ? "aborted" : "time-limit",
        ),
      );
    lifetimeSignal.addEventListener("abort", onAbort, { once: true });
    const remaining = (finalCheck ? deadline : collectionDeadline) - now();
    const timer = setTimeout(
      () => controller.abort(new BscHoldingsReadError("time-limit")),
      Math.max(1, Math.min(6_000, remaining)),
    );
    let rejectAborted: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      rejectAborted = () =>
        reject(
          controller.signal.reason instanceof BscHoldingsReadError
            ? controller.signal.reason
            : new BscHoldingsReadError("time-limit"),
        );
      controller.signal.addEventListener("abort", rejectAborted, {
        once: true,
      });
    });
    try {
      return await Promise.race([
        aborted,
        (async () => {
          for (let i = 0; i < logicalCount; i++) {
            const budget = dependencies.requestBudget
              ? await dependencies.requestBudget("bsc")
              : await checkRateLimit(
                  "wallet:bsc:requests",
                  getWalletRequestRateLimit(),
                );
            if (!budget.ok) throw new BscHoldingsReadError("rate-limit");
            controller.signal.throwIfAborted();
          }
          logicalRpcRequests += logicalCount;
          requests += 1;
          controller.signal.throwIfAborted();
          const response = await fetcher(url, {
            method: "POST",
            headers: {
              Accept: "application/json",
              "Content-Type": "application/json",
            },
            body,
            cache: "no-store",
            redirect: "error",
            signal: controller.signal,
          });
          if (controller.signal.aborted) {
            await response.body?.cancel().catch(() => {});
            controller.signal.throwIfAborted();
          }
          if (
            !response.ok ||
            response.redirected ||
            (response.url && response.url !== url)
          ) {
            await response.body?.cancel().catch(() => {});
            throw new BscHoldingsReadError(
              response.status === 429 ? "rate-limit" : "provider-unavailable",
            );
          }
          const contentLength = response.headers.get("content-length");
          if (
            contentLength !== null &&
            (!/^\d+$/.test(contentLength) ||
              Number(contentLength) > LIMITS.maxResponseBytes)
          ) {
            await response.body?.cancel().catch(() => {});
            throw new BscHoldingsReadError("byte-limit");
          }
          const reader = response.body?.getReader();
          if (!reader) throw new BscHoldingsReadError("invalid-response");
          const cancelReader = () => {
            void reader.cancel().catch(() => {});
          };
          controller.signal.addEventListener("abort", cancelReader, {
            once: true,
          });
          const decoder = new TextDecoder("utf-8", { fatal: true });
          let text = "";
          let bytes = 0;
          try {
            while (true) {
              const chunk = await reader.read();
              controller.signal.throwIfAborted();
              if (chunk.done) break;
              bytes += chunk.value.byteLength;
              responseBytes += chunk.value.byteLength;
              if (
                bytes > LIMITS.maxResponseBytes ||
                responseBytes > byteCeiling
              )
                throw new BscHoldingsReadError("byte-limit");
              text += decoder.decode(chunk.value, { stream: true });
            }
            text += decoder.decode();
            return JSON.parse(text) as unknown;
          } catch (error) {
            if (error instanceof BscHoldingsReadError) throw error;
            throw new BscHoldingsReadError("invalid-response");
          } finally {
            controller.signal.removeEventListener("abort", cancelReader);
            void reader.cancel().catch(() => {});
            reader.releaseLock();
          }
        })(),
      ]);
    } catch (error) {
      if (dependencies.signal?.aborted)
        throw new BscHoldingsReadError("aborted");
      const safeError =
        error instanceof BscHoldingsReadError
          ? error
          : new BscHoldingsReadError("provider-unavailable");
      if (
        ["rate-limit", "byte-limit", "request-limit"].includes(safeError.code)
      )
        collectionStopped = safeError.code as BscHoldingIssue;
      throw safeError;
    } finally {
      controller.abort();
      clearTimeout(timer);
      lifetimeSignal.removeEventListener("abort", onAbort);
      if (rejectAborted)
        controller.signal.removeEventListener("abort", rejectAborted);
    }
  }

  async function rpc(
    calls: RpcCall[],
    finalCheck = false,
  ): Promise<RpcOutcome[]> {
    if (
      calls.length < 1 ||
      calls.length > 2 ||
      reservedLogical + calls.length >
        LIMITS.maxLogicalRpcRequests - (finalCheck ? 0 : 1)
    )
      throw new BscHoldingsReadError("request-limit");
    reservedLogical += calls.length;
    const batch = calls.map((call) => ({
      jsonrpc: "2.0",
      id: ++sequence,
      ...call,
    }));
    const raw = await http(
      network.rpcUrl,
      JSON.stringify(batch),
      calls.length,
      finalCheck,
    );
    if (!Array.isArray(raw) || raw.length !== batch.length)
      throw new BscHoldingsReadError("invalid-response");
    const replies = new Map<number, RpcOutcome>();
    for (const entry of raw) {
      if (
        !entry ||
        typeof entry !== "object" ||
        entry.jsonrpc !== "2.0" ||
        !batch.some((call) => call.id === entry.id) ||
        replies.has(entry.id) ||
        Object.hasOwn(entry, "result") === Object.hasOwn(entry, "error")
      )
        throw new BscHoldingsReadError("invalid-response");
      replies.set(
        entry.id,
        Object.hasOwn(entry, "result")
          ? { ok: true, value: entry.result }
          : { ok: false, issue: "rpc-error" },
      );
    }
    return batch.map((call) => replies.get(call.id)!);
  }
  function required(outcome: RpcOutcome): unknown {
    if (!outcome.ok) throw new BscHoldingsReadError(outcome.issue);
    return outcome.value;
  }

  const initial = await rpc([
    { method: "eth_chainId", params: [] },
    { method: "eth_getBlockByNumber", params: ["finalized", false] },
  ]);
  const chainId = quantity.safeParse(required(initial[0]));
  if (!chainId.success || BigInt(chainId.data) !== BigInt(network.chainId))
    throw new BscHoldingsReadError("wrong-chain");
  const block = blockSchema.safeParse(required(initial[1]));
  // Date conversion is limited to exactly representable milliseconds.
  if (!block.success || BigInt(block.data.timestamp) > 8_640_000_000_000n)
    throw new BscHoldingsReadError("snapshot-unavailable");
  const snapshotTime = Number(BigInt(block.data.timestamp)) * 1000;
  if (
    snapshotTime > now() + 30_000 ||
    snapshotTime < now() - LIMITS.maxSnapshotAgeMs
  )
    throw new BscHoldingsReadError("snapshot-unavailable");
  const blockRef = { blockHash: block.data.hash, requireCanonical: true };
  const native: BscHoldingAsset = {
    assetId: `${network.chainId}:native`,
    kind: "native",
    contract: null,
    symbol: "BNB",
    name: "BNB",
    rawAmount: null,
    decimals: 18,
    amount: null,
    balanceStatus: "unavailable",
    metadataStatus: "network-native",
    labelSource: "network",
    balanceIssue: "provider-unavailable",
    metadataIssue: null,
    raw: { balanceHex: null, decimalsHex: null },
  };
  try {
    const value = quantity.safeParse(
      required(
        (
          await rpc([
            { method: "eth_getBalance", params: [request.address, blockRef] },
          ])
        )[0],
      ),
    );
    if (!value.success) throw new BscHoldingsReadError("invalid-response");
    native.raw.balanceHex = value.data;
    native.rawAmount = BigInt(value.data).toString();
    native.amount = formatBscHoldingAmount(native.rawAmount, 18);
    native.balanceStatus = "rpc-confirmed";
    native.balanceIssue = null;
  } catch (error) {
    native.balanceIssue = issueFrom(error);
  }
  assertActive();
  const tokens: BscHoldingAsset[] = request.tokenContracts.map((contract) => ({
    assetId: `${network.chainId}:token-contract:${contract}`,
    kind: "token-contract",
    contract,
    name: null,
    symbol: null,
    rawAmount: null,
    decimals: null,
    amount: null,
    balanceStatus: "unavailable",
    metadataStatus: "unavailable",
    labelSource: "unavailable",
    balanceIssue: "time-limit",
    metadataIssue: "time-limit",
    raw: { balanceHex: null, decimalsHex: null },
  }));
  let nextToken = 0;
  await Promise.all(
    Array.from({ length: Math.min(tokens.length, 4) }, async () => {
      while (nextToken < tokens.length) {
        const asset = tokens[nextToken++];
        try {
          const result = await rpc([
            {
              method: "eth_call",
              params: [
                {
                  to: asset.contract,
                  data: `0x70a08231${request.address.slice(2).padStart(64, "0")}`,
                  gas: "0x30d40",
                },
                blockRef,
              ],
            },
            {
              method: "eth_call",
              params: [
                { to: asset.contract, data: "0x313ce567", gas: "0x30d40" },
                blockRef,
              ],
            },
          ]);
          const balance = result[0].ok ? word.safeParse(result[0].value) : null;
          if (balance?.success) {
            asset.raw.balanceHex = balance.data;
            asset.rawAmount = BigInt(balance.data).toString();
            asset.balanceStatus = "rpc-confirmed";
            asset.balanceIssue = null;
          } else
            asset.balanceIssue = result[0].ok
              ? "invalid-response"
              : result[0].issue;
          const decimals = result[1].ok
            ? word.safeParse(result[1].value)
            : null;
          if (decimals?.success && BigInt(decimals.data) <= 255n) {
            asset.raw.decimalsHex = decimals.data;
            asset.decimals = Number(BigInt(decimals.data));
            asset.metadataStatus = "rpc-decimals";
            asset.metadataIssue = null;
          } else
            asset.metadataIssue = result[1].ok
              ? "invalid-response"
              : result[1].issue;
          asset.amount =
            asset.rawAmount !== null && asset.decimals !== null
              ? formatBscHoldingAmount(asset.rawAmount, asset.decimals)
              : null;
        } catch (error) {
          asset.balanceIssue = issueFrom(error);
          asset.metadataIssue = issueFrom(error);
        }
      }
    }),
  );
  assertActive();
  try {
    const last = blockSchema.safeParse(
      required(
        (
          await rpc(
            [
              {
                method: "eth_getBlockByNumber",
                params: [block.data.number, false],
              },
            ],
            true,
          )
        )[0],
      ),
    );
    if (
      !last.success ||
      last.data.number !== block.data.number ||
      last.data.hash !== block.data.hash ||
      last.data.timestamp !== block.data.timestamp
    )
      throw new BscHoldingsReadError("snapshot-changed");
  } catch (error) {
    if (dependencies.signal?.aborted) throw new BscHoldingsReadError("aborted");
    if (
      error instanceof BscHoldingsReadError &&
      ["rate-limit", "byte-limit", "time-limit", "request-limit"].includes(
        error.code,
      )
    )
      throw error;
    throw new BscHoldingsReadError("snapshot-changed");
  }
  assertActive();
  const fetchedAt = now();
  if (fetchedAt - snapshotTime > LIMITS.maxSnapshotAgeMs)
    throw new BscHoldingsReadError("snapshot-unavailable");
  const assets = [native, ...tokens];
  const result = bscHoldingsResultSchema.parse({
    version: "2026-09-09.1",
    ownerId: request.ownerId,
    scope: request,
    fetchedAt: new Date(fetchedAt).toISOString(),
    status: assets.some(
      (asset) =>
        asset.balanceStatus !== "rpc-confirmed" ||
        asset.metadataStatus === "unavailable",
    )
      ? "partial"
      : "snapshot",
    ownership: "not-verified",
    valuation: null,
    taxImport: false,
    source: {
      rpcUrl: network.rpcUrl,
      balanceBasis: "rpc-block-hash",
      metadataBasis: "rpc-decimals-only",
      independentVerification: false,
      contractStandardVerification: "not-performed",
      historicalArchive: false,
    },
    snapshot: {
      number: BigInt(block.data.number).toString(),
      hash: block.data.hash,
      timestamp: new Date(snapshotTime).toISOString(),
      ageMs: Math.max(0, fetchedAt - snapshotTime),
      basis: "rpc-finalized",
      hashRechecked: true,
    },
    coverage: {
      basis: "native-and-user-listed-contracts",
      discovery: "not-performed",
      walletCompleteness: "unverified",
      requestedTokenCount: request.tokenContracts.length,
      balanceConfirmedCount: assets.filter(
        (asset) => asset.balanceStatus === "rpc-confirmed",
      ).length,
      decimalsConfirmedCount: tokens.filter(
        (asset) => asset.metadataStatus === "rpc-decimals",
      ).length,
    },
    assets,
    stats: {
      httpRequests: requests,
      logicalRpcRequests,
      responseBytes,
      durationMs: Math.max(0, fetchedAt - startedAt),
    },
  });
  if (
    new TextEncoder().encode(JSON.stringify(result)).byteLength >
    LIMITS.maxTotalBytes
  )
    throw new BscHoldingsReadError("byte-limit");
  return result;
}
