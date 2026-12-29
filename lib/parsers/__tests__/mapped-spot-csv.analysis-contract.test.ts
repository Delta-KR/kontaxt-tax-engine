import { createHash } from 'node:crypto';
import Papa from 'papaparse';
import { describe, expect, it } from 'vitest';
import { ALL_SPOT_EXCHANGES, getSpotExchange } from '@/lib/exchanges/spot-catalog';
import { analyzeMappedSpotCsv } from '../mapped-spot-csv.analysis';
import { parseMappedSpotCsv } from '../mapped-spot-csv';
import { mappedSpotCsvConfigSchema, type MappedSpotCsvConfig, type MappedSpotCsvDelimiter } from '../mapped-spot-csv.types';
import { CONFIRMED_CSV_FORMATS } from '../mapped-spot-csv.confirmed-formats';
import { syntheticCsv, syntheticFormat } from './confirmed-csv-format-fixtures';

// Synthetic compatible CSVs exercise the analysis→production-parser contract.
// Catalog coverage below is identity coverage, never proof of native export support.
const headers = ['Timestamp', 'Side', 'Base', 'Quote', 'Amount', 'Price', 'Gross', 'Fee', 'Fee currency', 'Trade ID', 'Order ID', 'Exchange'];
const id = '000900719925474099312345678901234567890123456789';
const row = ['2026-09-01T12:00:00Z', 'BUY', 'BTC', 'USDT', '0.1', '100', '10', '0.01', 'USDT', id, '000012345678901234567890', 'Gate'];
function csv(rows: string[][] = [[...row], [...row.slice(0, 1), 'SELL', ...row.slice(2)]], columns = headers, delimiter: MappedSpotCsvDelimiter = ',') {
  return Papa.unparse([columns, ...rows], { delimiter });
}
function inferredConfig(text: string, exchangeId = 'gate', patch: Partial<MappedSpotCsvConfig> = {}): MappedSpotCsvConfig {
  const analysis = analyzeMappedSpotCsv(text);
  return mappedSpotCsvConfigSchema.parse({ exchangeId, accountLabel: 'confirmed-main-account', delimiter: analysis.delimiter, ...analysis.suggestions, ...patch });
}
function parse(text: string, config = inferredConfig(text), filename = 'neutral-trades.csv') {
  return parseMappedSpotCsv(text, { ...config, exchangeName: getSpotExchange(config.exchangeId)!.exportName }, { sourceFilename: filename });
}
function sixth(changes: Record<string, string>) {
  const rows = Array.from({ length: 6 }, (_, index) => row.map((value, column) => headers[column] === 'Side' ? index % 2 ? 'SELL' : 'BUY' : value));
  for (const [key, value] of Object.entries(changes)) rows[5][headers.indexOf(key)] = value;
  return csv(rows);
}

