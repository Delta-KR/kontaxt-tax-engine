import { z } from 'zod';
import { walletBrandSchema } from './brands';

/** Fixed public providers. No request can override these URLs or RPC methods. */
export const WALLET_HOLDINGS_NETWORKS = {
  ethereum: { name: 'Ethereum', chainId: 1, rpcUrl: 'https://ethereum-rpc.publicnode.com', indexerUrl: 'https://eth.blockscout.com', docsUrl: 'https://ethereum.org/developers/docs/apis/json-rpc/' },
  base: { name: 'Base', chainId: 8453, rpcUrl: 'https://mainnet.base.org', indexerUrl: 'https://base.blockscout.com', docsUrl: 'https://docs.base.org/get-started/connect-to-base' },
  arbitrum: { name: 'Arbitrum One', chainId: 42161, rpcUrl: 'https://arb1.arbitrum.io/rpc', indexerUrl: 'https://arbitrum.blockscout.com', docsUrl: 'https://docs.arbitrum.io/arbitrum-essentials/reference/node-providers' },
  optimism: { name: 'OP Mainnet', chainId: 10, rpcUrl: 'https://mainnet.optimism.io', indexerUrl: 'https://explorer.optimism.io', docsUrl: 'https://docs.optimism.io/op-mainnet/network-information/connecting-to-op' },
} as const;

export const walletHoldingsNetworkSchema = z.enum(['ethereum', 'base', 'arbitrum', 'optimism']);
export type WalletHoldingsNetwork = z.infer<typeof walletHoldingsNetworkSchema>;
const addressSchema = z.string().regex(/^0x[0-9a-f]{40}$/);
const hashSchema = z.string().regex(/^0x[0-9a-f]{64}$/);
const uintSchema = z.string().regex(/^(0|[1-9]\d{0,77})$/).refine((value) => /^(0|[1-9]\d{0,77})$/.test(value) && BigInt(value) < 2n ** 256n);
const quantitySchema = z.string().regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/);
const wordSchema = z.string().regex(/^0x[0-9a-f]{64}$/);
const labelSchema = z.string().min(1).max(120).refine((value) => !/\p{C}/u.test(value));

export const WALLET_HOLDINGS_LIMITS = {
  maxTokens: 20, maxHttpRequests: 40, maxDurationMs: 30_000,
  maxResponseBytes: 512_000, maxTotalBytes: 2_000_000, maxSnapshotAgeMs: 3_600_000,
} as const;
export const WALLET_HOLDINGS_NOTICE = '확정 블록 시점의 ETH와 탐색기에서 찾은 ERC-20 최대 20종을 확인해요. 다른 토큰·NFT·예치 자산과 탐색기 누락은 포함하지 않을 수 있어요. 원화 평가액과 세금 계산에는 반영하지 않아요.';

export const walletHoldingsRequestSchema = z.object({
  ownerId: z.string().guid(),
  brand: walletBrandSchema,
  network: walletHoldingsNetworkSchema,
  address: z.string().trim().regex(/^0x[0-9a-fA-F]{40}$/).transform((value) => value.toLowerCase()),
}).strict();
export type WalletHoldingsRequest = z.infer<typeof walletHoldingsRequestSchema>;

/** The inputs are decimal integer text and uint8 metadata; no floating point. */
export function formatHoldingAmount(rawAmount: string, decimals: number): string {
  uintSchema.parse(rawAmount);
  z.number().int().min(0).max(255).parse(decimals);
  if (decimals === 0) return rawAmount;
  const digits = rawAmount.padStart(decimals + 1, '0');
  const fraction = digits.slice(-decimals).replace(/0+$/, '');
  return fraction ? `${digits.slice(0, -decimals)}.${fraction}` : digits.slice(0, -decimals);
}

