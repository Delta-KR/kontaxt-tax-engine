import type { TransactionSource } from './types';

/** Fixed-order comparison keeps a native interpretation change visible even
 * when rounded KRW amounts and the exchange fill identity are unchanged. */
export function cryptoComSourceKey(source: TransactionSource | undefined): string | null {
  const detail = source?.cryptoCom;
  return detail ? JSON.stringify([detail.timestampKind, detail.feeCredits ?? null,
    detail.quoteCurrencyKind ?? null, detail.feeCurrencyKind ?? null]) : null;
}

export function cryptoComCurrencyLabel(currency: string, kind?: 'usd-bundle'): string {
  return kind === 'usd-bundle' && currency === 'USD' ? 'USD 통합 잔고' : currency;
}

export function cryptoComSourceLabel(source: TransactionSource | undefined): string | undefined {
  const detail = source?.cryptoCom;
  if (!detail) return undefined;
  return [detail.timestampKind === 'execution' ? '체결 시각 기준' : '기록 생성 시각 기준',
    ...(detail.quoteCurrencyKind ? ['거래대금: USD·USDC 통합 잔고(원문 USD)'] : []),
    ...(detail.feeCurrencyKind ? ['수수료: USD·USDC 통합 잔고(원문 USD)'] : []),
    ...(detail.feeCredits !== undefined ? [`수수료 크레딧 원문: ${detail.feeCredits} (코인 수수료에 합산하지 않음)`] : []),
  ].join('; ');
}