describe('independent synthetic analysis and authoritative parser roundtrips', () => {
  it.each([',', ';', '\t'] as const)('roundtrips every registered catalog identity and alias with %j without changing economics', delimiter => {
    for (const exchange of ALL_SPOT_EXCHANGES) {
      const identities = [...new Set([exchange.id, exchange.name, exchange.exportName, ...exchange.aliases])];
      const text = csv(identities.flatMap(identity => ['BUY', 'SELL'].map(side => row.map((value, index) => index === 1 ? side : index === 11 ? identity : value))), headers, delimiter);
      const analysis = analyzeMappedSpotCsv(text), config = inferredConfig(text, exchange.id);
      const transactions = parse(text, config, `${exchange.id}-trades.csv`);
      expect(analysis.delimiter).toBe(delimiter);
      expect(analysis.rowCount).toBe(identities.length * 2);
      expect(transactions).toHaveLength(analysis.rowCount);
      for (const [index, transaction] of transactions.entries()) {
        expect(transaction).toMatchObject({ type: index % 2 ? 'SELL' : 'BUY', exchange: exchange.exportName, coin: 'BTC', quoteCurrency: 'USDT', amount: 0.1, pricePerUnit: 100, total: 10, fee: 0.01, feeCurrency: 'USDT' });
        expect(transaction.date.toISOString()).toBe('2026-09-01T12:00:00.000Z');
        expect(transaction.source).toMatchObject({ row: index, tradeId: id, orderId: row[10], documentId: createHash('sha256').update(text).digest('hex') });
      }
    }
  });

  it('preserves exact large identifiers and source document bytes while bounding the visible sample', () => {
    const text = '\uFEFF' + sixth({ 'Trade ID': '000' + '9'.repeat(200), 'Order ID': '000' + '8'.repeat(200) });
    const analysis = analyzeMappedSpotCsv(text), transactions = parse(text);
    expect(analysis).toMatchObject({ rowCount: 6, hasMore: true });
    expect(analysis.rows).toHaveLength(5); expect(analysis.rows[0][9]).toBe(id);
    expect(transactions[5].source).toMatchObject({ row: 5, tradeId: '000' + '9'.repeat(200), orderId: '000' + '8'.repeat(200), documentId: createHash('sha256').update(text).digest('hex') });
    expect(transactions[0].source?.accountId).not.toContain('confirmed-main-account');
  });

  it('keeps source guards authoritative for a conflicting sixth row or matching economic headers', () => {
    const good = csv(), config = inferredConfig(good);
    const conflict = sixth({ Exchange: 'Binance' });
    expect(analyzeMappedSpotCsv(conflict).rowCount).toBe(6);
    expect(() => parse(conflict, config)).toThrow(/7번째 행.*거래소 출처/);
    expect(() => parse(good, config, 'Binance.csv')).toThrow(/파일 이름·원본 열/);
    const extra = Papa.unparse([[...headers, 'source_exchange'], [...row, 'Binance']]);
    expect(() => parse(extra, config, 'Gate.csv')).toThrow(/거래소 출처/);
  });

  it('uses explicit gross and never promotes net proceeds to a gross amount', () => {
    const columns = [...headers, 'Net', 'Net proceeds', 'Total'];
    const text = csv([ [...row, '9.99', '9.99', '9.99'], [...row.slice(0, 1), 'SELL', ...row.slice(2), '9.99', '9.99', '9.99'] ], columns);
    const analysis = analyzeMappedSpotCsv(text);
    expect(analysis.suggestions.columns.total).toBe('Gross');
    expect(parse(text).every(transaction => transaction.total === 10)).toBe(true);
    const inconsistent = sixth({ Gross: '9.99' });
    expect(() => parse(inconsistent, inferredConfig(text))).toThrow(/수량.*단가.*거래금액/);
  });

  it('does not use an ambiguous amount, joined-pair suffix or a bare fee to invent currencies', () => {
    const text = 'Timestamp,Side,Pair,Amount,Quantity,Price,Fee\n2026-09-01T12:00:00Z,BUY,BTCUSDT,0.1,0.1,100,0\n2026-09-01T13:00:00Z,SELL,BTCUSDT,0.1,0.1,100,0';
    const analysis = analyzeMappedSpotCsv(text);
    expect(analysis.suggestions.columns.amount).toBeUndefined();
    expect(analysis.suggestions.pair).toBeUndefined();
    expect(analysis.suggestions.constants?.quote).toBeUndefined();
    expect(analysis.suggestions.constants?.feeCurrency).toBeUndefined();
    expect(() => inferredConfig(text)).toThrow();
  });

  it.each([
    ['Side', 'buy', 'sideValues'],
    ['Side', 'TRANSFER', 'sideValues'],
    ['Timestamp', '2026-09-01T13:00:00+09:00', 'timezone'],
    ['Timestamp', '2026-09-01 13:00:00', 'timestampFormat'],
  ] as const)('does not infer %s from only the first five rows when later evidence is %s', (field, value, setting) => {
    const text = sixth({ [field]: value });
    const analysis = analyzeMappedSpotCsv(text);
    expect(analysis.rowCount).toBe(6); expect(analysis.hasMore).toBe(true);
    expect(analysis.suggestions[setting]).toBeUndefined();
    expect(() => parse(text, inferredConfig(csv()))).toThrow();
  });

  it('does not silently coerce a sixth unsupported amount even when a user supplies the missing column', () => {
    for (const amount of ['9007199254740993', '0.1234567890123456', '0.0000000000000000001']) {
      const text = sixth({ Amount: amount });
      expect(analyzeMappedSpotCsv(text).rowCount).toBe(6);
      expect(() => parse(text, inferredConfig(csv()))).toThrow(/지원 범위/);
    }
  });

  it('preserves a supported smallest amount without converting numeric cells during analysis', () => {
    const rows = ['BUY', 'SELL'].map(side => row.map((value, index) => index === 1 ? side : index === 4 ? '0.000000000000000001' : index === 5 ? '10000000000' : index === 6 ? '0.00000001' : value));
    const text = csv(rows), analysis = analyzeMappedSpotCsv(text);
    expect(analysis.rows[0][4]).toBe('0.000000000000000001');
    expect(parse(text)[0]).toMatchObject({ amount: 1e-18, pricePerUnit: 1e10, total: 1e-8 });
  });

  it('validates the entire CSV shape even though only five rows are displayed', () => {
    const text = csv(Array.from({ length: 5 }, () => [...row]));
    for (const tail of ['\n2026-09-01T12:00:00Z,BUY', '\n"unterminated', '\n' + [...row, 'unexpected'].join(',')]) {
      expect(() => analyzeMappedSpotCsv(text + tail)).toThrow();
    }
  });

  it('ignores delimiter characters inside quoted data and keeps evidence bound to actual columns', () => {
    const text = csv([ [...row, 'memo, with; embedded\ttokens'], [...row.slice(0, 1), 'SELL', ...row.slice(2), 'second line\nwith a comma,'] ], [...headers, 'Note'], ';');
    const analysis = analyzeMappedSpotCsv(text);
    expect(analysis.delimiter).toBe(';'); expect(analysis.rowCount).toBe(2);
    expect(parse(text)).toHaveLength(2);
    expect(analysis.evidence.length).toBeGreaterThan(0);
    for (const evidence of analysis.evidence) {
      expect(['header', 'rows']).toContain(evidence.source);
      expect(evidence.columns.length).toBeGreaterThan(0);
      expect(evidence.columns.every(column => analysis.headers.includes(column))).toBe(true);
    }
  });
});

