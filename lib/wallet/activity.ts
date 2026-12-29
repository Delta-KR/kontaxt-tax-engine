import { z } from 'zod';
import type { Erc20Progress } from './erc20-resume';

export const ETHEREUM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
export const USDC_CONTRACT = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
export const USDT_CONTRACT = '0xdac17f958d2ee523a2206206994597c13d831ec7';
export const WALLET_SCOPE = 'Ethereum ERC-20 Transfer';
export const WALLET_EXCLUSIONS = 'ETH 송금·내부 호출·NFT·발행·소각·실패 거래·스왑 세무 분류 제외';
export const WALLET_COVERAGE_NOTICE = '제공처가 아직 수집하지 못한 기록은 빠질 수 있어요. 지갑 전체 내역의 누락 여부를 검증한 결과는 아니에요.';
export const walletScopeSchema = z.object({
  address: z.string().trim().regex(ETHEREUM_ADDRESS).transform((v) => v.toLowerCase()),
  token: z.string().trim().regex(ETHEREUM_ADDRESS).transform((v) => v.toLowerCase()),
  start: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/),
  end: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/),
}).strict();
export type WalletScope = z.infer<typeof walletScopeSchema>;

export function kstInputTime(time: number): string {
  return new Date(time + 9 * 3_600_000).toISOString().slice(0, 16);
}

/** All form timestamps have one explicit zone, regardless of browser timezone. */
export function walletHistoricalTimeRange(scope: Pick<WalletScope, 'start' | 'end'>, now = Date.now()) {
  const start = Date.parse(`${scope.start}:00+09:00`);
  const end = Date.parse(`${scope.end}:00+09:00`);
  if (!Number.isFinite(now) || !Number.isFinite(start) || !Number.isFinite(end)
    || kstInputTime(start) !== scope.start || kstInputTime(end) !== scope.end
    || start < 0 || start >= end || end > now
    || end - start > 31 * 24 * 3_600_000) return null;
  return { start: Math.floor(start / 1000), end: Math.floor(end / 1000) };
}

/** ERC-20 history uses the historical range; native receipt availability is separate. */
export const erc20TimeRange = walletHistoricalTimeRange;

/** Native ETH retains its separately verified recent block-search window. */
export function walletTimeRange(scope: Pick<WalletScope, 'start' | 'end'>, now = Date.now()) {
  const range = walletHistoricalTimeRange(scope, now);
  return range && range.start >= (now - 24 * 3_600_000) / 1000
    && range.end - range.start <= 6 * 3600 ? range : null;
}

/** Separate activity record: never cast this to a BUY/SELL tax transaction. */
export interface WalletActivity {
  sourceId: string;
  chainId: 1;
  transactionHash: string;
  logIndex: number;
  blockNumber: number;
  blockHash: string;
  timestamp: string;
  token: string;
  from: string;
  to: string;
  direction: 'in' | 'out' | 'self';
  rawAmount: string;
  amount: string | null;
  decimals: number | null;
  eventStatus: 'finalized-log';
  raw: Record<string, unknown>;
}

export interface WalletActivityResult {
  scope: WalletScope;
  source: 'Blockscout / PublicNode';
  fetchedAt: string;
  status: 'complete' | 'partial';
  /** complete means provider-page traversal, never proof of index completeness. */
  coverageBasis: 'provider-pages';
  reason: string | null;
  finalized: { number: number; hash: string; timestamp: string };
  requestedBlocks: { from: number; to: number } | null;
  checkedRanges: { from: number; to: number }[];
  uncheckedFromBlock: number | null;
  pendingFinality: boolean;
  metadataAvailable: boolean;
  activities: WalletActivity[];
  progress?: Erc20Progress;
}

export type WalletActionResult = { ok: true; result: WalletActivityResult } | { ok: false; error: string; retryAt?: number; invalidatePrevious?: boolean };

export function tokenLabel(address: string): string {
  if (address.toLowerCase() === USDC_CONTRACT) return 'USDC';
  if (address.toLowerCase() === USDT_CONTRACT) return 'USDT';
  return '선택한 토큰';
}

export function formatTokenAmount(raw: string, decimals: number): string {
  const value = raw.padStart(decimals + 1, '0');
  if (decimals === 0) return value;
  return `${value.slice(0, -decimals)}.${value.slice(-decimals)}`.replace(/\.?0+$/, '');
}

export function walletExplorerUrl(address: string): string | null {
  return ETHEREUM_ADDRESS.test(address.trim()) ? `https://etherscan.io/address/${address.trim().toLowerCase()}` : null;
}

function csvCell(value: unknown): string {
  let text = String(value ?? '');
  // Prevent spreadsheet formulas, including whitespace-prefixed formulas.
  if (/^[\s]*[=+@-]/.test(text) || (/^\d+(?:\.\d+)?$/.test(text) && text.replace('.', '').length >= 15)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

/** Every export carries its scope/coverage, including an empty partial result. */
export function walletActivityCsv(result: WalletActivityResult): string {
  const metadata: unknown[][] = [
    ['조회 범위', WALLET_SCOPE], ['제외 범위', WALLET_EXCLUSIONS],
    ['세금 원장 반영', '없음'], ['지갑 주소', result.scope.address], ['토큰 계약', result.scope.token],
    ['요청 시작 KST', result.scope.start], ['요청 종료 KST (미포함)', result.scope.end],
    ['페이지 순회 상태', result.status === 'complete' ? '제공처 페이지 순회 완료' : '일부 구간 미확인'],
    ['완전성 기준', result.coverageBasis], ['제공처 색인 누락 여부', '검증하지 않음'], ['완전성 안내', WALLET_COVERAGE_NOTICE],
    ['중단 사유', result.reason], ['확정 전 구간 제외', result.pendingFinality],
    ['확인한 블록 구간', result.checkedRanges.map((r) => `${r.from}-${r.to}`).join('; ')],
    ['미확인 시작 블록', result.uncheckedFromBlock], ['확정 블록', result.finalized.number],
    ['확정 블록 해시', result.finalized.hash], ['출처', result.source], ['조회 시각 UTC', result.fetchedAt],
    ...(result.progress ? [['누적 조회 횟수', result.progress.round], ['누적 기록 수', result.activities.length], ['최초 조회 UTC', new Date(result.progress.startedAt).toISOString()]] : []),
    ['주의', '빈 결과는 지갑 전체 활동이 없다는 뜻이 아니에요. 토큰 정보와 로그는 조회 제공처 기준이에요.'], [],
  ];
  const headers = ['source_id', 'chain_id', 'transaction_hash', 'log_index', 'block_number', 'block_hash', 'timestamp_utc', 'token_contract', 'from', 'to', 'direction', 'raw_amount', 'amount', 'decimals', 'event_status', 'provider_fields_json'];
  const rows = result.activities.map((a) => [a.sourceId, a.chainId, a.transactionHash, a.logIndex, a.blockNumber,
    a.blockHash, a.timestamp, a.token, a.from, a.to, a.direction, a.rawAmount, a.amount,
    a.decimals, a.eventStatus, JSON.stringify(a.raw)]);
  return '\uFEFF' + [...metadata, headers, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
}