const balanceIssueSchema = z.enum(['rpc-error', 'invalid-response', 'provider-unavailable', 'rate-limit', 'time-limit', 'byte-limit', 'request-limit']);
export type WalletHoldingIssue = z.infer<typeof balanceIssueSchema>;
export const walletHoldingAssetSchema = z.object({
  assetId: z.string().max(90), kind: z.enum(['native', 'erc20']),
  contract: addressSchema.nullable(), symbol: labelSchema.nullable(), name: labelSchema.nullable(),
  rawAmount: uintSchema.nullable(), decimals: z.number().int().min(0).max(255).nullable(),
  amount: z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/).max(335).nullable(),
  balanceStatus: z.enum(['rpc-confirmed', 'unavailable']),
  metadataStatus: z.enum(['network-native', 'rpc-decimals', 'unavailable']),
  labelSource: z.enum(['network', 'indexer-unverified']),
  balanceIssue: balanceIssueSchema.nullable(), metadataIssue: balanceIssueSchema.nullable(),
  raw: z.object({ balanceHex: z.string().max(66).nullable(), decimalsHex: wordSchema.nullable(), indexedBalance: uintSchema.nullable() }).strict(),
}).strict().superRefine((asset, ctx) => {
  const issue = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent holding evidence' });
  if ((asset.rawAmount !== null && !uintSchema.safeParse(asset.rawAmount).success)
    || (asset.decimals !== null && (!Number.isInteger(asset.decimals) || asset.decimals < 0 || asset.decimals > 255))
    || (asset.raw.decimalsHex !== null && !wordSchema.safeParse(asset.raw.decimalsHex).success)) { issue(); return; }
  if ((asset.rawAmount !== null) !== (asset.balanceStatus === 'rpc-confirmed')
    || (asset.balanceIssue === null) !== (asset.balanceStatus === 'rpc-confirmed')
    || (asset.decimals !== null) !== (asset.metadataStatus !== 'unavailable')
    || (asset.metadataIssue === null) !== (asset.metadataStatus !== 'unavailable')) issue();
  if (asset.amount !== (asset.rawAmount !== null && asset.decimals !== null ? formatHoldingAmount(asset.rawAmount, asset.decimals) : null)) issue();
  if (asset.rawAmount === null ? asset.raw.balanceHex !== null : !asset.raw.balanceHex
    || !(asset.kind === 'native' ? quantitySchema : wordSchema).safeParse(asset.raw.balanceHex).success
    || BigInt(asset.raw.balanceHex) !== BigInt(asset.rawAmount)) issue();
  if (asset.kind === 'native') {
    if (asset.contract !== null || asset.symbol !== 'ETH' || asset.name !== 'Ether' || asset.decimals !== 18
      || asset.metadataStatus !== 'network-native' || asset.labelSource !== 'network'
      || asset.raw.decimalsHex !== null || asset.raw.indexedBalance !== null) issue();
  } else if (asset.contract === null || asset.labelSource !== 'indexer-unverified'
    || asset.metadataStatus === 'network-native'
    || (asset.decimals === null ? asset.raw.decimalsHex !== null : asset.raw.decimalsHex === null
      || BigInt(asset.raw.decimalsHex) !== BigInt(asset.decimals))) issue();
});
export type WalletHoldingAsset = z.infer<typeof walletHoldingAssetSchema>;