describe('explicit unit and source-shape evidence', () => {
  it('roundtrips currencies supplied by explicit unit headers without guessing from trading symbols', () => {
    const text = 'Time (KST);Side;Amount (BTC);Price (KRW);Fee (KRW)\n2026-09-01 12:00:00;매수;0.1;100;0\n2026-09-01 13:00:00;매도;0.2;100;0.01';
    const analysis = analyzeMappedSpotCsv(text);
    expect(analysis.suggestions.constants).toEqual({ base: 'BTC', quote: 'KRW', feeCurrency: 'KRW' });
    const transactions = parse(text);
    expect(transactions.map(tx => [tx.type, tx.coin, tx.quoteCurrency, tx.feeCurrency, tx.total])).toEqual([['BUY', 'BTC', 'KRW', 'KRW', 10], ['SELL', 'BTC', 'KRW', 'KRW', 20]]);
    expect(transactions[0].date.toISOString()).toBe('2026-09-01T03:00:00.000Z');
  });

  it('does not override an explicit currency conflict that appears after the display sample', () => {
    const annotated = headers.map(header => header === 'Price' ? 'Price (KRW)' : header);
    const text = csv(Array.from({ length: 6 }, (_, index) => row.map((value, column) => column === 3 ? index === 5 ? 'USD' : 'KRW' : value)), annotated);
    const analysis = analyzeMappedSpotCsv(text);
    expect(analysis.rowCount).toBe(6); expect(analysis.suggestions.columns.price).toBeUndefined();
    expect(analysis.suggestions.constants?.quote).toBeUndefined();
    expect(() => inferredConfig(text)).toThrow();
  });

  it('accepts per-row currencies inside combined fees but not a sixth bare or negative fee', () => {
    const columns = headers.filter(header => header !== 'Fee currency');
    const rows = Array.from({ length: 6 }, (_, index) => row.filter((_, column) => column !== 8).map((value, column) => column === 1 ? index % 2 ? 'SELL' : 'BUY' : column === 7 ? index === 5 ? '0.1 BNB' : '0 USDT' : value));
    const text = csv(rows, columns), config = inferredConfig(text);
    expect(config.feeFormat).toBe('amount-currency');
    expect(parse(text, config)[5]).toMatchObject({ fee: 0.1, feeCurrency: 'BNB' });
    for (const badFee of ['0', '-0.1 BNB']) {
      const badRows = rows.map(value => [...value]); badRows[5][7] = badFee;
      const bad = csv(badRows, columns), analysis = analyzeMappedSpotCsv(bad);
      expect(analysis.suggestions.feeFormat).toBeUndefined();
      expect(analysis.suggestions.columns.fee).toBeUndefined();
      expect(() => parse(bad, config)).toThrow(/7번째 행/);
    }
  });

  it('uses a declared pair orientation, including a numeric-leading asset, without guessing from the symbol suffix', () => {
    const text = 'Timestamp,Side,Quote/Base,Amount,Price,Fee\n2026-09-01T12:00:00Z,BUY,KRW-1000SHIB,1,100,0 KRW\n2026-09-01T13:00:00Z,SELL,BTC-ETH,1,0.1,0.001 BNB';
    const config = inferredConfig(text);
    expect(config.pair).toMatchObject({ mode: 'separated', column: 'Quote/Base', separator: '-', order: 'quote-base' });
    expect(parse(text, config).map(tx => [tx.coin, tx.quoteCurrency, tx.feeCurrency])).toEqual([['1000SHIB', 'KRW', 'KRW'], ['ETH', 'BTC', 'BNB']]);
    const generic = text.replace('Quote/Base', 'Pair');
    expect(analyzeMappedSpotCsv(generic).suggestions.pair).toBeUndefined();
  });

  it('does not infer epoch units or a local timezone from digit count or exchange identity alone', () => {
    for (const timestamp of ['1788264000000', '1788264000']) {
      const text = csv(['BUY', 'SELL'].map(side => row.map((value, column) => column === 0 ? timestamp : column === 1 ? side : value)));
      const analysis = analyzeMappedSpotCsv(text);
      expect(analysis.suggestions.timestampFormat).toBeUndefined(); expect(analysis.suggestions.timezone).toBeUndefined();
    }
    const text = csv(['BUY', 'SELL'].map(side => row.map((value, column) => column === 0 ? '2026-09-01 12:00:00' : column === 1 ? side : value)));
    const analysis = analyzeMappedSpotCsv(text);
    expect(analysis.suggestions.timestampFormat).toBe('YYYY-MM-DD HH:mm:ss'); expect(analysis.suggestions.timezone).toBeUndefined();
    expect(() => inferredConfig(text)).toThrow();
    expect(parse(text, inferredConfig(text, 'gate', { timezone: 'KST' }))[0].date.toISOString()).toBe('2026-09-01T03:00:00.000Z');
  });
});

