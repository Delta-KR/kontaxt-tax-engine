import Papa from 'papaparse';
import { assertFileSourceIdentity } from '@/lib/parsers/csv-source-identity';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ALL_SPOT_EXCHANGES } from '../spot-catalog';
import { isFileSourceColumn, resolveFileSourceValue, detectFileSource, readFileSourceSample, splitMetadataLine, FILE_SOURCE_SAMPLE_MAX_BYTES, FILE_SOURCE_SAMPLE_MAX_ROWS } from '../file-source-detection';
import { parseFile } from '@/lib/parsers/registry';

const generic = 'Date,Side,Coin,Quantity,Price,Fee\n2026-09-28,BUY,BTC,1,1,0';
const fixture = (name: string) => readFileSync(new URL(`../../parsers/__tests__/fixtures/${name}`, import.meta.url), 'utf8');
const detect = (sample: string, filename = 'export.csv') => detectFileSource({ filename, sample });
const csv = (rows: string[][], delimiter = ',') => Papa.unparse(rows, { delimiter });

describe('catalog-backed source identity with evidence', () => {
  it('exports the same strict source field/value contract for full-file server validation', () => {
    for (const name of ['Exchange', 'exchangeName', 'exchange_id', 'Source Exchange', 'source-exchange', 'Source', '거래소명']) expect(isFileSourceColumn(name)).toBe(true);
    for (const name of ['sourceId', 'source id', 'source_id', 'source asset', 'source currency', 'exchange rate', 'Originator VASP', 'URL']) expect(isFileSourceColumn(name)).toBe(false);
    expect(resolveFileSourceValue(' Gate ')).toBe('gate');
    expect(resolveFileSourceValue('gate-io')).toBe('gate');
    expect(resolveFileSourceValue(' Gate.io ')).toBe('gate');
    for (const value of [null, undefined, 1, {}, 'Ｇａｔｅ', 'Coinbase  Advanced', 'https://gate.io', 'Gate Exchange']) expect(resolveFileSourceValue(value)).toBeUndefined();
  });
  it('covers exactly the current 124 catalog identities without extending parser capability', () => {
    expect(ALL_SPOT_EXCHANGES).toHaveLength(124);
    for (const exchange of ALL_SPOT_EXCHANGES) {
      const labels = new Set([exchange.id, exchange.name, exchange.exportName, ...exchange.aliases]);
      for (const label of labels) {
        for (const source of [csv([['Exchange', 'Date'], [label, '2026-09-28']]), `# Exchange: ${label}\n${generic}`]) {
          expect(detect(source), `${exchange.id}: ${label}`).toMatchObject({ status: 'identified', exchangeId: exchange.id, candidates: [exchange.id], reason: 'single-source' });
        }
        const result = detect(generic, `${label}-trades-20260928.csv`);
        expect(result, `${exchange.id} filename ${label}`).toMatchObject({ status: 'identified', exchangeId: exchange.id, candidates: [exchange.id] });
        expect(result.evidence).toContainEqual(expect.objectContaining({ kind: 'filename', exchangeId: exchange.id }));
        expect(result.evidence.every(item => item.kind !== 'native-header')).toBe(true);
      }
    }
  });
  it.each(['Exchange', 'exchange name', 'exchange id', 'exchange_name', 'exchange_id', 'exchangeId', 'exchange-id', 'source exchange', 'source_exchange', 'sourceExchange', 'source-exchange', 'Source', '거래소', '거래소명'])('recognizes only explicit source header %s', field => {
    const result = detect(csv([[field, 'Date', 'Coin'], [' KuCoIn ', '2026-09-28', 'GATE'], ['kucoin', '2026-09-27', 'OKX']]));
    expect(result).toMatchObject({ status: 'identified', exchangeId: 'kucoin' });
    expect(result.evidence).toEqual([
      { kind: 'column', exchangeId: 'kucoin', matchedAlias: 'kucoin', field, row: 2 },
      { kind: 'column', exchangeId: 'kucoin', matchedAlias: 'kucoin', field, row: 3 },
    ]);
  });
  it.each([',', ';', '\t'])('recognizes the explicit source column with delimiter %j', delimiter => {
    expect(detect(csv([['Exchange', 'Amount', 'Note'], ['Gate', '0,1', 'commas, are content'], ['Gate', '2', 'a; b']], delimiter)))
      .toMatchObject({ status: 'identified', exchangeId: 'gate' });
  });
  it.each(['Exchange: Kraken', '# exchange = Kraken', 'Exchange,Kraken', 'Source;Kraken', '거래소\t크라켄'])('recognizes clear initial metadata %s', metadata => {
    const separator = metadata.includes(';') ? ';' : metadata.includes('\t') ? '\t' : ',';
    const body = csv([['Date', 'Side'], ['2026-09-28', 'BUY']], separator);
    expect(detect(`${metadata}\n${body}`)).toMatchObject({ status: 'identified', exchangeId: 'kraken', evidence: [expect.objectContaining({ kind: 'metadata', exchangeId: 'kraken', row: 1 })] });
  });
  it('supports BOM, CRLF, quoted cells, normalized known labels and metadata plus source column', () => {
    expect(detect('\uFEFF# Exchange: KuCoin\r\n"Exchange","Date"\r\n" KuCoin ","2026-09-28"'))
      .toMatchObject({ status: 'identified', exchangeId: 'kucoin', evidence: [expect.objectContaining({ kind: 'metadata' }), expect.objectContaining({ kind: 'column' })] });
  });
  it.each(['Binance.US', 'Binance TR', 'Binance TH', 'Gate EU', 'OKX EEA', 'OKX US'])('prefers the full regional filename %s over an embedded global name', name => {
    const exchange = ALL_SPOT_EXCHANGES.find(row => row.name === name)!;
    expect(detect(generic, `${name}_trades.csv`)).toMatchObject({ status: 'identified', candidates: [exchange.id], exchangeId: exchange.id });
  });
  it('keeps historic Huobi Japan files under BitTrade instead of global HTX', () => {
    for (const name of ['Huobi', 'Huobi Global', '후오비', 'HTX']) {
      expect(detect(generic, `${name}_trades.csv`).exchangeId).toBe('htx');
      expect(resolveFileSourceValue(name)).toBe('htx');
    }
    for (const name of ['Huobi Japan', '후오비 재팬', '후오비 일본', 'フォビジャパン']) {
      const filename = `${name}_trades.csv`;
      expect(detect(generic, filename)).toMatchObject({ exchangeId: 'bittrade', candidates: ['bittrade'] });
      expect(resolveFileSourceValue(name)).toBe('bittrade');
      expect(() => assertFileSourceIdentity(['Date', 'Side'], 'bittrade', filename)).not.toThrow();
      expect(() => assertFileSourceIdentity(['Date', 'Side'], 'htx', filename)).toThrow();
    }
    for (const name of ['HTX Wallet', 'Huobi Futures', 'Huobi Japan Holdings']) expect(resolveFileSourceValue(name)).toBeUndefined();
  });
  it('supports known aliases with Korean and separator boundaries without substring guesses', () => {
    expect(detect(generic, 'Digital_X_trades.csv').exchangeId).toBe('korbit');
    expect(detect(generic, 'OKX_(US)_trades.csv').exchangeId).toBe('okx-us');
    expect(detect(generic, 'Gate-IO-trades.csv').exchangeId).toBe('gate');
    expect(detect(generic, 'Gate.io-trades.csv').exchangeId).toBe('gate');
    for (const filename of ['delegate.csv', 'agate.csv', 'Coinbase.csv', 'KuCoinFake.csv', 'notbinance.csv', '앞바이낸스뒤.csv'])
      expect(detect(generic, filename).status, filename).toBe('unknown');
  });
});

