// 전용 파서가 있는 거래소의 id·표시명·파일 형식. status 가 'live' 인 거래소는 lib/parsers/registry.ts 의
// 파서가 있는 거래소와 같아야 하고, lib/exchanges/__tests__/manifest.test.ts 가 이를 검사한다.

export type ExchangeId = 'upbit' | 'binance' | 'bitget' | 'bybit' | 'kraken';

export interface ExchangeMeta {
  id: ExchangeId;
  name: string;
  format: 'PDF' | 'CSV';
  /** 'live' = registry 에 파서 존재. 'soon' = 준비 중. */
  status: 'live' | 'soon';
  /** Parser checked against official specifications and synthetic fixtures, not yet against an actual exported file. */
  validationStatus?: 'spec_verified';
  /** 거래내역/내보내기 페이지 바로가기 (best-effort - 로그인 필요할 수 있음). live 거래소만. */
  exportUrl?: string;
}

export const EXCHANGES: readonly ExchangeMeta[] = [
  {
    id: 'upbit',
    name: '업비트',
    format: 'PDF',
    status: 'live',
    exportUrl: 'https://upbit.com/investments/history',
  },
  {
    id: 'binance',
    name: '바이낸스',
    format: 'CSV',
    status: 'live',
    exportUrl: 'https://www.binance.com/en/my/orders/exchange/tradehistory',
  },
  {
    id: 'bitget',
    name: '비트겟',
    format: 'CSV',
    status: 'live',
    exportUrl: 'https://www.bitget.com/data-download',
  },
  {
    id: 'bybit',
    name: '바이빗',
    format: 'CSV',
    status: 'live',
    exportUrl: 'https://www.bybit.com/user/assets/exportstatement',
  },
  {
    id: 'kraken', name: '크라켄', format: 'CSV', status: 'live',
    validationStatus: 'spec_verified',
    exportUrl: 'https://support.kraken.com/articles/208267878-how-to-export-your-account-history',
  },
];

export const exchangeById: Record<ExchangeId, ExchangeMeta> = Object.fromEntries(
  EXCHANGES.map((e) => [e.id, e]),
) as Record<ExchangeId, ExchangeMeta>;

/** 표시명 맵. */
export const exchangeLabel: Record<ExchangeId, string> = Object.fromEntries(
  EXCHANGES.map((e) => [e.id, e.name]),
) as Record<ExchangeId, string>;

/** 파서가 있어 자동 인식과 직접 지정이 모두 되는 거래소. */
export const liveExchanges: readonly ExchangeMeta[] = EXCHANGES.filter(
  (e) => e.status === 'live',
);

/** 외부에서 받은 거래소 id 검증. */
export function isExchangeId(v: unknown): v is ExchangeId {
  return v === 'upbit' || v === 'binance' || v === 'bitget' || v === 'bybit' || v === 'kraken';
}
