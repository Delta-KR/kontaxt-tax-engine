// 공개 자료로 확인한 CSV 양식. 데이터와 타입만 두고 실행 시점 import 는 쓰지 않는다.
import type { SpotExchangeId } from '@/lib/exchanges/spot-catalog';
import type { MappedSpotCsvConfig, MappedSpotCsvDelimiter } from './mapped-spot-csv.types';

/** Column meanings a known format may fill. Never timezone, side values, pair order, a gross total, currency
 * columns or value shapes: public material is not the exchange's own statement, and the file must show those. */
export const KNOWN_FORMAT_COLUMNS = ['timestamp', 'side', 'amount', 'price', 'fee', 'feeCurrency', 'tradeId', 'orderId'] as const satisfies readonly (keyof MappedSpotCsvConfig['columns'])[];
export type KnownCsvColumn = typeof KNOWN_FORMAT_COLUMNS[number];
/**
 * exchange-template: a blank file or header row the exchange sent, without field definitions.
 * public-parser: an open-source importer or a real export attached to its tests or issues.
 * public-guide: a tax tool or exchange help page that names the columns.
 */
export interface KnownCsvSource { kind: 'exchange-template' | 'public-parser' | 'public-guide'; reference: string; seen: string }
export interface KnownCsvFormat {
  /** Lowercase, never reused, same grammar as confirmed formats. */
  id: string;
  version: number;
  exchangeId: SpotExchangeId;
  delimiter: MappedSpotCsvDelimiter;
  /** The exact trimmed NFC header row in file order. */
  headers: readonly string[];
  columns: Partial<Record<KnownCsvColumn, string>>;
  /** Only when the sources say which value of an unmapped column marks spot trades in a file that mixes them with
   * margin rows or other records. The analysis then checks and reads those rows only, and the form shows how many
   * rows of each other value stay out of the ledger. */
  rowFilter?: { column: string; value: string };
  /** One note per column, and for rowFilter: what the sources say it holds. */
  basis: Partial<Record<`columns.${KnownCsvColumn}` | 'rowFilter', string>>;
  /** One exchange template, or at least two independent public sources that show this exact header row. */
  sources: readonly KnownCsvSource[];
  /** YYYY-MM-DD. Shown to users; there is no automatic expiry. */
  checkedAt: string;
}