describe('exchange identity alone changes nothing', () => {
  const texts = () => [
    csv(), sixth({ Side: 'TRANSFER' }), csv(['BUY', 'SELL'].map(side => row.map((value, column) => column === 0 ? '2026-09-01 12:00:00' : column === 1 ? side : value))),
    'Time (KST);Side;Amount (BTC);Price (KRW);Fee (KRW)\n2026-09-01 12:00:00;매수;0.1;100;0\n2026-09-01 13:00:00;매도;0.2;100;0.01',
    syntheticCsv(), syntheticCsv({}, { delimiter: ';' }),
  ];
  it('gives every catalog exchange the file-only analysis with the production registry', () => {
    for (const text of texts()) {
      const fileOnly = analyzeMappedSpotCsv(text);
      for (const exchange of ALL_SPOT_EXCHANGES) {
        expect(analyzeMappedSpotCsv(text, undefined, { exchangeId: exchange.id })).toEqual(fileOnly);
        expect(analyzeMappedSpotCsv(text, undefined, { exchangeId: exchange.id, confirmedFormats: CONFIRMED_CSV_FORMATS })).toEqual(fileOnly);
      }
    }
  });
  it('uses a confirmed format only for its own exchange, delimiter and exact header row', () => {
    const formats = [syntheticFormat()];
    for (const text of texts()) {
      const fileOnly = analyzeMappedSpotCsv(text);
      for (const exchange of ALL_SPOT_EXCHANGES) {
        const result = analyzeMappedSpotCsv(text, undefined, { exchangeId: exchange.id, confirmedFormats: formats });
        if (exchange.id === 'gate' && text === syntheticCsv()) expect(result.confirmedFormat?.status).toBe('applied');
        else expect(result).toEqual(fileOnly);
      }
    }
  });
});