describe('source fields and ambiguity boundaries', () => {
  it.each([
    'Coin,Symbol,Amount\nGATE,OKX,1',
    'Originator VASP,Beneficiary VASP,Amount\nBinance,Gate,1',
    'URL,Website,Amount\nhttps://kucoin.com,https://binance.com,1',
    'Description,Note\nTrade on Kraken,Exchange: Gate',
    'sourceId,Amount\nkucoin:account:trade:1,1',
    'name,platform,account\nBinance,Gate,OKX',
    'source_url,amount\nhttps://www.kucoin.com,1',
  ])('does not treat unrelated values or counterparties as the originating exchange: %s', sample => {
    expect(detect(sample)).toMatchObject({ status: 'unknown', candidates: [], evidence: [], reason: 'no-source-evidence' });
  });
  it.each(['', 'Unknown Exchange', 'https://kucoin.com', 'Binance / Gate', '=Binance', 'BTC', 'Binance Futures', 'gate.evil.example', 'Ｇａｔｅ', 'Coinbase  Advanced'])('does not accept ambiguous or unregistered explicit value %j', value => {
    const result = detect(csv([['Exchange', 'Date'], ['Gate', '2026-09-28'], [value, '2026-09-27']]), 'Gate.csv');
    expect(result).toMatchObject({ status: 'unknown', reason: 'invalid-source-evidence' });
    expect(result).not.toHaveProperty('exchangeId');
  });
  it('checks every sampled row, every source column and repeated metadata', () => {
    for (const sample of [
      csv([['Exchange', 'Date'], ...Array.from({ length: 240 }, () => ['Gate', '2026-09-28']), ['KuCoin', '2026-09-27']]),
      'Exchange,Source,Date\nGate,KuCoin,2026-09-28',
      '# Exchange: Gate\n# Source: KuCoin\n' + generic,
      'Exchange,Date\nGate,2026-09-28',
    ]) {
      const result = detect(sample, 'KuCoin.csv');
      expect(result).toMatchObject({ status: 'ambiguous', reason: 'conflicting-sources' });
      expect(result).not.toHaveProperty('exchangeId');
      expect(new Set(result.candidates)).toEqual(new Set(['gate', 'kucoin']));
    }
  });
  it('exposes conflicting filename hints as separate evidence, not a first match', () => {
    expect(detect(generic, 'Gate-to-KuCoin.csv')).toMatchObject({ status: 'ambiguous', candidates: ['gate', 'kucoin'] });
    expect(detect(generic, 'Binance-US_to_Binance.csv')).toMatchObject({ status: 'ambiguous', candidates: ['binance', 'binance-us'] });
  });
  it.each(['Exchange,Date\nGate', 'Exchange,Date\nGate,now,extra', 'Exchange,Exchange\nGate,KuCoin', 'Exchange,exchange\nGate,Gate', 'Exchange,Date'])('does not claim a source from incomplete or duplicated source columns: %s', sample => {
    expect(detect(sample).status).not.toBe('identified');
  });
  it('does not treat a late metadata-looking trade row as a new metadata header', () => {
    expect(detect('Note,Date\nExchange: Binance,2026-09-28')).toMatchObject({ status: 'unknown', candidates: [] });
  });
  it('does not retain arbitrary row values in its evidence or failure explanation', () => {
    const secret = 'private-account-secret-marker';
    const result = detect(`Exchange,Note\nUnknown,${secret}`, 'Gate.csv');
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain('Unknown');
  });
});

