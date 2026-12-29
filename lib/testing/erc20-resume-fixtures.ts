import type { WalletActivity, WalletScope } from '@/lib/wallet/activity';
import type { Erc20ResultWithProgress } from '@/lib/wallet/erc20-resume';
import { ERC20_RESUME_TTL } from '@/lib/wallet/erc20-resume';

export const ERC20_QA_OWNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const ERC20_QA_ADDRESS = `0x${'a'.repeat(40)}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
export function erc20ResumeFixture(scope: WalletScope, round = 1, startedAt = Date.now()): Erc20ResultWithProgress {
  const timestamp = new Date(Date.parse(`${scope.start}:00+09:00`) + 1000).toISOString();
  const row = (n: number): WalletActivity => ({
    sourceId: `ethereum:1:${hash(777)}:${10 - n}`, chainId: 1, transactionHash: hash(777), logIndex: 10 - n,
    blockNumber: 1000, blockHash: hash(1000), timestamp, token: scope.token, from: scope.address, to: `0x${'b'.repeat(40)}`,
    direction: 'out', rawAmount: '1234567890123456789', amount: '1234567890123.456789', decimals: 6, eventStatus: 'finalized-log',
    raw: { block_number: 1000, log_index: 10 - n, transaction_hash: hash(777), total: { value: '1234567890123456789', decimals: '6' } },
  });
  return {
    scope, source: 'Blockscout / PublicNode', fetchedAt: new Date(startedAt + round * 1000).toISOString(), status: round === 1 ? 'partial' : 'complete', coverageBasis: 'provider-pages',
    reason: round === 1 ? '요청 한도에 도달해 일부 기록만 확인했어요.' : null, finalized: { number: 1100, hash: hash(1100), timestamp: new Date(Date.parse(`${scope.end}:00+09:00`) + 1000).toISOString() },
    requestedBlocks: { from: 990, to: 1010 }, checkedRanges: round === 1 ? [] : [{ from: 990, to: 1010 }], uncheckedFromBlock: round === 1 ? 990 : null, pendingFinality: false,
    metadataAvailable: true, activities: round === 1 ? [row(1), row(2)] : [row(3)],
    progress: { chain: 'a'.repeat(32), round, previousCount: round === 1 ? 0 : 2, totalCount: round === 1 ? 2 : 3,
      startedAt, expiresAt: startedAt + ERC20_RESUME_TTL, continuation: round === 1 ? 'synthetic-continuation' : null },
  };
}
