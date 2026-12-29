import { z } from "zod";
import {
  bitcoinWalletRequestSchema,
  bitcoinWalletResultSchema,
  bitcoinWalletTransactionSchema,
  type BitcoinWalletResult,
  type BitcoinWalletTransaction,
} from "./bitcoin";

export const BITCOIN_HISTORY_LIMITS = {
  pageSize: 25,
  maxTransactions: 1000,
  maxRounds: 40,
  ttlMs: 30 * 60_000,
  maxCollectionBytes: 2_000_000,
  maxRequests: 5,
  maxDurationMs: 30_000,
  maxResponseBytes: 512_000,
  maxTotalBytes: 2_000_000,
} as const;
export const BITCOIN_HISTORY_NOTICE =
  "입력한 Bitcoin 주소의 이전 확정 거래를 25건씩 최대 1,000건 확인해요. 잔액과 미확정 거래는 최초 조회 시점 그대로예요. 제공처가 반환한 범위이며, 지갑 전체 내역이나 암호학적 증명을 확인한 결과는 아니에요.";
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const height = z.string().regex(/^(0|[1-9]\d{0,15})$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const chain = z.string().regex(/^[a-f0-9]{32}$/);
export const bitcoinHistoryRequestSchema = bitcoinWalletRequestSchema
  .extend({ continuation: z.string().min(1).max(8192).optional() })
  .strict();
export type BitcoinHistoryRequest = z.infer<typeof bitcoinHistoryRequestSchema>;
export const bitcoinHistoryAnchorSchema = z
  .object({ hash, height, time: z.string().datetime() })
  .strict();
export const bitcoinHistoryCheckpointSchema = z
  .object({
    scope: bitcoinWalletRequestSchema,
    anchor: bitcoinHistoryAnchorSchema,
    cursor: z
      .object({
        txid: hash,
        blockHash: hash,
        blockHeight: height,
        fingerprint: hash,
      })
      .strict(),
    count: integer.min(25).max(975),
    round: integer.min(1).max(39),
    startedAt: integer,
    expiresAt: integer,
  })
  .strict()
  .superRefine((c, ctx) => {
    if (
      !height.safeParse(c.cursor.blockHeight).success ||
      !height.safeParse(c.anchor.height).success
    )
      return;
    if (
      c.count !== c.round * 25 ||
      c.expiresAt !== c.startedAt + BITCOIN_HISTORY_LIMITS.ttlMs ||
      !isNormalizedBitcoinScope(c.scope) ||
      BigInt(c.cursor.blockHeight) > BigInt(c.anchor.height) ||
      (c.cursor.blockHeight === c.anchor.height) !==
        (c.cursor.blockHash === c.anchor.hash)
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Invalid Bitcoin checkpoint",
      });
  });
export type BitcoinHistoryCheckpoint = z.infer<
  typeof bitcoinHistoryCheckpointSchema
>;
export const bitcoinHistoryProgressSchema = z
  .object({
    chain,
    round: integer.min(1).max(40),
    previousCount: integer.max(975),
    totalCount: integer.max(1000),
    startedAt: integer,
    expiresAt: integer,
    continuation: z.string().min(1).max(8192).nullable(),
    state: z.enum(["more", "provider-end", "limit", "unavailable"]),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (
      p.expiresAt !== p.startedAt + BITCOIN_HISTORY_LIMITS.ttlMs ||
      p.previousCount !== (p.round - 1) * 25 ||
      p.totalCount < p.previousCount ||
      p.totalCount > p.previousCount + 25 ||
      (p.state === "more") !== (p.continuation !== null) ||
      (p.state === "more" &&
        (p.totalCount !== p.round * 25 ||
          p.round >= 40 ||
          p.totalCount >= 1000)) ||
      (p.state === "provider-end" && p.totalCount === p.previousCount + 25) ||
      (p.state === "limit" && p.totalCount !== 1000)
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Invalid Bitcoin progress",
      });
  });
export type BitcoinHistoryProgress = z.infer<
  typeof bitcoinHistoryProgressSchema