describe('specific source formats remain separate from economic parsing', () => {
  it.each([
    ['binance', 'binance-spot-sample.csv', 'binance-spot'],
    ['bitget', 'bitget-spot-sample.csv', 'bitget-spot'],
    ['bybit', 'bybit-spot-sample.csv', 'bybit-spot'],
    ['kraken', 'kraken/trades-spec-synthetic.csv', 'kraken-trades'],
  ])('recognizes distinctive %s columns in a neutrally named file', (exchangeId, name, formatId) => {
    expect(detect(fixture(name))).toMatchObject({ status: 'identified', exchangeId,
      evidence: [expect.objectContaining({ kind: 'native-header', exchangeId, formatId })] });
  });
  it('recognizes Bitfinex source-only columns without asserting product, timezone or tax import', () => {
    const result = detect('#,PAIR,AMOUNT,PRICE,FEE,FEE CURRENCY,DATE,ORDER ID\n1,tBTCUSD,1,30000,-3,USD,2026-09-28,2');
    expect(result).toMatchObject({ status: 'identified', exchangeId: 'bitfinex',
      evidence: [{ kind: 'native-header', exchangeId: 'bitfinex', formatId: 'bitfinex-trades-source-csv', row: 1 }] });
    for (const key of ['taxImport', 'product', 'timezone', 'transactions']) expect(result).not.toHaveProperty(key);
  });
  it('keeps unique header recognition with harmless columns and Kraken order-type alias', () => {
    const header = fixture('kraken/trades-spec-synthetic.csv').split('\n')[0].replace('ordertype', 'order-type');
    expect(detect(`${header},Extra\n`)).toMatchObject({ status: 'identified', exchangeId: 'kraken' });
  });
  it('reports overlapping native header signatures or conflict with filename/column/metadata', () => {
    const a = fixture('binance-spot-sample.csv').split('\n')[0].split(','), b = fixture('bybit-spot-sample.csv').split('\n')[0].split(',');
    expect(detect([...new Set([...a, ...b])].join(','))).toMatchObject({ status: 'ambiguous', candidates: ['binance', 'bybit'] });
    expect(detect(fixture('binance-spot-sample.csv'), 'Gate.csv')).toMatchObject({ status: 'ambiguous', candidates: ['binance', 'gate'] });
    expect(detect(`Exchange,${a.join(',')}\nGate,2026-09-28,BTCUSDT,BUY,1,1BTC,1USDT,0USDT`)).toMatchObject({ status: 'ambiguous' });
    expect(detect(`# Exchange: Gate\n${fixture('binance-spot-sample.csv')}`)).toMatchObject({ status: 'ambiguous' });
  });
  it('does not label arbitrary PDFs Upbit based on extension alone', () => {
    expect(detect('%PDF-1.7 binary', 'statement.pdf')).toMatchObject({ status: 'unknown' });
    expect(detect('%PDF-1.7 binary', 'Upbit.pdf')).toMatchObject({ status: 'identified', exchangeId: 'upbit', evidence: [expect.objectContaining({ kind: 'filename' })] });
  });
});

