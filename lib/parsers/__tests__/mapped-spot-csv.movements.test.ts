import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ParsedTransaction } from '@/lib/engine/types';
import { assetMovementRecordSchema } from '@/lib/movements/types';
import { parseMappedSpotCsv, parseMappedSpotCsvWithMovements } from '../mapped-spot-csv';
import { mappedSpotCsvConfigSchema, type MappedSpotCsvConfig } from '../mapped-spot-csv.types';

// Synthetic rows, not a particular exchange's native export.
const header = 'Time,Side,Asset,Quote,Amount,Price,Total,Fee,Fee asset,Trade ID';
const buy = '2026-09-01 01:00:00,BUY,BTC,KRW,2,100,200,0,KRW,t-1';
const config: MappedSpotCsvConfig & { exchangeName: string } = {
  exchangeId: 'gate', exchangeName: 'Gate', accountLabel: 'main',
  columns: { timestamp: 'Time', side: 'Side', base: 'Asset', quote: 'Quote', amount: 'Amount', price: 'Price', total: 'Total', fee: 'Fee', feeCurrency: 'Fee asset', tradeId: 'Trade ID' },
  timestampFormat: 'YYYY-MM-DD HH:mm:ss', timezone: 'KST', sideValues: { buy: 'BUY', sell: 'SELL' }, delimiter: ',',
};
function messageOf(run: () => unknown): string {
  try { run(); } catch (error) { return (error as Error).message; }
  throw new Error('Expected the mapped CSV to be refused');
}

// Without movement values, a deposit row refuses the whole file exactly as before. The currency
// check runs before the side check, so an empty quote is reported as a currency error.
describe('mapped CSV deposit rows without movement values', () => {
  it('refuses a deposit row whose currencies are filled with the side message and its row number', () => {
    const text = [header, buy, '2026-09-01 02:00:00,DEPOSIT,BTC,KRW,1,1,1,0,KRW,d-1'].join('\n');
    expect(messageOf(() => parseMappedSpotCsv(text, config)))
      .toBe('Gate CSV 3번째 행: 지정한 매수·매도 값에 해당하지 않는 거래가 있어요. 체결 유형 열과 매수·매도 값을 확인해 주세요.');
  });

  it('refuses a deposit row with an empty quote with the currency message and its row number', () => {
    const text = [header, buy, '2026-09-01 02:00:00,DEPOSIT,BTC,,1,,,0,BTC,d-1'].join('\n');
    expect(messageOf(() => parseMappedSpotCsv(text, config)))
      .toBe('Gate CSV 3번째 행: 자산·결제·수수료 통화 코드가 없거나 형식이 달라요. 각 통화 열이나 고정값을 확인해 주세요.');
  });
});

const deposit = '2026-09-01 02:00:00,DEPOSIT,btc,,0.123456789012345678,,,,,d-1';
const sell = '2026-09-01 03:00:00,SELL,BTC,KRW,1,150,150,0.5,KRW,t-2';
const withdrawal = '2026-09-01 04:00:00,WITHDRAWAL,BTC,,0.5,,,0.0005,BTC,w-1';
const mixed = [header, buy, deposit, sell, withdrawal].join('\n');
const movementConfig = { ...config, movementValues: { deposit: 'DEPOSIT', withdrawal: 'WITHDRAWAL' } };
const read = (text: string, mapping: MappedSpotCsvConfig & { exchangeName: string } = movementConfig) => parseMappedSpotCsvWithMovements(text, mapping);
const clientConfig = ({ exchangeName: _name, ...rest }: MappedSpotCsvConfig & { exchangeName: string }) => rest;
const economic = (row: ParsedTransaction) => ({ ...row, id: undefined, source: { ...row.source, documentId: undefined, row: undefined } });

