import type { MappedSpotCsvConfig } from './mapped-spot-csv.types';

type Column = keyof MappedSpotCsvConfig['columns'];
// Suggestions never supply currencies, account identity, timezone, side values or
// trade-pair orientation. The user reviews these before the server parses rows.
const names: Record<Column, readonly string[]> = {
  timestamp: ['timestamp', 'date', 'datetime', 'time', 'trade time', 'execution time', 'date(utc)', '거래일시', '거래시각', '체결시간'],
  side: ['side', 'buy/sell', '매수매도', '매수/매도', '거래구분'],
  base: ['base', 'base asset', 'base currency', '거래자산'],
  quote: ['quote', 'quote asset', 'quote currency', '결제통화'],
  amount: ['amount', 'quantity', 'executed quantity', 'filled quantity', '체결수량'],
  price: ['price', 'execution price', 'trade price', '체결단가'],
  total: ['gross', 'gross total', 'gross amount', '수수료제외체결금액'],
  fee: ['fee', 'commission', '수수료'],
  feeCurrency: ['fee currency', 'fee asset', 'fee coin', 'commission asset', '수수료통화'],
  tradeId: ['trade id', 'fill id', 'execution id', '체결id'],
  orderId: ['order id', '주문id'],
};
const normalize = (value: string) => value.toLowerCase().replace(/[\s_-]+/g, '');

export function suggestMappedSpotColumns(headers: readonly string[]): Partial<Record<Column, string>> {
  const result: Partial<Record<Column, string>> = {};
  for (const [field, aliases] of Object.entries(names)) {
    const accepted = new Set(aliases.map(normalize));
    const matches = headers.filter((header) => accepted.has(normalize(header)));
    if (matches.length === 1) result[field as Column] = matches[0];
  }
  return result;
}