describe('bounded sampling and hostile inputs', () => {
  it('refuses oversized samples, rows, columns and cells without silently selecting a prefix', () => {
    for (const sample of ['x'.repeat(FILE_SOURCE_SAMPLE_MAX_BYTES + 1), '가'.repeat(FILE_SOURCE_SAMPLE_MAX_BYTES / 2),
      csv([['Exchange', 'Date'], ...Array.from({ length: FILE_SOURCE_SAMPLE_MAX_ROWS }, () => ['Gate', 'now'])]),
      csv([Array.from({ length: 65 }, (_, index) => `field${index}`)]), 'Exchange,Note\nGate,' + 'x'.repeat(4097)]) {
      expect(detect(sample, 'Gate.csv')).toMatchObject({ status: 'unknown', reason: 'sample-limit-exceeded' });
    }
  });
  it.each(['../Gate.csv', 'C:\\Gate.csv', 'https://gate.io/trades.csv', 'Gate\u0000.csv', 'x'.repeat(256)])('refuses invalid filename %j', filename => {
    expect(detect(generic, filename)).toMatchObject({ status: 'unknown', reason: 'invalid-source-evidence' });
  });
  it('reads only complete records through the 256-record boundary with quoted newlines', async () => {
    const content = csv([['Exchange', 'Note'], ...Array.from({ length: 400 }, () => ['Gate', 'line one\nline "two"'])]);
    const sample = await readFileSourceSample(new File([content], 'export.csv'));
    expect(Papa.parse(sample, { skipEmptyLines: true }).data).toHaveLength(FILE_SOURCE_SAMPLE_MAX_ROWS);
    expect(detect(sample)).toMatchObject({ status: 'identified', exchangeId: 'gate' });
  });
  it('drops a record cut by the byte cap without splitting multibyte UTF-8 or quoted cells', async () => {
    const safe = csv([['Exchange', 'Note'], ['Gate', 'small']]) + '\r\n';
    const content = safe + csv([['KuCoin', '가'.repeat(FILE_SOURCE_SAMPLE_MAX_BYTES)]]) + '\r\n';
    const sample = await readFileSourceSample(new File([content], 'export.csv'));
    expect(sample).toBe(safe);
    expect(sample).not.toContain('\ufffd'); expect(detect(sample).exchangeId).toBe('gate');
  });
  it('retains a complete final record without newline and rejects invalid UTF-8', async () => {
    const content = 'Exchange,Date\nKuCoin,now';
    expect(await readFileSourceSample(new File([content], 'export.csv'))).toBe(content);
    await expect(readFileSourceSample(new File([new Uint8Array([0xff])], 'export.csv'))).rejects.toThrow();
  });
  it('does not decode binary file contents', async () => {
    for (const name of ['statement.pdf', 'report.xlsx', 'report.xls', 'report.zip'])
      expect(await readFileSourceSample(new File([new Uint8Array([0xff, 0x00])], name))).toBe('');
  });
});