/** Exact headers only. */
export const KNOWN_CSV_FORMATS: readonly KnownCsvFormat[] = Object.freeze([
  {
    // The 'RFC 4180 (new)' transaction export. Trades are Type 'Market' rows with Buy or Sell in Subtype.
    id: 'bitstamp-transactions', version: 1, exchangeId: 'bitstamp', delimiter: ',',
    headers: ['ID', 'Account', 'Type', 'Subtype', 'Datetime', 'Amount', 'Amount currency', 'Value', 'Value currency', 'Rate', 'Rate currency', 'Fee', 'Fee currency', 'Order ID'],
    columns: { timestamp: 'Datetime', side: 'Subtype', amount: 'Amount', price: 'Rate', fee: 'Fee', feeCurrency: 'Fee currency', orderId: 'Order ID' },
    rowFilter: { column: 'Type', value: 'Market' },
    basis: {
      'columns.timestamp': '체결 시각 열', 'columns.side': 'Market 행의 Buy·Sell 열', 'columns.amount': '거래 자산 수량 열, 통화는 Amount currency',
      'columns.price': '단가 열, 통화는 Rate currency', 'columns.fee': '수수료 열', 'columns.feeCurrency': '수수료 통화 열', 'columns.orderId': '주문 ID 열, 한 주문에 여러 행',
      rowFilter: 'Type 열이 Market인 행이 체결, 입금·출금 등은 다른 Type 값',
    },
    sources: [
      { kind: 'public-parser', reference: 'https://github.com/BittyTax/BittyTax/pull/364', seen: '2024-04-21' },
      { kind: 'public-parser', reference: 'https://github.com/bjorn/raccoin/blob/master/src/bitstamp.rs', seen: '2026-09-29' },
    ],
    checkedAt: '2026-11-05',
  },
  {
    // One combined history (trades, deposits, withdrawals). Spot trades are Category 'Spot Trading'.
    id: 'binance-us-transactions', version: 1, exchangeId: 'binance-us', delimiter: ',',
    headers: ['User ID', 'Time', 'Category', 'Operation', 'Order ID', 'Transaction ID', 'Primary Asset', 'Realized Amount For Primary Asset',
      'Realized Amount for Primary Asset in USD', 'Base Asset', 'Realized Amount For Base Asset', 'Realized Amount For Base Asset In USD',
      'Quote Asset', 'Realized Amount for Quote Asset', 'Realized Amount for Quote Asset in USD', 'Fee Asset', 'Realized Amount for Fee Asset',
      'Realized Amount for Fee Asset in USD', 'Payment Method', 'Withdraw Method', 'Additional Note'],
    columns: { timestamp: 'Time', side: 'Operation', amount: 'Realized Amount For Base Asset', fee: 'Realized Amount for Fee Asset', feeCurrency: 'Fee Asset', orderId: 'Order ID' },
    // Category Buy, Sell, Quick Buy, Quick Sell and Convert rows are trades too, but there Base Asset holds what was paid and
    // Quote Asset what was received (BittyTax, a Koinly forum row), the reverse of Spot Trading rows. They stay out and are listed by value.
    rowFilter: { column: 'Category', value: 'Spot Trading' },
    basis: {
      'columns.timestamp': '거래 시각 열', 'columns.side': 'Spot Trading 행의 Buy·Sell 열', 'columns.amount': 'Base Asset 기준 수량 열',
      'columns.fee': 'Fee Asset 기준 수수료 열', 'columns.feeCurrency': '수수료 통화 열', 'columns.orderId': '주문 ID 열',
      rowFilter: 'Category 열이 Spot Trading인 행이 현물 체결. Buy·Quick Buy·Convert 행은 Base·Quote 열의 뜻이 반대라 읽지 않음',
    },
    sources: [
      { kind: 'public-parser', reference: 'https://github.com/BittyTax/BittyTax/blob/master/src/bittytax/conv/parsers/binance_us.py', seen: '2025-12-29' },
      { kind: 'public-parser', reference: 'https://github.com/dTaxLab/dtax/blob/8c7a9af89b/packages/tax-engine/src/__tests__/csv-binance.test.ts', seen: '2026-07-29' },
    ],
    checkedAt: '2026-11-05',
  },
  {
    // Order History 'Buys/Sells CSV'. Dates are day first without seconds or a zone ('29/7/2022 09:12'), so the user picks
    // D/M/YYYY HH:mm and the timezone. Fee cells carry their currency ('15 AUD'). Total AUD is the AUD paid including the fee
    // on buys and received after it on sells, and Total (inc GST) is in the quote coin, so neither is mapped as a gross amount.
    // Files saved again in a spreadsheet write one-digit hours ('2/06/2022 0:15') and stop at that row. Some files spell
    // 'Tansaction Date'; only one source shows that row, so it is not listed.
    id: 'coinspot-orders', version: 1, exchangeId: 'coinspot', delimiter: ',',
    headers: ['Transaction Date', 'Type', 'Market', 'Amount', 'Rate inc. fee', 'Rate ex. fee', 'Fee', 'Fee AUD (inc GST)', 'GST AUD', 'Total AUD', 'Total (inc GST)'],
    columns: { timestamp: 'Transaction Date', side: 'Type', amount: 'Amount', price: 'Rate ex. fee', fee: 'Fee' },
    basis: {
      'columns.timestamp': '체결 일시 열, 일·월 순서이고 초와 시간대 없음', 'columns.side': 'Buy·Sell 열', 'columns.amount': 'Market 앞쪽 자산의 수량 열',
      'columns.price': '수수료가 들어가지 않은 체결 단가 열 (Rate inc. fee는 수수료를 넣은 단가)', 'columns.fee': '수수료 열, 결제 통화가 붙어 적힘',
    },
    sources: [
      { kind: 'public-parser', reference: 'https://github.com/kstockk/ledger-importers/blob/main/importers/coinspot/__init__.py', seen: '2025-02-08' },
      { kind: 'public-parser', reference: 'https://github.com/Headstart-Finances-Australia-Pty-Ltd/HSLedger/blob/HEAD/data/Trial%20Crypto%20Trading%20Data/Coinspot%20orderhistory.csv', seen: '2026-02-11' },
      { kind: 'public-parser', reference: 'https://github.com/luizfds/wealth-planner/blob/main/tests/brokertrades.test.js', seen: '2026-10-20' },
    ],
    checkedAt: '2026-11-05',
  },
  {
    // 取引所 約定履歴 (user_spot_trades_*.csv). Spot rows are 現物; margin rows (信用新規, 信用決済) share the file and stay out.
    // 取引id is unique within a pair, which the ledger identity already scopes by market. Fees are in the quote
    // currency with no fee-currency column, and a negative fee is a maker rebate the parser refuses.
    id: 'bitbank-spot-trades', version: 1, exchangeId: 'bitbank', delimiter: ',',
    headers: ['注文id', '取引id', '通貨ペア', '現物/信用', 'タイプ', '売/買', '数量', '価格', '実現損益', '発生手数料', '実現手数料', '実現利息', 'm/t', '取引日時'],
    columns: { timestamp: '取引日時', side: '売/買', amount: '数量', price: '価格', fee: '実現手数料', tradeId: '取引id', orderId: '注文id' },
    rowFilter: { column: '現物/信用', value: '現物' },
    basis: {
      'columns.timestamp': '체결 일시 열, 시간대 표기 없음', 'columns.side': 'buy·sell 열', 'columns.amount': '거래 자산 수량 열', 'columns.price': '결제 통화 기준 단가 열',
      'columns.fee': '확정 수수료 열, 현물 행에서는 발생 수수료와 같음 (bitbank GitHub 개발 문서)', 'columns.tradeId': '체결 ID 열, 거래쌍 안에서 고유 (bitbank GitHub 개발 문서)', 'columns.orderId': '주문 ID 열',
      rowFilter: '현물/신용 열이 現物인 행이 현물 체결, 信用新規·信用決済는 신용 거래 (bitbank GitHub 개발 문서 bitbank-lab-cli)',
    },
    sources: [
      { kind: 'public-guide', reference: 'https://support.cryptolinc.com/hc/ja/articles/8028396157711', seen: '2026-04-14' },
      { kind: 'public-parser', reference: 'https://github.com/maki04591128-tech/kakuteishinnkoku/blob/HEAD/src/lib/crypto/exchangeCsv.ts', seen: '2026-09-17' },
    ],
    checkedAt: '2026-11-05',
  },
] as KnownCsvFormat[]);

/** The single entry with the same exchange, delimiter and ordered header row. */
export function findKnownCsvFormat(
  exchangeId: string, headers: readonly string[], delimiter: string, formats: readonly KnownCsvFormat[] = KNOWN_CSV_FORMATS,
): KnownCsvFormat | undefined {
  const matches = formats.filter((format) => format.exchangeId === exchangeId && format.delimiter === delimiter
    && format.headers.length === headers.length && format.headers.every((header, index) => header === headers[index]));
  return matches.length === 1 ? matches[0] : undefined;
}