describe('confirmed preset roundtrips through the authoritative parser', () => {
  // Synthetic test-only format; not an official exchange export.
  const format = syntheticFormat({ delimiter: ';' }), formats = [format];
  const confirmedConfig = (text: string) => {
    const analysis = analyzeMappedSpotCsv(text, undefined, { exchangeId: 'gate', confirmedFormats: formats });
    return { analysis, config: mappedSpotCsvConfigSchema.parse({ exchangeId: 'gate', accountLabel: 'confirmed-main-account', delimiter: analysis.delimiter, ...analysis.suggestions }) };
  };
  it('reads KST wall clocks from the stated format as UTC instants', () => {
    const text = syntheticCsv({}, { delimiter: ';' }), { analysis, config } = confirmedConfig(text);
    expect(analysis.delimiter).toBe(';'); expect(analysis.confirmedFormat?.status).toBe('applied');
    const transactions = parse(text, config, 'gate-trades.csv');
    expect(transactions).toHaveLength(7);
    expect(transactions[0].date.toISOString()).toBe('2026-09-01T03:00:00.000Z');
    expect(transactions.map(tx => [tx.type, tx.coin, tx.quoteCurrency, tx.total, tx.fee, tx.source?.tradeId])).toEqual(
      Array.from({ length: 7 }, (_, i) => [i % 2 ? 'SELL' : 'BUY', 'BTC', 'KRW', 10000000, i === 2 ? 0 : 5000, `T-000${i}`]));
  });
  it('keeps a seventh-row conflict out of the preset, and the parser still refuses the preset config', () => {
    const good = syntheticCsv({}, { delimiter: ';' }), bad = syntheticCsv({ 6: { 매매구분: 'TRANSFER' } }, { delimiter: ';' });
    const analysis = analyzeMappedSpotCsv(bad, undefined, { exchangeId: 'gate', confirmedFormats: formats });
    expect(analysis.confirmedFormat).toMatchObject({ status: 'mismatch', fields: ['sideValues'], firstRow: 8 });
    expect(analysis.suggestions).toEqual(analyzeMappedSpotCsv(bad).suggestions);
    expect(() => parse(bad, confirmedConfig(good).config, 'gate-trades.csv')).toThrow(/8번째 행/);
  });
});
