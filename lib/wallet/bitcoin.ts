import { z } from 'zod';
import { walletBrandSchema } from './brands';

export const BITCOIN_PROVIDER = { name: 'Blockstream Esplora', baseUrl: 'https://blockstream.info/api', docs: 'https://github.com/Blockstream/esplora/blob/master/API.md', genesisHash: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f' } as const;
export const BITCOIN_WALLET_LIMITS = { confirmedTransactions: 25, mempoolTransactions: 50, maxRequests: 7, maxDurationMs: 30_000, maxResponseBytes: 512_000, maxTotalBytes: 2_000_000 } as const;
export const BITCOIN_WALLET_NOTICE = '입력한 Bitcoin 주소의 확정 잔액과 미확정 변동을 따로 확인해요. 최근 확정 거래 최대 25건과 미확정 거래 최대 50건을 조회하며, 다른 주소를 포함한 지갑 전체 내역은 아니에요. 공개 제공처의 기록이며 암호학적 증명은 검증하지 않아요.';
const unsigned = z.string().regex(/^(0|[1-9]\d{0,79})$/);
const signed = z.string().regex(/^(0|-?[1-9]\d{0,79})$/);
const sats = unsigned.refine((value) => /^(0|[1-9]\d{0,79})$/.test(value) && BigInt(value) <= 2_100_000_000_000_000n);
const signedSats = signed.refine((value) => /^(0|-?[1-9]\d{0,79})$/.test(value) && BigInt(value) >= -2_100_000_000_000_000n && BigInt(value) <= 2_100_000_000_000_000n);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const script = z.string().regex(/^(?:[0-9a-f]{2})+$/).max(20000);
const amount = z.string().regex(/^-?(0|[1-9]\d*)(\.\d*[1-9])?$/).max(90);
/** Preliminary client format check. The server verifies Base58Check or BIP173/BIP350 checksums. */
const addressFormat = z.string().trim().min(14).max(90).refine((value) => /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(value) || /^bc1[0-9a-z]+$/i.test(value));
export const bitcoinWalletRequestSchema = z.object({ ownerId: z.string().guid(), address: addressFormat, network: z.literal('bitcoin'), brand: walletBrandSchema }).strict();
export type BitcoinWalletRequest = z.infer<typeof bitcoinWalletRequestSchema>;
export function formatBitcoinSats(value: string): string {
  signed.parse(value); const negative = value.startsWith('-'); const raw = negative ? value.slice(1) : value;
  const padded = raw.padStart(9, '0'); const fraction = padded.slice(-8).replace(/0+$/, '');
  return `${negative ? '-' : ''}${padded.slice(0, -8)}${fraction ? `.${fraction}` : ''}`;
}
const issueSchema = z.enum(['provider-unavailable', 'invalid-response', 'rate-limit', 'byte-limit', 'time-limit', 'request-limit', 'incomplete-prevouts', 'address-not-observed', 'record-limit', 'state-changed', 'duplicate-transaction']);
export type BitcoinWalletIssue = z.infer<typeof issueSchema>;
export const bitcoinAddressStatsSchema = z.object({ tx_count: unsigned, funded_txo_count: unsigned, funded_txo_sum: unsigned, spent_txo_count: unsigned, spent_txo_sum: unsigned }).strict();
const legSchema = z.object({ sourceId: z.string().max(160), index: z.number().int().min(0).max(1999), direction: z.enum(['input', 'output']), valueSats: sats, scriptpubkey: script,
  previousTxid: hash.nullable(), previousVout: unsigned.nullable(),
}).strict();
const statusSchema = z.object({ confirmed: z.boolean(), blockHeight: unsigned.nullable(), blockHash: hash.nullable(), blockTime: z.string().datetime().nullable() }).strict();
export const bitcoinWalletTransactionSchema = z.object({
  txid: hash, status: statusSchema, receivedSats: sats, spentSats: sats, netSats: signedSats, receivedBtc: amount, spentBtc: amount, netBtc: amount,
  legs: z.array(legSchema).min(1).max(100), feeSats: sats, addressFeeSats: z.null(), feeAttribution: z.literal('whole-transaction-not-allocated'),
  basis: z.literal('indexer-script-matched-inputs-outputs'), isCoinbase: z.boolean(), rawInputCount: z.number().int().min(1).max(2000), rawOutputCount: z.number().int().min(1).max(2000),
}).strict().superRefine((tx, ctx) => {
  const issue = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent Bitcoin transaction evidence' });
  if (![tx.receivedSats, tx.spentSats, tx.netSats].every((value) => signed.safeParse(value).success)) return;
  if (tx.receivedBtc !== formatBitcoinSats(tx.receivedSats) || tx.spentBtc !== formatBitcoinSats(tx.spentSats) || tx.netBtc !== formatBitcoinSats(tx.netSats) || BigInt(tx.netSats) !== BigInt(tx.receivedSats) - BigInt(tx.spentSats)) issue();
  if (tx.status.confirmed ? [tx.status.blockHeight, tx.status.blockHash, tx.status.blockTime].includes(null) : [tx.status.blockHeight, tx.status.blockHash, tx.status.blockTime].some((value) => value !== null)) issue();
  const sum = (direction: string) => tx.legs.filter((leg) => leg.direction === direction && unsigned.safeParse(leg.valueSats).success).reduce((total, leg) => total + BigInt(leg.valueSats), 0n);
  if (sum('input') !== BigInt(tx.spentSats) || sum('output') !== BigInt(tx.receivedSats) || new Set(tx.legs.map((leg) => leg.sourceId)).size !== tx.legs.length) issue();
  for (const leg of tx.legs) if (leg.sourceId !== `bitcoin:${tx.txid}:${leg.direction}:${leg.index}` || (leg.direction === 'input' ? leg.previousTxid === null || leg.previousVout === null : leg.previousTxid !== null || leg.previousVout !== null)) issue();
});
export type BitcoinWalletTransaction = z.infer<typeof bitcoinWalletTransactionSchema>;
const pageSchema = z.object({ state: z.enum(['available', 'unavailable']), received: z.number().int().min(0).max(50), accepted: z.number().int().min(0).max(50), skipped: z.number().int().min(0).max(50), full: z.boolean(), issues: z.array(issueSchema).max(11) }).strict();
export const bitcoinWalletResultSchema = z.object({
  version: z.literal('2026-09-10.1'), ownerId: z.string().guid(), scope: bitcoinWalletRequestSchema, requestedAt: z.string().datetime(), fetchedAt: z.string().datetime(),
  status: z.literal('partial'), ownership: z.literal('not-verified'), taxImport: z.literal(false), valuation: z.null(),
  source: z.object({ provider: z.literal('Blockstream Esplora'), baseUrl: z.literal(BITCOIN_PROVIDER.baseUrl), docs: z.literal(BITCOIN_PROVIDER.docs), genesisHash: z.literal(BITCOIN_PROVIDER.genesisHash), proofVerification: z.literal('not-performed'), atomicity: z.literal('not-atomic') }).strict(),
  address: z.object({ scriptpubkey: script, type: z.enum(['p2pkh', 'p2sh', 'witness']), witnessVersion: z.number().int().min(0).max(16).nullable(), checksum: z.literal('validated') }).strict(),
  tip: z.object({ beforeHash: hash, beforeHeight: unsigned, beforeTime: z.string().datetime(), afterHash: hash, changedDuringRead: z.boolean(), basis: z.literal('indexer-tip-observation') }).strict(),
  holdings: z.object({ confirmedSats: sats, confirmedBtc: amount, mempoolDeltaSats: signedSats, mempoolDeltaBtc: amount, spendableSats: z.null(), basis: z.literal('indexer-funded-minus-spent'), chainStats: bitcoinAddressStatsSchema, mempoolStats: bitcoinAddressStatsSchema }).strict(),
  history: z.object({ completeness: z.literal('unverified'), coverage: z.literal('one-address-first-pages'), confirmedPage: pageSchema, mempoolPage: pageSchema, transactions: z.array(bitcoinWalletTransactionSchema).max(75) }).strict(),
  stats: z.object({ requests: z.number().int().min(1).max(7), responseBytes: z.number().int().min(0).max(2_000_000), durationMs: z.number().int().min(0).max(30_000) }).strict(),
}).strict().superRefine((result, ctx) => {
  const issue = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent Bitcoin wallet evidence' });
  if (result.ownerId !== result.scope.ownerId || Date.parse(result.fetchedAt) < Date.parse(result.requestedAt) || Date.parse(result.fetchedAt) - Date.parse(result.requestedAt) > 30_000 || result.tip.changedDuringRead !== (result.tip.beforeHash !== result.tip.afterHash)) issue();
  const h = result.holdings;
  if ([h.chainStats.funded_txo_sum, h.chainStats.spent_txo_sum, h.mempoolStats.funded_txo_sum, h.mempoolStats.spent_txo_sum, h.confirmedSats, h.mempoolDeltaSats].every((value) => signed.safeParse(value).success)) {
    if (BigInt(h.confirmedSats) !== BigInt(h.chainStats.funded_txo_sum) - BigInt(h.chainStats.spent_txo_sum) || BigInt(h.mempoolDeltaSats) !== BigInt(h.mempoolStats.funded_txo_sum) - BigInt(h.mempoolStats.spent_txo_sum) || h.confirmedBtc !== formatBitcoinSats(h.confirmedSats) || h.mempoolDeltaBtc !== formatBitcoinSats(h.mempoolDeltaSats)) issue();
  }
  if (new Set(result.history.transactions.map((tx) => tx.txid)).size !== result.history.transactions.length) issue();
  for (const [page, confirmed, limit] of [[result.history.confirmedPage, true, 25], [result.history.mempoolPage, false, 50]] as const) {
    if (page.received > limit || page.accepted + page.skipped !== page.received || page.accepted !== result.history.transactions.filter((tx) => tx.status.confirmed === confirmed).length || page.full !== (page.received === limit) || (page.state === 'unavailable' && page.received !== 0)) issue();
  }
  for (const tx of result.history.transactions) {
    if (tx.legs.some((leg) => leg.scriptpubkey !== result.address.scriptpubkey)) issue();
    // An unchanged observed tip constrains its own identity and the maximum confirmed height.
    // It does not establish membership of any older block in the canonical chain.
    if (!result.tip.changedDuringRead && tx.status.confirmed && unsigned.safeParse(result.tip.beforeHeight).success && unsigned.safeParse(tx.status.blockHeight).success) {
      const height = BigInt(tx.status.blockHeight!); const tipHeight = BigInt(result.tip.beforeHeight);
      if (height > tipHeight || (height === tipHeight) !== (tx.status.blockHash === result.tip.beforeHash)) issue();
    }
  }
});
export type BitcoinWalletResult = z.infer<typeof bitcoinWalletResultSchema>;
export type BitcoinWalletActionResult = { ok: true; result: BitcoinWalletResult } | { ok: false; error: string };
export function bitcoinWalletJson(result: BitcoinWalletResult): string { return JSON.stringify(bitcoinWalletResultSchema.parse(result), null, 2); }
export function bitcoinWalletCsv(raw: BitcoinWalletResult): string {
  const result = bitcoinWalletResultSchema.parse(raw);
  const rows: unknown[][] = [['owner_id', result.ownerId], ['address', result.scope.address], ['network', 'bitcoin'], ['brand', result.scope.brand], ['fetched_at', result.fetchedAt], ['notice', BITCOIN_WALLET_NOTICE], ['holdings', JSON.stringify(result.holdings)], ['coverage', JSON.stringify({ confirmed: result.history.confirmedPage, mempool: result.history.mempoolPage })], [], ['txid', 'confirmed', 'received_sats', 'spent_sats', 'net_sats', 'whole_transaction_fee_sats', 'source_json'], ...result.history.transactions.map((tx) => [tx.txid, tx.status.confirmed, tx.receivedSats, tx.spentSats, tx.netSats, tx.feeSats, JSON.stringify(tx)])];
  // A quoted CSV number can still lose digits in spreadsheets; preserve numeric-looking IDs and quantities as text.
  const cell = (value: unknown) => { let text = String(value ?? ''); if (/^\s*[=+@\d-]/.test(text)) text = `'${text}`; return `"${text.replace(/"/g, '""')}"`; };
  return '\uFEFF' + rows.map((row) => row.map(cell).join(',')).join('\r\n');
}
