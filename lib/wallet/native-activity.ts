import { walletScopeSchema, WALLET_COVERAGE_NOTICE, type WalletActivityResult } from './activity';
import type { NativeProgress } from './native-resume';

export const nativeScopeSchema = walletScopeSchema.omit({ token: true }).strict();
export type NativeScope = ReturnType<typeof nativeScopeSchema.parse>;
export const NATIVE_SCOPE = 'Ethereum 최상위 거래 · ETH 전송과 가스 비용';
export const NATIVE_EXCLUSIONS = '내부 ETH 전송·ERC-20 로그·NFT·스왑 분류·전체 잔액 변화 제외';

/** One top-level transaction, one fee. Not a tax-ledger transaction. */
export interface NativeActivity {
  sourceId: string;
  chainId: 1;
  transactionHash: string;
  transactionIndex: number;
  blockNumber: number;
  blockHash: string;
  timestamp: string;
  from: string;
  to: string | null;
  createdContract: string | null;
  direction: 'in' | 'out' | 'self' | 'create';
  executionStatus: 'success' | 'failed';
  transactionType: number;
  requestedValueWei: string;
  transferredValueWei: string;
  gasUsed: string;
  effectiveGasPriceWei: string;
  executionFeeWei: string;
  blobGasUsed: string;
  blobGasPriceWei: string;
  blobFeeWei: string;
  transactionFeeWei: string;
  addressFeeWei: string;
  raw: { transaction: Record<string, unknown>; receipt: Record<string, unknown>; candidate: Record<string, unknown> };
}

export interface NativeActivityResult extends Omit<WalletActivityResult, 'scope' | 'activities' | 'metadataAvailable'> {
  scope: NativeScope;
  activities: NativeActivity[];
  progress?: NativeProgress;
}
export type NativeActionResult = { ok: true; result: NativeActivityResult } | { ok: false; error: string; invalidatePrevious?: boolean; retryAt?: number };

function cell(value: unknown): string {
  let text = String(value ?? '');
  if (/^[\s]*[=+@-]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export function nativeActivityCsv(result: NativeActivityResult): string {
  const metadata: unknown[][] = [
    ['조회 범위', NATIVE_SCOPE], ['제외 범위', NATIVE_EXCLUSIONS], ['세금 원장 반영', '없음'],
    ['지갑 주소', result.scope.address], ['요청 시작 KST', result.scope.start], ['요청 종료 KST (미포함)', result.scope.end],
    ['페이지 순회 상태', result.status === 'complete' ? '제공처 페이지 순회 완료' : '일부 구간 미확인'],
    ['완전성 기준', result.coverageBasis], ['제공처 색인 누락 여부', '검증하지 않음'], ['완전성 안내', WALLET_COVERAGE_NOTICE],
    ['중단 사유', result.reason], ['확정 전 구간 제외', result.pendingFinality],
    ['확인한 블록 구간', result.checkedRanges.map((r) => `${r.from}-${r.to}`).join('; ')],
    ['미확인 시작 블록', result.uncheckedFromBlock], ['확정 블록', result.finalized.number], ['확정 블록 해시', result.finalized.hash],
    ['출처', result.source], ['조회 시각 UTC', result.fetchedAt],
    ...(result.progress ? [['누적 조회 횟수', result.progress.round], ['누적 거래 수', result.progress.totalCount],
      ['최초 조회 시각 UTC', new Date(result.progress.startedAt).toISOString()], ['이어 조회 가능', result.progress.continuation !== null]] : []),
    ['수량 안내', 'value는 최상위 거래의 요청 수량이에요. 실패 거래의 전송 수량은 0이며 내부 전송이나 잔액 변화는 포함하지 않아요.'],
    ['비용 안내', '가스 비용은 거래별 1회이며 from 주소가 부담해요. 이 주소의 부담 비용과 거래 전체 비용을 구분해요.'], [],
  ];
  const headers = ['source_id', 'chain_id', 'transaction_hash', 'transaction_index', 'block_number', 'block_hash', 'timestamp_utc',
    'from', 'to', 'created_contract', 'direction', 'execution_status', 'transaction_type', 'requested_value_wei', 'transferred_value_wei',
    'gas_used', 'effective_gas_price_wei', 'execution_fee_wei', 'blob_gas_used', 'blob_gas_price_wei', 'blob_fee_wei', 'transaction_fee_wei', 'address_fee_wei', 'provider_fields_json'];
  const rows = result.activities.map((a) => [a.sourceId, a.chainId, a.transactionHash, a.transactionIndex, a.blockNumber, a.blockHash, a.timestamp,
    a.from, a.to, a.createdContract, a.direction, a.executionStatus, a.transactionType, a.requestedValueWei, a.transferredValueWei,
    a.gasUsed, a.effectiveGasPriceWei, a.executionFeeWei, a.blobGasUsed, a.blobGasPriceWei, a.blobFeeWei, a.transactionFeeWei, a.addressFeeWei, JSON.stringify(a.raw)]);
  return '\uFEFF' + [...metadata, headers, ...rows].map((row) => row.map(cell).join(',')).join('\r\n');
}