describe('metadata line parsing stays linear on hostile input', () => {
  it('keeps the metadata line contract of the earlier pattern', () => {
    expect(splitMetadataLine('# Exchange: Kraken')).toEqual({ field: 'Exchange', value: 'Kraken' });
    expect(splitMetadataLine('  #  exchange =  Kraken  ')).toEqual({ field: 'exchange', value: 'Kraken' });
    expect(splitMetadataLine('Source: a=b')).toEqual({ field: 'Source', value: 'a=b' });
    expect(splitMetadataLine('Source=a:b')).toEqual({ field: 'Source', value: 'a:b' });
    expect(splitMetadataLine(': Kraken')).toBeUndefined();
    expect(splitMetadataLine('Exchange Kraken')).toBeUndefined();
    expect(splitMetadataLine(`${'x'.repeat(65)}: Kraken`)).toBeUndefined();
    expect(splitMetadataLine(`${'x'.repeat(64)} : Kraken`)).toEqual({ field: 'x'.repeat(64), value: 'Kraken' });
    expect(splitMetadataLine('Exchange: Kra\nken')).toBeUndefined();
  });

  // 300 spaces took 1.6 s and 2,000 took 2,098 s in the old pattern.
  it.each([
    ['spaces', ' '.repeat(4_000) + 'x'],
    ['tabs', '\t'.repeat(4_000) + 'x'],
    ['hash then spaces', '#' + ' '.repeat(4_000) + 'x'],
    ['spaced words', 'a '.repeat(2_000)],
    ['separator after spaces', ' '.repeat(4_000) + ':' + ' '.repeat(4_000)],
  ])('classifies a %s cell without backtracking', (_name, cell) => {
    const started = performance.now();
    detect(`${cell}\n${generic}`);
    detect(cell);
    expect(performance.now() - started).toBeLessThan(250);
  });

  it('parses the reported 402-byte upload quickly through parseFile', async () => {
    const started = performance.now();
    await parseFile(new File([' '.repeat(400) + 'x\n'], 'evil.csv', { type: 'text/csv' })).catch(() => undefined);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