export const walletHoldingsResultSchema = z.object({
  version: z.literal('2026-09-09.1'), ownerId: z.string().guid(), scope: walletHoldingsRequestSchema,
  fetchedAt: z.string().datetime(), status: z.enum(['snapshot', 'partial']),
  ownership: z.literal('not-verified'), valuation: z.null(), taxImport: z.literal(false),
  source: z.object({ rpcUrl: z.string().url(), indexerUrl: z.string().url(), balanceBasis: z.literal('rpc-block-hash'), metadataBasis: z.literal('rpc-decimals-indexer-labels'), independentVerification: z.literal(false) }).strict(),
  snapshot: z.object({ number: uintSchema, hash: hashSchema, timestamp: z.string().datetime(), ageMs: z.number().int().nonnegative().max(3_600_000), basis: z.literal('rpc-finalized'), hashRechecked: z.literal(true) }).strict(),
  discovery: z.object({
    coverage: z.literal('indexed-candidates-only'), completeness: z.literal('unverified'),
    status: z.enum(['first-page', 'truncated', 'unavailable']),
    pageItems: z.number().int().min(0).max(100), candidateCount: z.number().int().min(0).max(100),
    skippedItems: z.number().int().min(0).max(100), selectedCount: z.number().int().min(0).max(20),
    hasMore: z.boolean().nullable(), reason: balanceIssueSchema.nullable(),
    snapshotAlignment: z.literal('index-discovery-not-block-pinned'),
  }).strict(),
  assets: z.array(walletHoldingAssetSchema).min(1).max(21),
  stats: z.object({ httpRequests: z.number().int().min(1).max(40), responseBytes: z.number().int().min(0).max(2_000_000), durationMs: z.number().int().min(0).max(30_000) }).strict(),
}).strict().superRefine((result, ctx) => {
  const issue = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent wallet scope or coverage' });
  if (result.assets.length === 0) { issue(); return; }
  const network = WALLET_HOLDINGS_NETWORKS[result.scope.network];
  if (result.ownerId !== result.scope.ownerId || result.source.rpcUrl !== network.rpcUrl
    || result.source.indexerUrl !== network.indexerUrl) issue();
  if (result.assets[0].kind !== 'native' || result.assets.filter((asset) => asset.kind === 'native').length !== 1
    || result.assets.length - 1 !== result.discovery.selectedCount
    || new Set(result.assets.map((asset) => asset.assetId)).size !== result.assets.length) issue();
  for (const asset of result.assets) {
    const id = `${network.chainId}:${asset.kind}${asset.kind === 'erc20' ? `:${asset.contract}` : ''}`;
    if (asset.assetId !== id) issue();
  }
  const discovery = result.discovery;
  if (discovery.selectedCount > discovery.candidateCount || discovery.candidateCount + discovery.skippedItems > discovery.pageItems) issue();
  if (discovery.status === 'unavailable') {
    if (discovery.reason === null || discovery.pageItems !== 0 || discovery.hasMore !== null) issue();
  } else if (discovery.reason !== null || discovery.hasMore === null
    || (discovery.status === 'truncated') !== (discovery.hasMore || discovery.candidateCount > discovery.selectedCount)) issue();
  const partial = discovery.status !== 'first-page' || discovery.skippedItems > 0
    || result.assets.some((asset) => asset.balanceStatus !== 'rpc-confirmed' || asset.metadataStatus === 'unavailable');
  if ((result.status === 'partial') !== partial) issue();
  const ageMs = Math.max(0, Date.parse(result.fetchedAt) - Date.parse(result.snapshot.timestamp));
  if (ageMs !== result.snapshot.ageMs || Date.parse(result.snapshot.timestamp) > Date.parse(result.fetchedAt) + 30_000) issue();
});
export type WalletHoldingsResult = z.infer<typeof walletHoldingsResultSchema>;
export type WalletHoldingsActionResult = { ok: true; result: WalletHoldingsResult } | { ok: false; error: string };

export function walletHoldingsJson(result: WalletHoldingsResult): string {
  return JSON.stringify(walletHoldingsResultSchema.parse(result), null, 2);
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  // Force decimal and hex text to stay text in spreadsheet applications.
  if (/^[\s]*[=+@-]/.test(text) || /^(?:0x[0-9a-f]+|\d+(?:\.\d+)?)$/i.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export function walletHoldingsCsv(rawResult: WalletHoldingsResult): string {
  const result = walletHoldingsResultSchema.parse(rawResult);
  const rows: unknown[][] = [
    ['scope', 'native ETH and up to 20 indexed ERC-20 contracts'], ['owner_id', result.ownerId],
    ['wallet_brand', result.scope.brand], ['network', result.scope.network], ['address', result.scope.address],
    ['ownership', result.ownership], ['status', result.status], ['fetched_at', result.fetchedAt],
    ['snapshot_block', result.snapshot.number], ['snapshot_hash', result.snapshot.hash], ['snapshot_timestamp', result.snapshot.timestamp],
    ['snapshot_basis', result.snapshot.basis], ['snapshot_age_ms', result.snapshot.ageMs],
    ['discovery_coverage', result.discovery.coverage], ['discovery_status', result.discovery.status],
    ['discovery_completeness', result.discovery.completeness], ['discovery_snapshot_alignment', result.discovery.snapshotAlignment],
    ['discovery_reason', result.discovery.reason], ['rpc_provider', result.source.rpcUrl], ['index_provider', result.source.indexerUrl],
    ['valuation', 'not-provided'], ['tax_import', 'false'], ['notice', WALLET_HOLDINGS_NOTICE], [],
    ['asset_id', 'kind', 'contract', 'symbol', 'name', 'raw_amount', 'decimals', 'amount', 'balance_status', 'metadata_status', 'label_source', 'balance_issue', 'metadata_issue', 'raw_fields_json'],
    ...result.assets.map((asset) => [asset.assetId, asset.kind, asset.contract, asset.symbol, asset.name,
      asset.rawAmount, asset.decimals, asset.amount, asset.balanceStatus, asset.metadataStatus, asset.labelSource,
      asset.balanceIssue, asset.metadataIssue, JSON.stringify(asset.raw)]),
  ];
  return '\uFEFF' + rows.map((row) => row.map(csvCell).join(',')).join('\r\n');
}