>;
const pageMetrics = {
  cursor: hash.nullable(),
  fetchedAt: z.string().datetime(),
  requests: integer.min(1).max(7),
  responseBytes: integer.max(BITCOIN_HISTORY_LIMITS.maxTotalBytes),
  durationMs: integer.max(BITCOIN_HISTORY_LIMITS.maxDurationMs),
};
export const bitcoinHistoryPageSchema = z
  .object({
    ...pageMetrics,
    transactions: z.array(bitcoinWalletTransactionSchema).max(25),
  })
  .strict();
export type BitcoinHistoryPage = z.infer<typeof bitcoinHistoryPageSchema>;
export const bitcoinHistoryPageMetadataSchema = z
  .object({
    ...pageMetrics,
    count: integer.max(25),
    firstTxid: hash.nullable(),
    lastTxid: hash.nullable(),
    round: integer.min(1).max(40),
    previousCount: integer.max(975),
    totalCount: integer.max(1000),
  })
  .strict();
export type BitcoinHistoryPageMetadata = z.infer<
  typeof bitcoinHistoryPageMetadataSchema
>;

/** Canonical ordering preserves exact string values and array/provider ordering. */
export function bitcoinHistoryFingerprintText(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map(bitcoinHistoryFingerprintText).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(
        ([k, v]) => `${JSON.stringify(k)}:${bitcoinHistoryFingerprintText(v)}`,
      )
      .join(",")}}`;
  return JSON.stringify(value) ?? "undefined";
}
export function isNormalizedBitcoinScope(
  scope: BitcoinHistoryRequest,
): boolean {
  return (
    scope.address === scope.address.trim() &&
    (!/^bc1/i.test(scope.address) ||
      scope.address === scope.address.toLowerCase())
  );
}
export function sameBitcoinHistoryScope(
  a: BitcoinHistoryRequest,
  b: BitcoinHistoryRequest,
): boolean {
  const address = (v: string) =>
    /^bc1/i.test(v.trim()) ? v.trim().toLowerCase() : v.trim();
  return (
    a.ownerId === b.ownerId &&
    a.network === b.network &&
    a.brand === b.brand &&
    address(a.address) === address(b.address)
  );
}
export function bitcoinHistoryAnchor(snapshot: BitcoinWalletResult) {
  return {
    hash: snapshot.tip.beforeHash,
    height: snapshot.tip.beforeHeight,
    time: snapshot.tip.beforeTime,
  };
}
/** Height is only a coarse check. Equal-height transactions keep provider order. */
export function bitcoinHistoryRowsAreOrdered(
  rows: readonly BitcoinWalletTransaction[],
  anchor: z.infer<typeof bitcoinHistoryAnchorSchema>,
  upperHeight = anchor.height,
): boolean {
  if (
    !bitcoinHistoryAnchorSchema.safeParse(anchor).success ||
    !height.safeParse(upperHeight).success
  )
    return false;
  let previous = BigInt(upperHeight);
  const seen = new Set<string>(),
    blocks = new Map<string, string>();
  for (const row of rows) {
    const status = row.status;
    if (
      !status.confirmed ||
      status.blockHeight === null ||
      status.blockHash === null ||
      status.blockTime === null ||
      !height.safeParse(status.blockHeight).success ||
      seen.has(row.txid)
    )
      return false;
    const current = BigInt(status.blockHeight);
    if (
      current > previous ||
      current > BigInt(anchor.height) ||
      (status.blockHeight === anchor.height) !==
        (status.blockHash === anchor.hash) ||
      (blocks.has(status.blockHeight) &&
        blocks.get(status.blockHeight) !== status.blockHash)
    )
      return false;
    previous = current;
    seen.add(row.txid);
    blocks.set(status.blockHeight, status.blockHash);
  }
  return true;
}
function initialCanContinue(
  snapshot: BitcoinWalletResult,
  rows: readonly BitcoinWalletTransaction[],
): boolean {
  const page = snapshot.history.confirmedPage;
  return (
    !snapshot.tip.changedDuringRead &&
    page.state === "available" &&
    page.skipped === 0 &&
    page.issues.length === 0 &&
    bitcoinHistoryRowsAreOrdered(rows, bitcoinHistoryAnchor(snapshot))
  );
}
export const bitcoinHistoryBatchSchema = z
  .object({
    snapshot: bitcoinWalletResultSchema.nullable(),
    scope: bitcoinWalletRequestSchema,
    anchor: bitcoinHistoryAnchorSchema,
    page: bitcoinHistoryPageSchema,
    progress: bitcoinHistoryProgressSchema,
  })
  .strict()
  .superRefine((b, ctx) => {
    const bad = () =>
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Inconsistent Bitcoin history batch",
      });
    const p = b.progress,
      rows = b.page.transactions,
      fetched = Date.parse(b.page.fetchedAt);
    if (
      !isNormalizedBitcoinScope(b.scope) ||
      p.totalCount !== p.previousCount + rows.length ||
      fetched < p.startedAt ||
      fetched - b.page.durationMs < p.startedAt ||
      fetched - b.page.durationMs >= p.expiresAt ||
      (p.state === "more" && fetched >= p.expiresAt) ||
      rows.some((tx) => !tx.status.confirmed) ||
      new Set(rows.map((tx) => tx.txid)).size !== rows.length
    )
      bad();
    if (b.snapshot !== null) {
      const s = b.snapshot,
        confirmed = s.history.transactions.filter((tx) => tx.status.confirmed);
      if (
        p.round !== 1 ||
        p.previousCount !== 0 ||
        b.page.cursor !== null ||
        !sameBitcoinHistoryScope(s.scope, b.scope) ||
        bitcoinHistoryFingerprintText(b.anchor) !==
          bitcoinHistoryFingerprintText(bitcoinHistoryAnchor(s)) ||
        bitcoinHistoryFingerprintText(confirmed) !==
          bitcoinHistoryFingerprintText(rows) ||
        b.page.fetchedAt !== s.fetchedAt ||
        b.page.requests !== s.stats.requests ||
        b.page.responseBytes !== s.stats.responseBytes ||
        b.page.durationMs !== s.stats.durationMs ||
        (p.state !== "unavailable" && !initialCanContinue(s, rows))
      )
        bad();
    } else if (
      p.round <= 1 ||
      b.page.cursor === null ||
      b.page.requests !== 5 ||
      !bitcoinHistoryRowsAreOrdered(rows, b.anchor) ||
      rows.some((tx) => tx.txid === b.page.cursor)
    )
      bad();
  });
export type BitcoinHistoryBatch = z.infer<typeof bitcoinHistoryBatchSchema>;
export type BitcoinHistoryDraft = Omit<BitcoinHistoryBatch, "progress"> & {
  progress: Omit<BitcoinHistoryProgress, "continuation">;
};
export type BitcoinHistoryActionResult =
  | { ok: true; result: BitcoinHistoryBatch }
  | {
      ok: false;
      error: string;
      retryAt?: number;
      invalidatePrevious?: boolean;
    };

export const bitcoinHistoryCollectionSchema = z
  .object({
    snapshot: bitcoinWalletResultSchema,
    confirmedTransactions: z.array(bitcoinWalletTransactionSchema).max(1000),
    pages: z.array(bitcoinHistoryPageMetadataSchema).min(1).max(40),
    progress: bitcoinHistoryProgressSchema,
  })
  .strict()
  .superRefine((c, ctx) => {
    const bad = () =>
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Inconsistent Bitcoin history collection",
      });
    const initial = c.snapshot.history.transactions.filter(
        (tx) => tx.status.confirmed,
      ),
      p = c.progress;
    if (
      c.pages.length !== p.round ||
      c.confirmedTransactions.length !== p.totalCount ||
      bitcoinHistoryFingerprintText(
        c.confirmedTransactions.slice(0, initial.length),
      ) !== bitcoinHistoryFingerprintText(initial) ||
      new Set(c.confirmedTransactions.map((tx) => tx.txid)).size !==
        c.confirmedTransactions.length ||
      c.confirmedTransactions.some(
        (tx) =>
          !tx.status.confirmed ||
          tx.legs.some(
            (leg) => leg.scriptpubkey !== c.snapshot.address.scriptpubkey,
          ),
      ) ||
      c.snapshot.history.transactions.some(
        (tx) =>
          !tx.status.confirmed &&
          c.confirmedTransactions.some((row) => row.txid === tx.txid),
      )
    )
      bad();
    const first = c.pages[0];
    if (
      !first ||
      first.count !== initial.length ||
      first.fetchedAt !== c.snapshot.fetchedAt ||
      first.requests !== c.snapshot.stats.requests ||
      first.responseBytes !== c.snapshot.stats.responseBytes ||
      first.durationMs !== c.snapshot.stats.durationMs
    )
      bad();
    if (
      (p.round > 1 || p.state !== "unavailable") &&
      (!initialCanContinue(c.snapshot, initial) ||
        !bitcoinHistoryRowsAreOrdered(
          c.confirmedTransactions,
          bitcoinHistoryAnchor(c.snapshot),
        ))
    )
      bad();
    let offset = 0,
      cursor: string | null = null,
      previousFetched = p.startedAt;
    for (let i = 0; i < c.pages.length; i++) {
      const page = c.pages[i],
        rows = c.confirmedTransactions.slice(offset, offset + page.count),
        fetched = Date.parse(page.fetchedAt);
      if (
        page.round !== i + 1 ||
        page.previousCount !== offset ||
        page.totalCount !== offset + rows.length ||
        page.count !== rows.length ||
        page.cursor !== cursor ||
        page.firstTxid !== (rows[0]?.txid ?? null) ||
        page.lastTxid !== (rows.at(-1)?.txid ?? null) ||
        (i < c.pages.length - 1 && page.count !== 25) ||
        (i > 0 && page.requests !== 5) ||
        fetched - page.durationMs < previousFetched ||
        fetched - page.durationMs >= p.expiresAt
      )
        bad();
      offset += rows.length;
      cursor = rows.at(-1)?.txid ?? cursor;
      previousFetched = fetched;
    }
    if (
      offset !== p.totalCount ||
      c.pages.at(-1)?.previousCount !== p.previousCount ||
      (p.state === "more" && previousFetched >= p.expiresAt) ||
      new TextEncoder().encode(JSON.stringify(c)).byteLength >
        BITCOIN_HISTORY_LIMITS.maxCollectionBytes
    )
      bad();
  });
export type BitcoinHistoryCollection = z.infer<
  typeof bitcoinHistoryCollectionSchema
>;
/** Only server-verified action batches received for this UI run may enter here.
 * Start a new run with previous=null. A failed merge never mutates the old run. */
export function mergeBitcoinHistory(
  previous: BitcoinHistoryCollection | null,
  rawNext: BitcoinHistoryBatch,
): BitcoinHistoryCollection {
  const fail = (): never => {
    throw new Error(
      "이어 받은 Bitcoin 기록이 기존 조회와 일치하지 않아요. 기존 결과는 유지했어요.",
    );
  };
  const parsed = bitcoinHistoryBatchSchema.safeParse(rawNext);
  if (!parsed.success) return fail();
  const next = parsed.data,
    old =
      previous === null
        ? null
        : bitcoinHistoryCollectionSchema.safeParse(previous);
  if (old !== null && !old.success) return fail();
  const prior = old?.success ? old.data : null;
  if (prior) {
    const p = prior.progress,
      n = next.progress;
    if (
      next.snapshot !== null ||
      !sameBitcoinHistoryScope(prior.snapshot.scope, next.scope) ||
      bitcoinHistoryFingerprintText(bitcoinHistoryAnchor(prior.snapshot)) !==
        bitcoinHistoryFingerprintText(next.anchor) ||
      p.chain !== n.chain ||
      p.startedAt !== n.startedAt ||
      p.expiresAt !== n.expiresAt ||
      p.state !== "more" ||
      !p.continuation ||
      n.round !== p.round + 1 ||
      n.previousCount !== prior.confirmedTransactions.length ||
      next.page.cursor !== prior.confirmedTransactions.at(-1)?.txid ||
      !bitcoinHistoryRowsAreOrdered(
        next.page.transactions,
        next.anchor,
        prior.confirmedTransactions.at(-1)!.status.blockHeight!,
      )
    )
      return fail();
  } else if (next.snapshot === null || next.progress.round !== 1) return fail();
  const rows = next.page.transactions;
  const page = {
    cursor: next.page.cursor,
    fetchedAt: next.page.fetchedAt,
    requests: next.page.requests,
    responseBytes: next.page.responseBytes,
    durationMs: next.page.durationMs,
    count: rows.length,
    firstTxid: rows[0]?.txid ?? null,
    lastTxid: rows.at(-1)?.txid ?? null,
    round: next.progress.round,
    previousCount: next.progress.previousCount,
    totalCount: next.progress.totalCount,
  };
  const result = bitcoinHistoryCollectionSchema.safeParse({
    snapshot: prior?.snapshot ?? next.snapshot,
    confirmedTransactions: [...(prior?.confirmedTransactions ?? []), ...rows],
    pages: [...(prior?.pages ?? []), page],
    progress: next.progress,
  });
  if (!result.success) return fail();
  return result.data;
}
export function bitcoinHistoryJson(input: BitcoinHistoryCollection): string {
  const c = bitcoinHistoryCollectionSchema.parse(input);
  const { continuation: _continuation, ...progress } = c.progress;
  return JSON.stringify(
    {
      ...c,
      progress,
      notice: BITCOIN_HISTORY_NOTICE,
      completeness: "unverified",
      taxImport: false,
    },
    null,
    2,
  );
}
export function bitcoinHistoryCsv(input: BitcoinHistoryCollection): string {
  const c = bitcoinHistoryCollectionSchema.parse(input),
    { continuation: _continuation, ...progress } = c.progress;
  const rows: unknown[][] = [
    ["owner_id", c.snapshot.ownerId],
    ["scope", JSON.stringify(c.snapshot.scope)],
    ["anchor", JSON.stringify(bitcoinHistoryAnchor(c.snapshot))],
    ["notice", BITCOIN_HISTORY_NOTICE],
    ["initial_requested_at", c.snapshot.requestedAt],
    ["initial_fetched_at", c.snapshot.fetchedAt],
    ["source", JSON.stringify(c.snapshot.source)],
    ["initial_holdings", JSON.stringify(c.snapshot.holdings)],
    [
      "initial_history_coverage",
      JSON.stringify({
        confirmed: c.snapshot.history.confirmedPage,
        mempool: c.snapshot.history.mempoolPage,
      }),
    ],
    ["pages", JSON.stringify(c.pages)],
    ["progress", JSON.stringify(progress)],
    ["completeness", "unverified"],
    ["tax_import", false],
    [],
    [
      "txid",
      "collection",
      "received_sats",
      "spent_sats",
      "net_sats",
      "whole_transaction_fee_sats",
      "source_json",
    ],
    ...c.confirmedTransactions.map((tx) => [
      tx.txid,
      "confirmed",
      tx.receivedSats,
      tx.spentSats,
      tx.netSats,
      tx.feeSats,
      JSON.stringify(tx),
    ]),
    ...c.snapshot.history.transactions
      .filter((tx) => !tx.status.confirmed)
      .map((tx) => [
        tx.txid,
        "initial-mempool",
        tx.receivedSats,
        tx.spentSats,
        tx.netSats,
        tx.feeSats,
        JSON.stringify(tx),
      ]),
  ];
  const cell = (value: unknown) => {
    let s = String(value ?? "");
    if (/^\s*[=+@\d.-]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  };
  return "\uFEFF" + rows.map((row) => row.map(cell).join(",")).join("\r\n");
}