describe('mapped CSV deposit and withdrawal rows with explicit movement values', () => {
  it('keeps trades identical to a trade-only file and their original row positions', () => {
    const { trades, movements } = read(mixed);
    const tradeOnly = read([header, buy, sell].join('\n')).trades;
    expect(trades.map(economic)).toEqual(tradeOnly.map(economic));
    expect(trades.map((row) => row.source?.row)).toEqual([0, 2]);
    expect(trades.map((row) => row.source?.market)).toEqual(['BTC/KRW', 'BTC/KRW']);
    const documentId = createHash('sha256').update(mixed).digest('hex');
    expect(new Set([...trades, ...movements].map((row) => row.source?.documentId))).toEqual(new Set([documentId]));
    expect(movements.map((row) => row.source.accountId)).toEqual([trades[0].source?.accountId, trades[0].source?.accountId]);
    expect(parseMappedSpotCsv(mixed, movementConfig).map(economic)).toEqual(trades.map(economic));
  });

  it('reads each movement from the file as written and keeps it out of the calculation', () => {
    const { movements } = read(mixed);
    expect(movements).toEqual([
      { id: expect.stringMatching(/^[a-f0-9]{64}$/), kind: 'deposit', date: '2026-08-31T17:00:00.000Z', asset: 'BTC', amount: '0.123456789012345678', amountBasis: 'unverified',
        fee: null, feeCurrency: null, exchangeId: 'gate', exchange: 'Gate',
        source: { kind: 'file', accountId: expect.stringMatching(/^mapped:/), documentId: expect.any(String), row: 1, tradeId: 'd-1' }, calculation: 'excluded' },
      expect.objectContaining({ kind: 'withdrawal', date: '2026-08-31T19:00:00.000Z', amount: '0.5', fee: '0.0005', feeCurrency: 'BTC', source: expect.objectContaining({ row: 3, tradeId: 'w-1' }) }),
    ]);
    for (const record of movements) expect(assetMovementRecordSchema.safeParse(record).success).toBe(true);
  });

  it('reads a fee with its currency and keeps a zero fee without a currency', () => {
    const embedded = { ...movementConfig, columns: { ...movementConfig.columns, feeCurrency: undefined }, feeFormat: 'amount-currency' as const };
    const head = 'Time,Side,Asset,Quote,Amount,Price,Total,Fee,Trade ID';
    const rows = ['2026-09-01 01:00:00,BUY,BTC,KRW,2,100,200,0 KRW,t-1', '2026-09-01 02:00:00,WITHDRAWAL,eth,,1,,,0.0005 eth,', '2026-09-01 03:00:00,DEPOSIT,ETH,,1,,,0,'];
    expect(read([head, ...rows].join('\n'), embedded).movements.map(({ fee, feeCurrency, source }) => ({ fee, feeCurrency, tradeId: source.tradeId })))
      .toEqual([{ fee: '0.0005', feeCurrency: 'ETH', tradeId: undefined }, { fee: '0', feeCurrency: null, tradeId: undefined }]);
    expect(() => read([head, rows[0], '2026-09-01 02:00:00,WITHDRAWAL,ETH,,1,,,0.0005,'].join('\n'), embedded))
      .toThrow('Gate CSV 3번째 행: 입출금 수수료가 있으면 수수료 통화 열이나 통화가 붙은 수수료 표기가 있어야 해요. 수수료 통화 열을 확인해 주세요.');
    expect(read([header, buy, '2026-09-01 02:00:00,DEPOSIT,BTC,,1,,,0,,'].join('\n')).movements[0]).toMatchObject({ fee: '0', feeCurrency: null });
    expect(() => read([header, buy, '2026-09-01 02:00:00,WITHDRAWAL,BTC,,1,,,0.1,,'].join('\n'))).toThrow(/3번째 행: 입출금 수수료가 있으면/);
    expect(() => read([header, buy, '2026-09-01 02:00:00,WITHDRAWAL,BTC,,1,,,-0.1,BTC,'].join('\n'))).toThrow(/3번째 행: 입출금 수수료는/);
  });

  it('never applies the typed fee currency to a movement fee', () => {
    const typed = { ...movementConfig, columns: { ...movementConfig.columns, feeCurrency: undefined }, constants: { feeCurrency: 'KRW' } };
    const trade = read([header, buy].join('\n'), typed).trades[0];
    expect(trade.feeCurrency).toBe('KRW');
    expect(read([header, buy, '2026-09-01 02:00:00,WITHDRAWAL,BTC,,1,,,0,,'].join('\n'), typed).movements[0]).toMatchObject({ fee: '0', feeCurrency: null });
    expect(() => read([header, buy, '2026-09-01 02:00:00,WITHDRAWAL,BTC,,1,,,0.0005,,'].join('\n'), typed)).toThrow(/3번째 행: 입출금 수수료가 있으면/);
  });

  it('takes the movement asset from the file column only, never from a pair or a typed asset', () => {
    const typedBase = { ...movementConfig, columns: { ...movementConfig.columns, base: undefined }, constants: { base: 'BTC' } };
    const pair = { ...movementConfig, columns: { ...movementConfig.columns, base: undefined, quote: undefined }, pair: { mode: 'separated' as const, column: 'Asset', separator: '/' as const, order: 'base-quote' as const } };
    for (const mapping of [typedBase, pair]) {
      const checked = mappedSpotCsvConfigSchema.safeParse(clientConfig(mapping));
      expect(checked.success).toBe(false);
      expect(checked.error?.issues.map((issue) => issue.message)).toContain('입출금 행은 거래 자산 열이 있는 파일에서만 읽어요. 거래쌍 열이나 고정 통화 대신 거래 자산 열을 연결해 주세요.');
      expect(() => read(mixed, mapping)).toThrow(/설정이 올바르지 않아요/);
    }
    expect(mappedSpotCsvConfigSchema.safeParse(clientConfig({ ...typedBase, movementValues: undefined })).success).toBe(true);
    expect(() => read([header, buy, '2026-09-01 02:00:00,DEPOSIT,,KRW,1,,,,,'].join('\n'))).toThrow('Gate CSV 3번째 행: 입출금 자산 코드가 없거나 형식이 달라요. 거래 자산 열을 확인해 주세요.');
  });

  it('derives the same record IDs from the same file and account only', () => {
    const ids = (text: string, mapping = movementConfig) => read(text, mapping).movements.map((record) => record.id);
    expect(ids(mixed)).toEqual(ids(mixed));
    expect(new Set(ids(mixed)).size).toBe(2);
    expect(ids(mixed, { ...movementConfig, accountLabel: 'second' })).not.toContain(ids(mixed)[0]);
    expect(ids(`${mixed}\n${sell}`)).not.toContain(ids(mixed)[0]);
  });

  it.each(['-0.5', '+1', '0', '0.000', '1,000', '1e3', '.5', '5.', '', '1'.repeat(31), `0.${'1'.repeat(31)}`])('refuses the movement amount %j with its row number', (amount) => {
    expect(() => read([header, buy, `2026-09-01 02:00:00,DEPOSIT,BTC,,"${amount}",,,,,`].join('\n')))
      .toThrow('Gate CSV 3번째 행: 입출금 수량은 부호·쉼표·지수 표기 없이 정수 30자리·소수 30자리 이내의 0보다 큰 숫자여야 해요. 수량 열을 확인해 주세요.');
  });

  it('keeps the 30-digit bounds and still refuses an empty quote on a trade row', () => {
    const amount = `${'9'.repeat(30)}.${'1'.repeat(30)}`;
    expect(read([header, buy, `2026-09-01 02:00:00,DEPOSIT,BTC,,${amount},,,,,`].join('\n')).movements[0].amount).toBe(amount);
    expect(() => read([header, '2026-09-01 01:00:00,BUY,BTC,,2,100,200,0,KRW,t-1'].join('\n'))).toThrow(/2번째 행: 자산·결제·수수료 통화 코드/);
  });

  it('checks an explicit exchange column on movement rows too', () => {
    const text = [`${header},Exchange`, `${buy},Gate`, `${deposit},Binance`].join('\n');
    expect(() => read(text)).toThrow(/3번째 행: 거래소 출처 열/);
  });

  it('reads a movement-only file, still refuses other activity and counts movement rows toward the row limit', () => {
    const only = read([header, deposit, withdrawal].join('\n'));
    expect(only.trades).toEqual([]);
    expect(only.movements.map((record) => record.kind)).toEqual(['deposit', 'withdrawal']);
    expect(() => read([header, buy, '2026-09-01 02:00:00,STAKING,BTC,KRW,1,1,1,0,KRW,s-1'].join('\n')))
      .toThrow('Gate CSV 3번째 행: 지정한 매수·매도·입금·출금 값에 해당하지 않는 거래가 있어요. 체결 유형 열과 각 표기를 확인해 주세요.');
    // A value left unmapped is read as a trade row, so its currencies are checked first as before.
    const unmapped = { ...movementConfig, movementValues: { deposit: 'DEPOSIT' } };
    expect(() => read([header, '2026-09-01 04:00:00,WITHDRAWAL,BTC,KRW,0.5,1,0.5,0,KRW,w-1'].join('\n'), unmapped)).toThrow(/2번째 행: 지정한 매수·매도·입금·출금 값/);
    expect(() => read([header, withdrawal].join('\n'), unmapped)).toThrow(/2번째 행: 자산·결제·수수료 통화 코드/);
    const row = '2026-09-01 02:00:00,DEPOSIT,BTC,,1,,,,,';
    expect(read([header, ...Array.from({ length: 10_000 }, () => row)].join('\n')).movements).toHaveLength(10_000);
    expect(() => read([header, ...Array.from({ length: 10_001 }, () => row)].join('\n'))).toThrow(/1만/);
  });

  it('validates movement values against each other and the side values', () => {
    const client = clientConfig(config);
    const issues = (movementValues: unknown) => {
      const checked = mappedSpotCsvConfigSchema.safeParse({ ...client, movementValues });
      return checked.success ? [] : checked.error.issues.map((issue) => issue.message);
    };
    expect(issues({ deposit: 'BUY' })).toEqual(['입금·출금 표기는 매수·매도 표기와 서로 달라야 해요.']);
    expect(issues({ deposit: 'MOVE', withdrawal: 'MOVE' })).toEqual(['입금·출금 표기는 매수·매도 표기와 서로 달라야 해요.']);
    expect(issues({})).toEqual(['입금이나 출금 표기 중 하나를 적어 주세요.']);
    expect(issues({ deposit: '' })).not.toEqual([]);
    expect(issues({ deposit: 'DEPOSIT', network: 'TRC20' })).not.toEqual([]);
    expect(issues({ withdrawal: ' WITHDRAWAL ' })).toEqual([]);
    // Without movement values the parsed mapping is the same object as before this option existed.
    expect(mappedSpotCsvConfigSchema.parse(client)).toEqual({ ...client });
    expect('movementValues' in mappedSpotCsvConfigSchema.parse(client)).toBe(false);
  });
});
