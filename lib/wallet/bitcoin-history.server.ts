import "server-only";
import { z } from "zod";
import {
  BITCOIN_PROVIDER,
  bitcoinWalletResultSchema,
  bitcoinWalletTransactionSchema,
  type BitcoinWalletResult,
  type BitcoinWalletTransaction,
} from "./bitcoin";
import {
  BitcoinWalletReadError,
  decodeBitcoinAddress,
  normalizeBitcoinTransaction,
  parseBitcoinSourceJson,
  type BitcoinWalletDependencies,
} from "./bitcoin.server";
import {
  fetchSourceHttps,
  HttpsSourceTransportError,
} from "@/lib/connectors/https-source-transport.server";
import {
  BITCOIN_HISTORY_LIMITS as LIMITS,
  bitcoinHistoryAnchor,
  bitcoinHistoryBatchSchema,
  bitcoinHistoryCheckpointSchema,
  bitcoinHistoryRowsAreOrdered,
  type BitcoinHistoryCheckpoint,
  type BitcoinHistoryDraft,
  type BitcoinHistoryProgress,
} from "./bitcoin-history";
import { bitcoinHistoryFingerprint } from "./bitcoin-history-resume.server";

export class BitcoinHistoryInvalidationError extends Error {
  constructor(readonly code: "anchor-changed" | "cursor-changed") {
    super(
      "기준 블록이나 거래의 상태가 달라졌어요. Bitcoin 주소를 처음부터 다시 조회해 주세요.",
    );
    this.name = "BitcoinHistoryInvalidationError";
  }
}
export interface BitcoinHistoryDependencies extends BitcoinWalletDependencies {
  chain: string;
}
export interface BitcoinHistoryReadResult {
  batch: BitcoinHistoryDraft;
  checkpoint: BitcoinHistoryCheckpoint | null;
}
function fail(code: BitcoinWalletReadError["code"]): never {
  throw new BitcoinWalletReadError(code);
}
const chainSchema = z.string().regex(/^[a-f0-9]{32}$/);
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
function readHash(value: string): string {
  const parsed = hashSchema.safeParse(value.trim());
  if (!parsed.success) return fail("invalid-response");
  return parsed.data;
}
function checkpointFor(
  batch: BitcoinHistoryDraft,
): BitcoinHistoryCheckpoint | null {
  if (batch.progress.state !== "more") return null;
  const last = batch.page.transactions.at(-1)!;
  return bitcoinHistoryCheckpointSchema.parse({
    scope: batch.scope,
    anchor: batch.anchor,
    cursor: {
      txid: last.txid,
      blockHash: last.status.blockHash,
      blockHeight: last.status.blockHeight,
      fingerprint: bitcoinHistoryFingerprint(last),
    },
    count: batch.progress.totalCount,
    round: batch.progress.round,
    startedAt: batch.progress.startedAt,
    expiresAt: batch.progress.expiresAt,
  });
}
function validatedDraft(batch: BitcoinHistoryDraft): BitcoinHistoryDraft {
  // The action signs only the returned checkpoint and then validates the final
  // batch. This marker validates the unsigned shape and is never returned.
  const parsed = bitcoinHistoryBatchSchema.safeParse({
    ...batch,
    progress: {
      ...batch.progress,
      continuation:
        batch.progress.state === "more" ? "unsigned-internal-shape" : null,
    },
  });
  if (!parsed.success) return fail("invalid-response");
  const { continuation: _continuation, ...progress } = parsed.data.progress;
  return { ...parsed.data, progress };
}
/** Only a validated initial source snapshot can seed the signed history chain. */
export function initializeBitcoinHistory(
  rawSnapshot: BitcoinWalletResult,
  chain: string,
  startedAt?: number,
): BitcoinHistoryReadResult {
  const snapshot = bitcoinWalletResultSchema.safeParse(rawSnapshot);
  if (!snapshot.success || !chainSchema.safeParse(chain).success)
    return fail("invalid-response");
  const s = snapshot.data,
    decoded = decodeBitcoinAddress(s.scope.address);
  if (
    decoded.address !== s.scope.address ||
    decoded.scriptpubkey !== s.address.scriptpubkey
  )
    return fail("invalid-response");
  const start =
    startedAt ??
    Math.min(
      Date.parse(s.requestedAt),
      Date.parse(s.fetchedAt) - s.stats.durationMs,
    );
  if (
    !Number.isSafeInteger(start) ||
    start < 0 ||
    start > Date.parse(s.requestedAt)
  )
    return fail("invalid-request");
  const expiresAt = start + LIMITS.ttlMs,
    rows = s.history.transactions.filter((tx) => tx.status.confirmed),
    anchor = bitcoinHistoryAnchor(s);
  const page = s.history.confirmedPage;
  const consistent =
    !s.tip.changedDuringRead &&
    page.state === "available" &&
    page.skipped === 0 &&
    page.issues.length === 0 &&
    bitcoinHistoryRowsAreOrdered(rows, anchor);
  const state: BitcoinHistoryProgress["state"] =
    !consistent || Date.parse(s.fetchedAt) >= expiresAt
      ? "unavailable"
      : rows.length === 25
        ? "more"
        : "provider-end";
  const batch = validatedDraft({
    snapshot: s,
    scope: s.scope,
    anchor,
    page: {
      cursor: null,
      transactions: rows,
      fetchedAt: s.fetchedAt,
      requests: s.stats.requests,
      responseBytes: s.stats.responseBytes,
      durationMs: s.stats.durationMs,
    },
    progress: {
      chain,
      round: 1,
      previousCount: 0,
      totalCount: rows.length,
      startedAt: start,
      expiresAt,
      state,
    },
  });
  return { batch, checkpoint: checkpointFor(batch) };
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
/** The action MUST authenticate this checkpoint with verifyBitcoinContinuation.
 * Canonical-height observations are indexer/cache consistency checks, not block
 * membership proofs. Equal-height transaction ordering is never reconstructed. */
export async function readBitcoinHistory(
  rawCheckpoint: BitcoinHistoryCheckpoint,
  deps: BitcoinHistoryDependencies,
): Promise<BitcoinHistoryReadResult> {
  const parsed = bitcoinHistoryCheckpointSchema.safeParse(rawCheckpoint);
  if (!parsed.success || !chainSchema.safeParse(deps.chain).success)
    return fail("invalid-request");
  const c = parsed.data;
  if (
    !z.string().guid().safeParse(deps.expectedOwnerId).success ||
    deps.expectedOwnerId !== c.scope.ownerId
  )
    return fail("owner-mismatch");
  const decoded = decodeBitcoinAddress(c.scope.address);
  if (decoded.address !== c.scope.address) return fail("invalid-request");
  const now = deps.now ?? Date.now,
    started = now(),
    deadline = started + LIMITS.maxDurationMs;
  if (
    !Number.isSafeInteger(started) ||
    started < c.startedAt ||
    started >= c.expiresAt
  )
    return fail("invalid-request");
  let requests = 0,
    responseBytes = 0;
  const active = () => {
    if (deps.signal?.aborted) return fail("aborted");
    const time = now();
    if (!Number.isSafeInteger(time) || time < started || time >= deadline)
      return fail("time-limit");
  };
  async function get(path: string, final = false): Promise<string> {
    active();
    if (
      (!final &&
        (requests >= LIMITS.maxRequests - 1 || now() >= deadline - 6000)) ||
      requests >= LIMITS.maxRequests
    )
      return fail("time-limit");
    const controller = new AbortController(),
      signal = controller.signal;
    const cancel = () =>
      controller.abort(new BitcoinWalletReadError("aborted"));
    deps.signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(
      () => controller.abort(new BitcoinWalletReadError("time-limit")),
      Math.max(1, Math.min(6000, (final ? deadline : deadline - 6000) - now())),
    );
    try {
      if (
        deps.requestBudget &&
        !(await bounded(deps.requestBudget(), signal)).ok
      )
        return fail("rate-limit");
      active();
      signal.throwIfAborted();
      requests++;
      const url = BITCOIN_PROVIDER.baseUrl + path;
      const pending = (deps.fetch ?? fetchSourceHttps)(url, {
        method: "GET",
        headers: { Accept: "application/json, text/plain" },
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
        signal.throwIfAborted();
      } catch (error) {
        stop();
        throw error;
      }
      if (
        !response.ok ||
        response.redirected ||
        (response.url && response.url !== url)
      ) {
        stop();
        return fail(
          response.status === 429 ? "rate-limit" : "provider-unavailable",
        );
      }
      const declared = response.headers.get("content-length");
      if (
        declared !== null &&
        (!/^\d+$/.test(declared) || Number(declared) > LIMITS.maxResponseBytes)
      ) {
        stop();
        return fail("byte-limit");
      }
      const reader = response.body?.getReader();
      if (!reader) return fail("invalid-response");
      const cancelReader = () => {
        void reader.cancel().catch(() => undefined);
      };
      signal.addEventListener("abort", cancelReader, { once: true });
      let size = 0,
        text = "";
      const decoder = new TextDecoder("utf-8", { fatal: true });
      try {
        while (true) {
          const chunk = await bounded(reader.read(), signal);
          active();
          signal.throwIfAborted();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          responseBytes += chunk.value.byteLength;
          if (
            size > LIMITS.maxResponseBytes ||
            responseBytes > LIMITS.maxTotalBytes - (final ? 0 : 10000)
          )
            return fail("byte-limit");
          text += decoder.decode(chunk.value, { stream: true });
        }
        return text + decoder.decode();
      } finally {
        signal.removeEventListener("abort", cancelReader);
        cancelReader();
      }
    } catch (error) {
      if (deps.signal?.aborted) return fail("aborted");
      if (error instanceof BitcoinWalletReadError) throw error;
      if (error instanceof HttpsSourceTransportError)
        return fail(
          error.code === "timeout"
            ? "time-limit"
            : error.code === "size"
              ? "byte-limit"
              : "provider-unavailable",
        );
      return fail("provider-unavailable");
    } finally {
      clearTimeout(timer);
      deps.signal?.removeEventListener("abort", cancel);
      controller.abort(new BitcoinWalletReadError("aborted"));
    }
  }
  if (readHash(await get("/block-height/0")) !== BITCOIN_PROVIDER.genesisHash)
    return fail("wrong-network");
  const anchorPath = `/block-height/${c.anchor.height}`;
  if (readHash(await get(anchorPath)) !== c.anchor.hash)
    throw new BitcoinHistoryInvalidationError("anchor-changed");
  const rawCursor = parseBitcoinSourceJson(await get(`/tx/${c.cursor.txid}`));
  const cursorStatus = z
    .object({ txid: hashSchema, status: z.object({ confirmed: z.boolean() }) })
    .safeParse(rawCursor);
  if (!cursorStatus.success || cursorStatus.data.txid !== c.cursor.txid)
    return fail("invalid-response");
  // A malformed cursor is a request failure, not evidence that the saved chain
  // changed. Only a fully normalized matching transaction can invalidate it.
  const cursorResult = bitcoinWalletTransactionSchema.safeParse(
    normalizeBitcoinTransaction(
      rawCursor,
      cursorStatus.data.status.confirmed,
      c.scope.address,
      decoded.scriptpubkey,
      now(),
    ),
  );
  if (!cursorResult.success) return fail("invalid-response");
  const cursor = cursorResult.data;
  if (
    !cursor.status.confirmed ||
    cursor.status.blockHash !== c.cursor.blockHash ||
    cursor.status.blockHeight !== c.cursor.blockHeight ||
    bitcoinHistoryFingerprint(cursor) !== c.cursor.fingerprint
  )
    throw new BitcoinHistoryInvalidationError("cursor-changed");
  let rows: BitcoinWalletTransaction[] = [],
    pageError: unknown = null;
  try {
    const raw = parseBitcoinSourceJson(
      await get(`/address/${c.scope.address}/txs/chain/${c.cursor.txid}`),
    );
    if (!Array.isArray(raw) || raw.length > 25) return fail("invalid-response");
    rows = raw.map((tx) =>
      bitcoinWalletTransactionSchema.parse(
        normalizeBitcoinTransaction(
          tx,
          true,
          c.scope.address,
          decoded.scriptpubkey,
          now(),
        ),
      ),
    );
    if (
      rows.some((tx) => tx.txid === c.cursor.txid) ||
      !bitcoinHistoryRowsAreOrdered(rows, c.anchor, c.cursor.blockHeight)
    )
      return fail("invalid-response");
    if (
      rows.some(
        (tx) =>
          tx.status.blockHeight === c.cursor.blockHeight &&
          tx.status.blockHash !== c.cursor.blockHash,
      )
    )
      return fail("invalid-response");
  } catch (error) {
    pageError = error;
  }
  // Reserve a final canonical-height observation even when the page fails; a
  // partial page never advances the cursor or changes the previous collection.
  if (readHash(await get(anchorPath, true)) !== c.anchor.hash)
    throw new BitcoinHistoryInvalidationError("anchor-changed");
  if (pageError) {
    if (pageError instanceof BitcoinWalletReadError) throw pageError;
    return fail("invalid-response");
  }
  active();
  const fetched = now(),
    totalCount = c.count + rows.length,
    round = c.round + 1;
  const state: BitcoinHistoryProgress["state"] =
    fetched >= c.expiresAt
      ? "unavailable"
      : totalCount >= LIMITS.maxTransactions || round >= LIMITS.maxRounds
        ? "limit"
        : rows.length < 25
          ? "provider-end"
          : "more";
  // Reaching round 40 with a short page is a provider end, not the 1000-row cap.
  const finalState =
    state === "limit" && totalCount < LIMITS.maxTransactions
      ? "provider-end"
      : state;
  const batch = validatedDraft({
    snapshot: null,
    scope: c.scope,
    anchor: c.anchor,
    page: {
      cursor: c.cursor.txid,
      transactions: rows,
      fetchedAt: new Date(fetched).toISOString(),
      requests,
      responseBytes,
      durationMs: fetched - started,
    },
    progress: {
      chain: deps.chain,
      round,
      previousCount: c.count,
      totalCount,
      startedAt: c.startedAt,
      expiresAt: c.expiresAt,
      state: finalState,
    },
  });
  return { batch, checkpoint: checkpointFor(batch) };
}
