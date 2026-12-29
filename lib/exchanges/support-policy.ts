/**
 * 이 코드를 쓰는 쪽에서 막아 둘 현물 거래소. 식별 정보와 연결 코드는 남아 있지만, 여기 적힌 거래소는
 * 새로 가져올 수 없다. 기본값은 비어 있다.
 */
export const EXCLUDED_SPOT_EXCHANGE_IDS: readonly string[] = [];

export function isExcludedSpotExchange(value: unknown): boolean {
  return typeof value === 'string' && EXCLUDED_SPOT_EXCHANGE_IDS.includes(value);
}
