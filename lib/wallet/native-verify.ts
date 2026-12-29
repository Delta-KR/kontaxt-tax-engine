import { z } from 'zod';
import { WalletReadError } from './ethereum';
import type { NativeActivity } from './native-activity';

export const rpcHash = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((s) => s.toLowerCase());
export const rpcAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((s) => s.toLowerCase());
export const rpcQuantity = z.string().regex(/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/).max(66).transform((s) => BigInt(s));
export const rpcInteger = rpcQuantity.refine((n) => n <= BigInt(Number.MAX_SAFE_INTEGER)).transform(Number);
export const safeInteger = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const canonicalBlockSchema = z.object({ number: rpcInteger, hash: rpcHash, timestamp: rpcInteger, transactions: z.array(rpcHash).max(8192) });
export type NativeBlock = z.infer<typeof canonicalBlockSchema>;
export const nativeCandidateSchema = z.object({
  hash: rpcHash, block_number: safeInteger, position: safeInteger,
  timestamp: z.string().max(40).refine((s) => /Z$/.test(s) && Number.isFinite(Date.parse(s))),
  from: z.object({ hash: rpcAddress }), to: z.object({ hash: rpcAddress }).nullable(),
  created_contract: z.object({ hash: rpcAddress }).nullable().optional(),
});
export type NativeCandidate = z.infer<typeof nativeCandidateSchema>;
const transactionSchema = z.object({
  hash: rpcHash, blockHash: rpcHash, blockNumber: rpcInteger, transactionIndex: rpcInteger,
  from: rpcAddress, to: rpcAddress.nullable(), value: rpcQuantity, gas: rpcQuantity, type: rpcInteger,
});
const receiptSchema = z.object({
  transactionHash: rpcHash, blockHash: rpcHash, blockNumber: rpcInteger, transactionIndex: rpcInteger,
  from: rpcAddress, to: rpcAddress.nullable(), contractAddress: rpcAddress.nullable(),
  status: z.enum(['0x0', '0x1']), type: rpcInteger, gasUsed: rpcQuantity, effectiveGasPrice: rpcQuantity,
  blobGasUsed: rpcQuantity.optional(), blobGasPrice: rpcQuantity.optional(),
});
const invalid = '거래와 실행 결과가 일치하지 않아 조회를 멈췄어요. 같은 기간을 다시 조회해 주세요.';

/** Verify the candidate against a mined transaction, receipt and canonical header. */
export function verifyNativeTransaction(owner: string, candidate: NativeCandidate, rawTransaction: unknown,
  rawReceipt: unknown, block: NativeBlock): NativeActivity {
  const transaction = transactionSchema.safeParse(rawTransaction); const receipt = receiptSchema.safeParse(rawReceipt);
  if (!transaction.success || !receipt.success) throw new WalletReadError(invalid);
  const tx = transaction.data; const rc = receipt.data;
  if (tx.type > 4) throw new WalletReadError('아직 확인하지 못하는 거래 유형이 있어 조회를 멈췄어요. 이 거래의 비용은 추정하지 않았어요.');
  if (tx.hash !== candidate.hash || rc.transactionHash !== tx.hash
    || tx.blockHash !== block.hash || rc.blockHash !== block.hash
    || tx.blockNumber !== block.number || rc.blockNumber !== block.number || candidate.block_number !== block.number
    || tx.transactionIndex !== candidate.position || rc.transactionIndex !== tx.transactionIndex
    || block.transactions[tx.transactionIndex] !== tx.hash
    || Date.parse(candidate.timestamp) / 1000 !== block.timestamp
    || tx.from !== candidate.from.hash || tx.to !== (candidate.to?.hash ?? null)
    || tx.from !== rc.from || tx.to !== rc.to || tx.type !== rc.type || rc.gasUsed > tx.gas
    || (candidate.created_contract != null && candidate.created_contract.hash !== rc.contractAddress)
    || (tx.from !== owner && tx.to !== owner && !(tx.to === null && rc.contractAddress === owner))) throw new WalletReadError(invalid);
  const success = rc.status === '0x1';
  if ((tx.to !== null && rc.contractAddress !== null)
    || (tx.to === null && success && rc.contractAddress === null)) throw new WalletReadError(invalid);
  if ((tx.type === 3 && (rc.blobGasUsed === undefined || rc.blobGasPrice === undefined || tx.to === null))
    || (tx.type !== 3 && ((rc.blobGasUsed ?? 0n) !== 0n || (rc.blobGasPrice ?? 0n) !== 0n))) throw new WalletReadError(invalid);
  const executionFee = rc.gasUsed * rc.effectiveGasPrice;
  const blobGasUsed = rc.blobGasUsed ?? 0n; const blobGasPrice = rc.blobGasPrice ?? 0n;
  const blobFee = blobGasUsed * blobGasPrice; const fee = executionFee + blobFee;
  return {
    sourceId: `ethereum:1:transaction:${tx.hash}`, chainId: 1, transactionHash: tx.hash, transactionIndex: tx.transactionIndex,
    blockNumber: block.number, blockHash: block.hash, timestamp: new Date(block.timestamp * 1000).toISOString(),
    // Geth can include the attempted creation address even after failure.
    // Preserve that raw receipt value, but never label it a created contract.
    from: tx.from, to: tx.to, createdContract: success ? rc.contractAddress : null,
    direction: tx.to === null ? 'create' : tx.from === tx.to ? 'self' : tx.from === owner ? 'out' : 'in',
    executionStatus: success ? 'success' : 'failed', transactionType: tx.type,
    requestedValueWei: tx.value.toString(), transferredValueWei: (success ? tx.value : 0n).toString(),
    gasUsed: rc.gasUsed.toString(), effectiveGasPriceWei: rc.effectiveGasPrice.toString(), executionFeeWei: executionFee.toString(),
    blobGasUsed: blobGasUsed.toString(), blobGasPriceWei: blobGasPrice.toString(), blobFeeWei: blobFee.toString(),
    transactionFeeWei: fee.toString(), addressFeeWei: (tx.from === owner ? fee : 0n).toString(),
    raw: {
      transaction: pick(rawTransaction, ['hash', 'blockHash', 'blockNumber', 'transactionIndex', 'from', 'to', 'value', 'gas', 'type']),
      receipt: pick(rawReceipt, ['transactionHash', 'blockHash', 'blockNumber', 'transactionIndex', 'from', 'to', 'contractAddress', 'status', 'type', 'gasUsed', 'effectiveGasPrice', 'blobGasUsed', 'blobGasPrice']),
      candidate: { hash: candidate.hash, block_number: candidate.block_number, position: candidate.position, timestamp: candidate.timestamp, from: { hash: candidate.from.hash }, to: candidate.to ? { hash: candidate.to.hash } : null, created_contract: candidate.created_contract ? { hash: candidate.created_contract.hash } : null },
    },
  };
}

function pick(value: unknown, keys: string[]): Record<string, unknown> {
  const object = value as Record<string, unknown>;
  return Object.fromEntries(keys.filter((key) => object[key] !== undefined).map((key) => [key, object[key]]));
}
