import Papa from 'papaparse';
import type { ConfirmedCsvFormat } from '../mapped-spot-csv.confirmed-formats';
import type { MappedSpotCsvDelimiter } from '../mapped-spot-csv.types';

// Test-only. A synthetic format under 'gate' that exercises the confirmed-format mechanism.
// It is not an official format and is never exported from the production registry.
export const SYNTHETIC_HEADERS = ['체결일시', '매매구분', '마켓', '체결수량', '체결가격', '거래금액', '수수료', '체결번호'];
const sample = (note: string) => ({ kind: 'sample-observation' as const, note });
const spec = (note: string) => ({ kind: 'spec-statement' as const, note });
export function syntheticFormat(patch: Partial<ConfirmedCsvFormat> = {}): ConfirmedCsvFormat {
  return {
    id: 'synthetic-gate-trades', version: 1, exchangeId: 'gate', delimiter: ',', headers: [...SYNTHETIC_HEADERS],
    preset: {
      columns: { timestamp: '체결일시', side: '매매구분', amount: '체결수량', price: '체결가격', total: '거래금액', fee: '수수료', tradeId: '체결번호' },
      timestampFormat: 'YYYY-MM-DD HH:mm:ss', timezone: 'KST', sideValues: { buy: 'bid', sell: 'ask' },
      pair: { mode: 'separated', column: '마켓', separator: '-', order: 'quote-base' }, feeFormat: 'amount-currency',
    },
    basis: {
      'columns.timestamp': sample('합성 시험 열 이름'), 'columns.side': sample('합성 시험 열 이름'), 'columns.amount': sample('합성 시험 열 이름'),
      'columns.price': sample('합성 시험 열 이름'), 'columns.total': spec('합성 시험 설명: 수수료를 빼기 전 체결 금액'),
      'columns.fee': sample('합성 시험 열 이름'), 'columns.tradeId': sample('합성 시험 열 이름'),
      timestampFormat: sample('합성 시험 표본의 시각 모양'), timezone: spec('합성 시험 설명: 한국 시간'),
      sideValues: spec('합성 시험 설명: bid 매수, ask 매도'), pair: spec('합성 시험 설명: 결제 통화-거래 자산'),
      feeFormat: sample('합성 시험 표본의 수수료 모양'),
    },
    evidence: { kind: 'official-sample', title: '합성 시험 양식 (공식 자료 아님)', reference: 'EVID-20261020-01', receivedAt: '2026-10-20' },
    confirmedAt: '2026-10-20',
    ...patch,
  };
}
/** Data row i (0-based). The server numbers it i + 2, after the header line. */
export function syntheticRow(i: number): string[] {
  return [`2026-09-01 12:${String(i).padStart(2, '0')}:00`, i % 2 ? 'ask' : 'bid', 'KRW-BTC', '0.1', '100000000', '10000000', i === 2 ? '0 KRW' : '5000 KRW', `T-${String(i).padStart(4, '0')}`];
}
/** Seven data rows by default, past the five-row preview. `changes` maps data row index to column overrides. */
export function syntheticCsv(changes: Record<number, Record<string, string>> = {}, options: { count?: number; headers?: string[]; delimiter?: MappedSpotCsvDelimiter } = {}) {
  const headers = options.headers ?? SYNTHETIC_HEADERS;
  const rows = Array.from({ length: options.count ?? 7 }, (_, i) => {
    const row = syntheticRow(i);
    for (const [column, value] of Object.entries(changes[i] ?? {})) row[SYNTHETIC_HEADERS.indexOf(column)] = value;
    return row;
  });
  return Papa.unparse([headers, ...rows], { delimiter: options.delimiter ?? ',' });
}
/** What parseMappedSpotCsv returns for syntheticCsv() with the synthetic preset: KST wall clocks become UTC. */
export function syntheticExpected(count = 7) {
  return {
    userInput: { accountLabel: 'synthetic-main' },
    transactions: Array.from({ length: count }, (_, i) => ({
      type: i % 2 ? 'SELL' : 'BUY', coin: 'BTC', quoteCurrency: 'KRW', amount: 0.1, pricePerUnit: 100000000, total: 10000000,
      fee: i === 2 ? 0 : 5000, feeCurrency: 'KRW', date: `2026-09-01T03:${String(i).padStart(2, '0')}:00.000Z`, tradeId: `T-${String(i).padStart(4, '0')}`,
    })),
  };
}
