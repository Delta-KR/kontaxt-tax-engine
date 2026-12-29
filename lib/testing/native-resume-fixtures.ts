import type { NativeActivity, NativeScope } from '@/lib/wallet/native-activity';
import type { NativeResultWithProgress } from '@/lib/wallet/native-resume';
import { NATIVE_RESUME_TTL } from '@/lib/wallet/native-resume';

export const NATIVE_QA_OWNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const NATIVE_QA_ADDRESS = `0x${'a'.repeat(40)}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
export function nativeResumeFixture(scope: NativeScope, round = 1, startedAt = Date.now()): NativeResultWithProgress {
  const timestamp = new Date(Date.parse(`${scope.start}:00+09:00`) + 1000).toISOString();
  const row = (n: number): NativeActivity => ({
    sourceId: `ethereum:1:transaction:${hash(n)}`, chainId: 1, transactionHash: hash(n), transactionIndex: 10 - n,
    blockNumber: 1000, blockHash: hash(1000), timestamp, from: scope.address, to: `0x${'b'.repeat(40)}`,
    createdContract: null, direction: 'out', executionStatus: 'success', transactionType: 2,
    requestedValueWei: '1234567890123456789', transferredValueWei: '1234567890123456789', gasUsed: '21000', effectiveGasPriceWei: '1000000007',
    executionFeeWei: '21000000147000', blobGasUsed: '0', blobGasPriceWei: '0', blobFeeWei: '0', transactionFeeWei: '21000000147000', addressFeeWei: '21000000147000',
    raw: { transaction: { hash: hash(n), value: '0x112210f47de98115' }, receipt: { status: '0x1' }, candidate: { hash: hash(n) } },
  });
  return {
    scope, source: 'Blockscout / PublicNode', fetchedAt: new Date(startedAt + round * 1000).toISOString(), status: round === 1 ? 'partial' : 'complete', coverageBasis: 'provider-pages',
    reason: round === 1 ? '요청 한도에 도달해 일부 기록만 확인했어요.' : null, finalized: { number: 1100, hash: hash(1100), timestamp: new Date(Date.parse(`${scope.end}:00+09:00`) + 1000).toISOString() },
    requestedBlocks: { from: 990, to: 1010 }, checkedRanges: round === 1 ? [] : [{ from: 990, to: 1010 }], uncheckedFromBlock: round === 1 ? 990 : null, pendingFinality: false,
    activities: round === 1 ? [row(1), row(2)] : [row(3)],
    progress: { chain: 'a'.repeat(32), round, previousCount: round === 1 ? 0 : 2, totalCount: round === 1 ? 2 : 3,
      startedAt, expiresAt: startedAt + NATIVE_RESUME_TTL, continuation: round === 1 ? 'synthetic-continuation' : null },
  };
}
