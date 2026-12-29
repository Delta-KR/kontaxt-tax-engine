import { describe, expect, it } from 'vitest';
import Papa from 'papaparse';
import { parseText as binance } from '../binance-spot.parser';
import { parseText as bitget } from '../bitget-spot.parser';
import { parseText as bybit } from '../bybit-spot.parser';
import { parseFile, parseFileAs } from '../registry';
import { ParseError } from '../parser.interface';

const cases = [
  { id: 'binance', name: '바이낸스', parse: binance,
    headers: ['Time','Pair','Side','Price','Executed','Amount','Fee'],
    row: ['27-03-10 09:00:00','BTCUSDT','SELL','100','2BTC','200USDT','0USDT'],
    required: ['Time','Pair','Side','Price','Executed','Amount','Fee'] },
  { id: 'bitget', name: '비트겟', parse: bitget,
    headers: ['Date','Trading pair','Base Asset','Quote Asset','Direction','Price','Amount','Total','Fee','Fee Coin'],
    row: ['2027-03-10 09:00:00','BTCUSDT','BTC','USDT','SELL','100','2','200','0','USDT'],
    required: ['Date','Base Asset','Quote Asset','Direction','Price','Amount','Total','Fee'] },
  { id: 'bybit', name: '바이빗', parse: bybit,
    headers: ['Spot Pairs','Order Type','Direction','feeCoin','ExecFeeV2','Filled Value','Filled Price','Filled Quantity','Fees','Transaction ID','Order No.','Timestamp (UTC)'],
    row: ['BTCUSDT','Market','SELL','USDT','0','200','100','2','0','t1','o1','2027-03-10 09:00:00'],
    required: ['Spot Pairs','Direction','Filled Value','Filled Price','Filled Quantity','Fees','Timestamp (UTC)'] },
] as const;
const csv = (headers: readonly string[], rows: readonly (readonly string[])[]) => Papa.unparse({fields: [...headers],data: rows.map(row => [...row])});

for (const exchange of cases) describe(`${exchange.id} CSV record completeness`, () => {
  it.each(exchange.required)('rejects a mixed file containing missing %s instead of returning its valid prefix', column => {
    for (const value of ['', ' ', '\t']) {
      const broken: string[] = [...exchange.row]; broken[exchange.headers.indexOf(column as never)] = value;
      for (const rows of [[exchange.row, broken], [broken, exchange.row], [broken]]) {
        const text = csv(exchange.headers, rows);
        try { exchange.parse(text); throw new Error('damaged record accepted'); }
        catch (error) {
          expect(error).toBeInstanceOf(ParseError);
          expect((error as Error).message).toContain(exchange.name);
          expect((error as Error).message).toContain(column);
          expect((error as Error).message).toContain(`${rows[0] === exchange.row ? 2 : 1}번째 행`);
          expect((error as Error).message).toContain('원본 CSV');
        }
      }
    }
  });
  it('keeps zeros and skips only empty records, without shifting document row identities', () => {
    const empty = exchange.headers.map(() => '');
    const whitespace = exchange.headers.map(() => ' \t');
    const text = csv(exchange.headers, [exchange.row, empty, whitespace, exchange.row]);
    const rows = exchange.parse(text);
    expect(rows).toHaveLength(2); expect(rows.map(r=>r.source?.row)).toEqual([0,3]);
    expect(rows.every(r=>r.fee===0 && r.amount===2)).toBe(true);
    expect(exchange.parse(csv(exchange.headers,[empty,whitespace]))).toEqual([]);
  });
  it('allows whitespace-only blank lines while retaining their record positions', () => {
    const text = `${csv(exchange.headers,[exchange.row])}\r\n   \r\n${exchange.row.join(',')}`;
    const rows = exchange.parse(text);
    expect(rows).toHaveLength(2); expect(rows.map(r=>r.source?.row)).toEqual([0,2]);
  });
  it('does not silently discard records populated only in an additional column', () => {
    const headers = [...exchange.headers,'Memo'];
    const empty = exchange.headers.map(()=>'');
    expect(()=>exchange.parse(csv(headers,[[...empty,'record present']]))).toThrow(ParseError);
    expect(exchange.parse(csv(headers,[[...empty,'']]))).toEqual([]);
  });
  it('rejects a reserved header whose populated cells Papa cannot retain', () => {
    const headers = [...exchange.headers, '__proto__'];
    const empty = exchange.headers.map(() => '');
    for (const rows of [[[...empty, 'record present']], [[...exchange.row, 'record present']]]) {
      expect(() => exchange.parse(csv(headers, rows))).toThrow(/__proto__/);
    }
  });
  it('does not mask malformed quoting or nonblank row width errors', () => {
    expect(()=>exchange.parse(`${exchange.headers.join(',')}\n"   `)).toThrow(ParseError);
    expect(()=>exchange.parse(`${exchange.headers.join(',')}\n${exchange.row.join(',')},unexpected`)).toThrow(ParseError);
    expect(()=>exchange.parse(`${exchange.headers.join(',')}\n${exchange.row.slice(0,-1).join(',')}`)).toThrow(ParseError);
  });
  it('rejects the same damaged row in both automatic and explicit exchange routes', async () => {
    const broken: string[] = [...exchange.row]; broken[exchange.headers.indexOf(exchange.required[0] as never)] = '';
    const file = new File([csv(exchange.headers,[exchange.row,broken])],`${exchange.id}-trades.csv`,{type:'text/csv'});
    await expect(parseFile(file)).rejects.toBeInstanceOf(ParseError);
    await expect(parseFileAs(file,exchange.id)).rejects.toBeInstanceOf(ParseError);
  });
  it('retains reordered and additional columns under BOM/CRLF', () => {
    const headers = ['Memo',...exchange.headers].reverse();
    const rows = [['extra',...exchange.row].reverse(),headers.map(()=>'')];
    const result = exchange.parse('\ufeff'+csv(headers,rows));
    expect(result).toHaveLength(1); expect(result[0]).toMatchObject({coin:'BTC',type:'SELL',amount:2,fee:0});
  });
});

it('does not promote optional metadata values to mandatory economic fields', () => {
  const b = cases[1], y = cases[2];
  const br: string[] = [...b.row]; br[1]=''; br[9]='';
  expect(b.parse(csv(b.headers,[br]))[0].feeCurrency).toBe('USDT');
  const yr: string[] = [...y.row]; for(const i of [1,3,4,9,10]) yr[i]='';
  expect(y.parse(csv(y.headers,[yr]))[0]).toMatchObject({feeCurrency:'USDT',coin:'BTC'});
});
