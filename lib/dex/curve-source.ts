import { z } from 'zod';
import { EVM_DEX_NETWORKS, ERC20_TRANSFER_TOPIC } from './evm-deployments';
import { formatHoldingAmount } from '../wallet/holdings';

export const CURVE_SOURCE_LIMITS = { maxTransactions: 3, maxPoolChecks: 3, maxRpcCalls: 40, maxDurationMs: 30_000, maxResponseBytes: 512_000, maxTotalBytes: 2_000_000 } as const;
export const CURVE_SOURCE_NOTICE = '입력한 거래 해시 최대 3건에서 확인된 Curve 풀 기록과 지갑의 토큰 이동을 따로 보여 드려요. 일부 StableSwap NG 풀만 확인하며, 지갑의 전체 교환 내역이나 실제 매수·매도 금액을 확정한 결과는 아니에요.';
const revision = '911b5b45e4edafda96a74ec5f464a673c380456c';
export const CURVE_SOURCE_DEPLOYMENTS = {
  ethereum: { factory: '0x6a8cbed756804b16e05e741edabd5cb544ae21bf', plainImplementation: '0xdcc91f930b42619377c200ba05b7513f2958b202' },
  base: { factory: '0xd2002373543ce3527023c75e7518c274a51ce712', plainImplementation: '0xf3a6aa40cf048a3960e9664847e9a7be025a390a' },
} as const;
export const CURVE_SOURCE_REVISION = revision;
export const CURVE_SOURCE_DEPLOYMENT_URL = `https://github.com/curvefi/stableswap-ng/blob/${revision}/scripts/deployments.py`;
export const CURVE_SOURCE_ABI_URL = `https://github.com/curvefi/stableswap-ng/blob/${revision}/contracts/main/CurveStableSwapNG.vy`;
// TokenExchange(address,int128,uint256,int128,uint256); buyer is msg.sender, not the receiver.
export const CURVE_EXCHANGE_TOPIC = '0x8b3e96f2b889fa771c53c981b40daf005f63f637f1869f707052d15a3dd97140';
export const CURVE_SOURCE_SELECTORS = { implementation: '0x510d98a4', isMeta: '0xe4d332a9', nCoins: '0x940494f1', coins: '0x9ac90d3d', assetTypes: '0xa80f2464', decimals: '0x52b51555' } as const;
const address = z.string().regex(/^0x[0-9a-f]{40}$/);
const hash = z.string().regex(/^0x[0-9a-f]{64}$/);
const uint = z.string().refine((value) => /^(0|[1-9]\d{0,77})$/.test(value) && BigInt(value) < 2n ** 256n);
const amount = z.string().max(336).regex(/^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/).nullable();
const decimals = z.number().int().min(0).max(255).nullable();
const wordHex = z.string().regex(/^0x[0-9a-f]{64}$/);
const arrayHex = z.string().regex(/^0x[0-9a-f]*$/).max(642);
const issueSchema = z.enum(['invalid-response', 'provider-unavailable', 'historical-state-unavailable', 'rate-limit', 'time-limit', 'byte-limit', 'request-limit', 'unregistered-pool', 'unsupported-pool', 'pool-limit', 'invalid-exchange-log', 'metadata-unavailable', 'address-not-observed']);
export type CurveSourceIssue = z.infer<typeof issueSchema>;
export const curveSourceRequestSchema = z.object({
  ownerId: z.string().guid(), address: z.string().trim().regex(/^0x[0-9a-fA-F]{40}$/).transform((value) => value.toLowerCase()),
  network: z.enum(['ethereum', 'base']), protocol: z.literal('curve-stableswap-ng'),
  transactionHashes: z.array(z.string().trim().regex(/^0x[0-9a-fA-F]{64}$/).transform((value) => value.toLowerCase())).min(1).max(3).refine((values) => new Set(values).size === values.length),
}).strict();
export type CurveSourceRequest = z.infer<typeof curveSourceRequestSchema>;
const rawLog = z.object({ address, topics: z.array(hash).max(4), data: z.string().regex(/^0x[0-9a-f]*$/).max(258), logIndex: uint }).strict();
const poolSchema = z.object({
  factory: address, implementation: address, nCoins: z.number().int().min(2).max(8), coins: z.array(address).min(2).max(8),
  assetTypes: z.array(z.literal(0)).min(2).max(8), decimals: z.array(decimals).min(2).max(8),
  isMeta: z.literal(false), classification: z.literal('factory-declared-standard-erc20'), decimalsBasis: z.literal('factory-registration'),
  raw: z.object({ implementation: wordHex, isMeta: wordHex, nCoins: wordHex, coins: arrayHex, assetTypes: arrayHex, decimals: arrayHex.nullable() }).strict(),
}).strict().superRefine((pool, ctx) => {
  const issue = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent factory registration evidence' });
  if (!Number.isInteger(pool.nCoins) || pool.nCoins < 2 || pool.nCoins > 8) return;
  const word = (value: bigint) => value.toString(16).padStart(64, '0');
  const prefix = `0x${word(32n)}${word(BigInt(pool.nCoins))}`;
  if (pool.raw.implementation !== `0x${pool.implementation.slice(2).padStart(64, '0')}` || pool.raw.isMeta !== `0x${word(0n)}` || pool.raw.nCoins !== `0x${word(BigInt(pool.nCoins))}`
    || pool.coins.length !== pool.nCoins || pool.assetTypes.length !== pool.nCoins || pool.decimals.length !== pool.nCoins
    || pool.raw.coins !== prefix + pool.coins.map((coin) => coin.slice(2).padStart(64, '0')).join('') || pool.raw.assetTypes !== prefix + word(0n).repeat(pool.nCoins)) issue();
  if (pool.raw.decimals === null) { if (pool.decimals.some((value) => value !== null)) issue(); }
  else if (!pool.raw.decimals.startsWith(prefix) || !/^0x[0-9a-f]+$/.test(pool.raw.decimals) || pool.raw.decimals.length !== 2 + (pool.nCoins + 2) * 64) issue();
  else for (let i = 0; i < pool.nCoins; i++) {
    const value = BigInt(`0x${pool.raw.decimals.slice(130 + i * 64, 194 + i * 64)}`);
    if (pool.decimals[i] !== (value <= 255n ? Number(value) : null)) issue();
  }
});
export type CurvePoolEvidence = z.infer<typeof poolSchema>;
const exchangeSchema = z.object({
  sourceId: z.string().max(180), logIndex: uint, pool: address, buyer: address, buyerRole: z.literal('pool-caller-not-recipient'), receiver: z.null(),
  soldId: uint, boughtId: uint, soldToken: address, boughtToken: address, tokensSoldRaw: uint, tokensBoughtRaw: uint,
  soldDecimals: decimals, boughtDecimals: decimals, tokensSold: amount, tokensBought: amount, fee: z.null(),
  amountsRepresent: z.literal('pool-exchange-event'), walletAllocation: z.literal('not-attributed'), registration: poolSchema, raw: rawLog,
}).strict().superRefine((event, ctx) => {
  const issue = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent Curve source event' });
  if (!uint.safeParse(event.soldId).success || !uint.safeParse(event.boughtId).success || !uint.safeParse(event.tokensSoldRaw).success || !uint.safeParse(event.tokensBoughtRaw).success) return;
  const sold = BigInt(event.soldId); const bought = BigInt(event.boughtId); const p = event.registration;
  if (sold >= BigInt(p.nCoins) || bought >= BigInt(p.nCoins) || sold === bought) { issue(); return; }
  if (p.coins.length !== p.nCoins || new Set(p.coins).size !== p.nCoins || p.assetTypes.length !== p.nCoins || p.decimals.length !== p.nCoins
    || event.soldToken !== p.coins[Number(sold)] || event.boughtToken !== p.coins[Number(bought)]
    || event.soldDecimals !== p.decimals[Number(sold)] || event.boughtDecimals !== p.decimals[Number(bought)]) issue();
  if (event.raw.address !== event.pool || event.raw.logIndex !== event.logIndex || event.raw.topics.length !== 2 || event.raw.topics[0] !== CURVE_EXCHANGE_TOPIC || event.raw.topics[1] !== `0x${event.buyer.slice(2).padStart(64, '0')}` || !/^0x[0-9a-f]{256}$/.test(event.raw.data)) issue();
  else if (event.raw.data.slice(2).match(/.{64}/g)!.map((word) => BigInt(`0x${word}`).toString()).join(',') !== [event.soldId, event.tokensSoldRaw, event.boughtId, event.tokensBoughtRaw].join(',')) issue();
  for (const [raw, precision, formatted] of [[event.tokensSoldRaw, event.soldDecimals, event.tokensSold], [event.tokensBoughtRaw, event.boughtDecimals, event.tokensBought]] as const) {
    if (precision !== null && (!Number.isInteger(precision) || precision < 0 || precision > 255)) continue;
    if (formatted !== (precision === null ? null : formatHoldingAmount(raw, precision))) issue();
  }
});
export type CurvePoolExchange = z.infer<typeof exchangeSchema>;
const transferSchema = z.object({ sourceId: z.string().max(180), logIndex: uint, token: address, from: address, to: address, direction: z.enum(['in', 'out', 'self']), rawAmount: uint,
  decimals, amount, attribution: z.literal('not-attributed-to-pools'), raw: rawLog,
}).strict().superRefine((leg, ctx) => {
  if (!uint.safeParse(leg.rawAmount).success || (leg.decimals !== null && (!Number.isInteger(leg.decimals) || leg.decimals < 0 || leg.decimals > 255))) return;
  if (leg.amount !== (leg.decimals === null ? null : formatHoldingAmount(leg.rawAmount, leg.decimals)) || leg.raw.logIndex !== leg.logIndex || leg.raw.address !== leg.token
    || leg.raw.data !== `0x${BigInt(leg.rawAmount).toString(16).padStart(64, '0')}` || JSON.stringify(leg.raw.topics) !== JSON.stringify([ERC20_TRANSFER_TOPIC, `0x${leg.from.slice(2).padStart(64, '0')}`, `0x${leg.to.slice(2).padStart(64, '0')}`])) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent transfer amount' });
});
export type CurveWalletTransfer = z.infer<typeof transferSchema>;
const transactionSchema = z.object({
  hash, blockNumber: uint, blockHash: hash, transactionIndex: uint, timestamp: z.string().datetime(), from: address, to: address.nullable(),
  relation: z.enum(['transaction-sender', 'erc20-transfer-party']), executionStatus: z.enum(['success', 'failed']), swapStatus: z.enum(['verified-pools', 'no-supported-exchange', 'unverified']),
  poolExchanges: z.array(exchangeSchema).max(30), walletTransfers: z.array(transferSchema).max(100),
  unverifiedSwapLogs: z.array(z.object({ logIndex: uint, pool: address, reason: issueSchema }).strict()).max(256),
  transferCoverage: z.enum(['receipt-erc20-logs', 'partial-invalid-logs']), walletLegAlignment: z.literal('not-attributed-to-pools'),
  feeComponents: z.object({ gasUsed: uint, effectiveGasPriceWei: uint, executionFeeWei: uint, l1FeeWei: uint.nullable(), blobFeeWei: uint.nullable(), totalFeeWei: z.null(), basis: z.literal('receipt-components-only'), payer: address }).strict(),
  raw: z.object({ transactionValueHex: z.string().regex(/^0x[0-9a-f]+$/).max(66), gasUsedHex: z.string().regex(/^0x[0-9a-f]+$/).max(66), effectiveGasPriceHex: z.string().regex(/^0x[0-9a-f]+$/).max(66) }).strict(),
}).strict();
export type CurveSourceTransaction = z.infer<typeof transactionSchema>;
export const curveSourceResultSchema = z.object({
  version: z.literal('2026-09-10.1'), ownerId: z.string().guid(), scope: curveSourceRequestSchema, requestedAt: z.string().datetime(), fetchedAt: z.string().datetime(),
  status: z.literal('partial'), ownership: z.literal('not-verified'), valuation: z.null(), taxImport: z.literal(false),
  source: z.object({ rpcUrl: z.string().url(), factory: address, plainImplementation: address, deploymentSource: z.literal(CURVE_SOURCE_DEPLOYMENT_URL), abiSource: z.literal(CURVE_SOURCE_ABI_URL), independentVerification: z.literal(false) }).strict(),
  snapshot: z.object({ number: uint, hash, timestamp: z.string().datetime(), basis: z.literal('rpc-finalized'), hashRechecked: z.literal(true) }).strict(),
  coverage: z.object({ basis: z.literal('supplied-transaction-hashes'), accountHistory: z.literal('not-discovered'), completeness: z.literal('unverified'), atomicity: z.literal('per-transaction-not-atomic'), poolScope: z.literal('pinned-plain-ng-standard-erc20'),
    selectedCount: z.number().int().min(1).max(3), failedCount: z.number().int().min(0).max(3), noSwapCount: z.number().int().min(0).max(3), verifiedSwapCount: z.number().int().min(0).max(3), reasons: z.array(issueSchema).max(13),
  }).strict(),
  transactions: z.array(transactionSchema).max(3), unverifiedTransactions: z.array(z.object({ hash, reason: issueSchema }).strict()).max(3),
  stats: z.object({ rpcCalls: z.number().int().min(2).max(40), httpRequests: z.number().int().min(1).max(40), responseBytes: z.number().int().min(0).max(2_000_000), durationMs: z.number().int().min(0).max(30_000) }).strict(),
}).strict().superRefine((result, ctx) => {
  const issue = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent Curve scope' });
  const network = EVM_DEX_NETWORKS[result.scope.network]; const deployment = CURVE_SOURCE_DEPLOYMENTS[result.scope.network];
  if (result.ownerId !== result.scope.ownerId || result.source.rpcUrl !== network.rpcUrl || result.source.factory !== deployment.factory || result.source.plainImplementation !== deployment.plainImplementation
    || Date.parse(result.fetchedAt) < Date.parse(result.requestedAt) || Date.parse(result.fetchedAt) - Date.parse(result.requestedAt) > 30_000) issue();
  const hashes = [...result.transactions.map((tx) => tx.hash), ...result.unverifiedTransactions.map((tx) => tx.hash)];
  if (new Set(hashes).size !== hashes.length || hashes.length !== result.scope.transactionHashes.length || hashes.some((hash) => !result.scope.transactionHashes.includes(hash)) || result.coverage.selectedCount !== hashes.length
    || result.coverage.failedCount !== result.transactions.filter((tx) => tx.executionStatus === 'failed').length || result.coverage.noSwapCount !== result.transactions.filter((tx) => tx.executionStatus === 'success' && tx.swapStatus === 'no-supported-exchange').length
    || result.coverage.verifiedSwapCount !== result.transactions.filter((tx) => tx.poolExchanges.length > 0).length) issue();
  for (const tx of result.transactions) {
    if ((tx.relation === 'transaction-sender') !== (tx.from === result.scope.address) || (tx.relation === 'erc20-transfer-party' && tx.walletTransfers.length === 0) || tx.feeComponents.payer !== tx.from
      || (tx.executionStatus === 'failed' && (tx.poolExchanges.length > 0 || tx.walletTransfers.length > 0))) issue();
    for (const event of tx.poolExchanges) if (event.registration.factory !== deployment.factory || event.registration.implementation !== deployment.plainImplementation || event.sourceId !== `${network.chainId}:${tx.hash}:curve:${event.logIndex}`) issue();
    for (const leg of tx.walletTransfers) {
      const expected = leg.from === result.scope.address ? (leg.to === result.scope.address ? 'self' : 'out') : leg.to === result.scope.address ? 'in' : null;
      if (leg.direction !== expected || leg.sourceId !== `${network.chainId}:${tx.hash}:transfer:${leg.logIndex}` || leg.raw.address !== leg.token) issue();
    }
  }
});
export type CurveSourceResult = z.infer<typeof curveSourceResultSchema>;
export type CurveSourceActionResult = { ok: true; result: CurveSourceResult } | { ok: false; error: string };
export function curveSourceJson(result: CurveSourceResult): string { return JSON.stringify(curveSourceResultSchema.parse(result), null, 2); }
export function curveSourceCsv(raw: CurveSourceResult): string {
  const result = curveSourceResultSchema.parse(raw);
  const rows: unknown[][] = [['owner_id', result.ownerId], ['address', result.scope.address], ['network', result.scope.network], ['protocol', result.scope.protocol], ['requested_at', result.requestedAt], ['fetched_at', result.fetchedAt], ['coverage', JSON.stringify(result.coverage)], ['notice', CURVE_SOURCE_NOTICE], [], ['record_kind', 'transaction_hash', 'block_hash', 'timestamp', 'source_record_json'],
    ...result.transactions.flatMap((tx) => [ ['transaction', tx.hash, tx.blockHash, tx.timestamp, JSON.stringify({ ...tx, poolExchanges: undefined, walletTransfers: undefined })], ...tx.poolExchanges.map((event) => ['pool_exchange', tx.hash, tx.blockHash, tx.timestamp, JSON.stringify(event)]), ...tx.walletTransfers.map((leg) => ['wallet_transfer', tx.hash, tx.blockHash, tx.timestamp, JSON.stringify(leg)]) ]),
    ...result.unverifiedTransactions.map((tx) => ['unverified_transaction', tx.hash, '', '', JSON.stringify(tx)]),
  ];
  const cell = (value: unknown) => { let text = String(value ?? ''); if (/^[\s]*[=+@-]/.test(text)) text = `'${text}`; return `"${text.replace(/"/g, '""')}"`; };
  return '\uFEFF' + rows.map((row) => row.map(cell).join(',')).join('\r\n');
}
