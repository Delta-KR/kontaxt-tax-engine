import { z } from 'zod';
import { EVM_DEX_NETWORKS, EVM_V3_DEPLOYMENTS, EVM_V3_PROTOCOLS } from './evm-deployments';
import { formatHoldingAmount } from '../wallet/holdings';

export const EVM_SWAPS_LIMITS = { maxTransactions: 5, maxPoolChecks: 3, maxRpcCalls: 40, maxDurationMs: 30_000, maxResponseBytes: 512_000, maxTotalBytes: 2_000_000 } as const;
export const EVM_SWAPS_NOTICE = '최근 발신 거래 한 페이지에서 기간에 맞는 최대 5건을 확인해요. 선택한 거래소의 공식 풀 기록과 지갑의 ERC-20 이동을 따로 보여 드려요. 전체 교환 내역이나 실제 매수·매도 금액을 확정한 결과는 아니에요.';
const address = z.string().regex(/^0x[0-9a-f]{40}$/);
const hash = z.string().regex(/^0x[0-9a-f]{64}$/);
const uint = z.string().refine((value) => /^(0|[1-9]\d{0,77})$/.test(value) && BigInt(value) < 2n ** 256n);
const uint128 = z.string().refine((value) => /^(0|[1-9]\d{0,38})$/.test(value) && BigInt(value) < 2n ** 128n);
const sint = z.string().refine((value) => /^(0|-?[1-9]\d{0,76})$/.test(value) && BigInt(value) >= -(2n ** 255n) && BigInt(value) < 2n ** 255n);
const amount = z.string().max(336).regex(/^-?(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/).nullable();
const decimals = z.number().int().min(0).max(255).nullable();
const issueSchema = z.enum(['invalid-response', 'provider-unavailable', 'historical-state-unavailable', 'rate-limit', 'time-limit', 'byte-limit', 'request-limit', 'unregistered-pool', 'pool-limit', 'invalid-swap-log', 'metadata-unavailable']);
export type EvmSwapIssue = z.infer<typeof issueSchema>;
export const evmV3ProtocolSchema = z.enum(['uniswap-v3', 'pancakeswap-v3', 'aerodrome-slipstream']);
export const evmSwapsRequestSchema = z.object({
  ownerId: z.string().guid(), address: z.string().trim().regex(/^0x[0-9a-fA-F]{40}$/).transform((value) => value.toLowerCase()),
  network: z.enum(['ethereum', 'base']), protocol: evmV3ProtocolSchema,
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
}).strict().refine((scope) => EVM_V3_DEPLOYMENTS[scope.network][scope.protocol] !== null, 'Unsupported protocol network');
export type EvmSwapsRequest = z.infer<typeof evmSwapsRequestSchema>;
export function evmSwapsDateRange(scope: Pick<EvmSwapsRequest, 'startDate' | 'endDate'>, now = Date.now()) {
  const start = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const last = Date.parse(`${scope.endDate}T00:00:00+09:00`);
  const today = Math.floor((now + 9 * 3_600_000) / 86_400_000) * 86_400_000 - 9 * 3_600_000;
  const toDate = (time: number) => new Date(time + 9 * 3_600_000).toISOString().slice(0, 10);
  if (!Number.isFinite(start) || !Number.isFinite(last) || toDate(start) !== scope.startDate || toDate(last) !== scope.endDate
    || start > last || last >= today || start < today - 31 * 86_400_000 || last - start >= 31 * 86_400_000) return null;
  return { start, end: last + 86_400_000 };
}
export function formatSignedSwapAmount(raw: string, precision: number): string {
  sint.parse(raw);
  return raw.startsWith('-') ? `-${formatHoldingAmount(raw.slice(1), precision)}` : formatHoldingAmount(raw, precision);
}
const rawLogSchema = z.object({ address, topics: z.array(hash).max(4), data: z.string().regex(/^0x[0-9a-f]*$/).max(450), logIndex: uint }).strict();
const poolSwapSchema = z.object({
  sourceId: z.string().max(180), protocol: evmV3ProtocolSchema, logIndex: uint, pool: address, factory: address, token0: address, token1: address,
  feePips: z.number().int().min(0).max(16_777_215).nullable(), tickSpacing: z.number().int().min(1).max(16_383).nullable(), sender: address, recipient: address,
  amount0Raw: sint, amount1Raw: sint, decimals0: decimals, decimals1: decimals, amount0: amount, amount1: amount,
  sqrtPriceX96: uint, liquidity: uint, tick: z.number().int().min(-8_388_608).max(8_388_607),
  protocolFees: z.object({ token0Raw: uint128, token1Raw: uint128, amountsRepresent: z.literal('pool-protocol-fees'), walletAllocation: z.literal('not-attributed') }).strict().nullable(),
  basis: z.literal('factory-registered-pool-log'), amountsRepresent: z.literal('pool-balance-deltas'), raw: rawLogSchema,
}).strict().superRefine((swap, ctx) => {
  const abi = EVM_V3_PROTOCOLS[swap.protocol];
  if (swap.raw.topics[0] !== abi.swapTopic || swap.raw.topics.length !== 3 || swap.raw.data.length !== 2 + abi.swapDataWords * 64
    || (swap.protocolFees === null) !== (swap.protocol !== 'pancakeswap-v3')) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent protocol event' });
  if (swap.protocol === 'aerodrome-slipstream' ? swap.feePips !== null || swap.tickSpacing === null : swap.feePips === null || swap.tickSpacing !== null) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent pool registration key' });
  if (swap.protocolFees && /^0x[0-9a-f]{448}$/.test(swap.raw.data)
    && uint128.safeParse(swap.protocolFees.token0Raw).success && uint128.safeParse(swap.protocolFees.token1Raw).success
    && (BigInt(`0x${swap.raw.data.slice(322, 386)}`) !== BigInt(swap.protocolFees.token0Raw)
      || BigInt(`0x${swap.raw.data.slice(386, 450)}`) !== BigInt(swap.protocolFees.token1Raw))) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Protocol fees do not match source words' });
  if (!sint.safeParse(swap.amount0Raw).success || !sint.safeParse(swap.amount1Raw).success) return;
  for (const [raw, precision, formatted] of [[swap.amount0Raw, swap.decimals0, swap.amount0], [swap.amount1Raw, swap.decimals1, swap.amount1]] as const) {
    if (precision !== null && (!Number.isInteger(precision) || precision < 0 || precision > 255)) continue;
    if (formatted !== (precision === null ? null : formatSignedSwapAmount(raw, precision))) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent pool amount' });
  }
});
export type EvmPoolSwap = z.infer<typeof poolSwapSchema>;
const transferSchema = z.object({
  sourceId: z.string().max(180), logIndex: uint, token: address, from: address, to: address,
  direction: z.enum(['in', 'out', 'self']), rawAmount: uint, decimals, amount,
  attribution: z.literal('not-attributed-to-pools'), raw: rawLogSchema,
}).strict().superRefine((transfer, ctx) => {
  if (!uint.safeParse(transfer.rawAmount).success || (transfer.decimals !== null && (!Number.isInteger(transfer.decimals) || transfer.decimals < 0 || transfer.decimals > 255))) return;
  if (transfer.amount !== (transfer.decimals === null ? null : formatHoldingAmount(transfer.rawAmount, transfer.decimals))) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent transfer amount' });
});
export type EvmWalletTransfer = z.infer<typeof transferSchema>;
const transactionSchema = z.object({
  hash, blockNumber: uint, blockHash: hash, transactionIndex: uint, timestamp: z.string().datetime(), from: address, to: address.nullable(),
  executionStatus: z.enum(['success', 'failed']), swapStatus: z.enum(['verified-pools', 'no-v3-swap', 'unverified']),
  poolSwaps: z.array(poolSwapSchema).max(30), walletTransfers: z.array(transferSchema).max(100),
  unverifiedSwapLogs: z.array(z.object({ logIndex: uint, pool: address, reason: issueSchema }).strict()).max(256),
  transferCoverage: z.enum(['receipt-erc20-logs', 'partial-invalid-logs']), walletLegAlignment: z.literal('not-attributed-to-pools'),
  feeComponents: z.object({ gasUsed: uint, effectiveGasPriceWei: uint, executionFeeWei: uint, l1FeeWei: uint.nullable(), blobFeeWei: uint.nullable(), totalFeeWei: z.null(), basis: z.literal('receipt-components-only') }).strict(),
  raw: z.object({ transactionValueHex: z.string().regex(/^0x[0-9a-f]+$/).max(66), gasUsedHex: z.string().regex(/^0x[0-9a-f]+$/).max(66), effectiveGasPriceHex: z.string().regex(/^0x[0-9a-f]+$/).max(66) }).strict(),
}).strict();
export type EvmSwapTransaction = z.infer<typeof transactionSchema>;
export const evmSwapsResultSchema = z.object({
  version: z.literal('2026-09-10.2'), ownerId: z.string().guid(), scope: evmSwapsRequestSchema, requestedAt: z.string().datetime(), fetchedAt: z.string().datetime(),
  status: z.literal('partial'), ownership: z.literal('not-verified'), valuation: z.null(), taxImport: z.literal(false),
  source: z.object({ rpcUrl: z.string().url(), indexerUrl: z.string().url(), factory: address.nullable(), factories: z.array(address).min(1).max(3), deploymentSource: z.string().url(), independentVerification: z.literal(false) }).strict(),
  snapshot: z.object({ number: uint, hash, timestamp: z.string().datetime(), basis: z.literal('rpc-finalized'), hashRechecked: z.literal(true) }).strict(),
  coverage: z.object({
    basis: z.literal('latest-outgoing-page-local-date-filter'), completeness: z.literal('unverified'), atomicity: z.literal('per-transaction-not-atomic'),
    pageItems: z.number().int().min(0).max(50), matchingCandidates: z.number().int().min(0).max(50), selectedCount: z.number().int().min(0).max(5),
    outsideWindow: z.number().int().min(0).max(50), skippedItems: z.number().int().min(0).max(50), hasMore: z.boolean().nullable(),
    failedCount: z.number().int().min(0).max(5), noSwapCount: z.number().int().min(0).max(5), verifiedSwapCount: z.number().int().min(0).max(5),
    reasons: z.array(issueSchema).max(12),
  }).strict(),
  transactions: z.array(transactionSchema).max(5),
  unverifiedCandidates: z.array(z.object({ hash, reason: issueSchema }).strict()).max(5),
  stats: z.object({ rpcCalls: z.number().int().min(2).max(40), httpRequests: z.number().int().min(1).max(41), responseBytes: z.number().int().min(0).max(2_000_000), durationMs: z.number().int().min(0).max(30_000) }).strict(),
}).strict().superRefine((result, ctx) => {
  const issue = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent DEX evidence scope' });
  const network = EVM_DEX_NETWORKS[result.scope.network]; const deployment = EVM_V3_DEPLOYMENTS[result.scope.network][result.scope.protocol];
  if (!deployment) { issue(); return; }
  const range = evmSwapsDateRange(result.scope, Date.parse(result.requestedAt));
  if (Date.parse(result.fetchedAt) < Date.parse(result.requestedAt) || Date.parse(result.fetchedAt) - Date.parse(result.requestedAt) > 30_000) issue();
  if (!range || result.ownerId !== result.scope.ownerId || result.source.rpcUrl !== network.rpcUrl || result.source.indexerUrl !== network.indexerUrl
    || result.source.factory !== deployment.factory || result.source.deploymentSource !== deployment.source
    || JSON.stringify(result.source.factories) !== JSON.stringify(deployment.factories)) issue();
  if (result.transactions.length + result.unverifiedCandidates.length !== result.coverage.selectedCount
    || result.coverage.selectedCount > result.coverage.matchingCandidates
    || result.coverage.failedCount !== result.transactions.filter((tx) => tx.executionStatus === 'failed').length
    || result.coverage.noSwapCount !== result.transactions.filter((tx) => tx.executionStatus === 'success' && tx.swapStatus === 'no-v3-swap').length
    || result.coverage.verifiedSwapCount !== result.transactions.filter((tx) => tx.poolSwaps.length > 0).length) issue();
  const hashes = [...result.transactions.map((tx) => tx.hash), ...result.unverifiedCandidates.map((tx) => tx.hash)];
  if (new Set(hashes).size !== hashes.length) issue();
  for (const tx of result.transactions) {
    if (tx.from !== result.scope.address || (range && (Date.parse(tx.timestamp) < range.start || Date.parse(tx.timestamp) >= range.end))
      || (tx.executionStatus === 'failed' && (tx.poolSwaps.length > 0 || tx.walletTransfers.length > 0))) issue();
    for (const swap of tx.poolSwaps) if (swap.protocol !== result.scope.protocol || !(deployment.factories as readonly string[]).includes(swap.factory) || swap.sourceId !== `${network.chainId}:${tx.hash}:swap:${swap.logIndex}` || swap.raw.address !== swap.pool) issue();
    for (const leg of tx.walletTransfers) {
      const expected = leg.from === result.scope.address ? (leg.to === result.scope.address ? 'self' : 'out') : leg.to === result.scope.address ? 'in' : null;
      if (leg.direction !== expected || leg.sourceId !== `${network.chainId}:${tx.hash}:transfer:${leg.logIndex}` || leg.raw.address !== leg.token) issue();
    }
  }
});
export type EvmSwapsResult = z.infer<typeof evmSwapsResultSchema>;
export type EvmSwapsActionResult = { ok: true; result: EvmSwapsResult } | { ok: false; error: string };
export function evmSwapsJson(result: EvmSwapsResult): string { return JSON.stringify(evmSwapsResultSchema.parse(result), null, 2); }
export function evmSwapsCsv(raw: EvmSwapsResult): string {
  const result = evmSwapsResultSchema.parse(raw);
  const rows: unknown[][] = [
    ['owner_id', result.ownerId], ['address', result.scope.address], ['network', result.scope.network], ['protocol', result.scope.protocol],
    ['start_date_kst_inclusive', result.scope.startDate], ['end_date_kst_inclusive', result.scope.endDate], ['requested_at', result.requestedAt], ['fetched_at', result.fetchedAt],
    ['coverage', JSON.stringify(result.coverage)], ['tax_import', 'false'], ['valuation', 'not-provided'], ['notice', EVM_SWAPS_NOTICE], [],
    ['record_kind', 'transaction_hash', 'block_hash', 'timestamp', 'source_record_json'],
    ...result.transactions.flatMap((tx) => [
      ['transaction', tx.hash, tx.blockHash, tx.timestamp, JSON.stringify({ ...tx, poolSwaps: undefined, walletTransfers: undefined })],
      ...tx.poolSwaps.map((swap) => ['pool_swap', tx.hash, tx.blockHash, tx.timestamp, JSON.stringify(swap)]),
      ...tx.walletTransfers.map((leg) => ['wallet_transfer', tx.hash, tx.blockHash, tx.timestamp, JSON.stringify(leg)]),
    ]),
    ...result.unverifiedCandidates.map((candidate) => ['unverified_candidate', candidate.hash, '', '', JSON.stringify(candidate)]),
  ];
  const cell = (value: unknown) => { let text = String(value ?? ''); if (/^[\s]*[=+@-]/.test(text)) text = `'${text}`; return `"${text.replace(/"/g, '""')}"`; };
  return '\uFEFF' + rows.map((row) => row.map(cell).join(',')).join('\r\n');
}
