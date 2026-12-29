import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  parseText as parseBinanceSpot,
  binanceSpotParser,
} from '../binance-spot.parser';
import {
  parseText as parseUpbit,
  upbitParser,
  looksLikeUpbitTransactionPdf,
} from '../upbit.parser';
import {
  parseText as parseBitgetSpot,
  bitgetSpotParser,
} from '../bitget-spot.parser';
import {
  parseText as parseBybitSpot,
  bybitSpotParser,
} from '../bybit-spot.parser';
import {
  parseFile,
  parseFileAs,
  isBinanceFutures,
  isBinanceOrderHistory,
  isBitgetOrderHistory,
  findParser,
} from '../registry';
import type { ExchangeId } from '@/lib/exchanges/manifest';
import { renderToBuffer } from '@react-pdf/renderer';
import {
  UpbitStatement,
  type UpbitTransactionRow,
} from '@/lib/report/upbit-statement';
import { ensureFontRegistered } from '@/lib/report/font-config';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturesDir = resolve(__dirname, 'fixtures');

function readFixture(name: string): string {
  return readFileSync(resolve(fixturesDir, name), 'utf-8');
}

describe('Binance Spot parseText', () => {
  it('parses USDT pair SELL row', () => {
    const text = `Time,Pair,Side,Price,Executed,Amount,Fee
27-03-10 09:00:00,BTCUSDT,SELL,60000.5,0.002BTC,120.001USDT,0.120001USDT`;
    const txs = parseBinanceSpot(text);
    expect(txs).toHaveLength(1);
    const tx = txs[0];
    expect(tx.type).toBe('SELL');
    expect(tx.coin).toBe('BTC');
    expect(tx.amount).toBe(0.002);
    expect(tx.pricePerUnit).toBe(60000.5);
    expect(tx.total).toBe(120.001);
    expect(tx.fee).toBe(0.120001);
    expect(tx.quoteCurrency).toBe('USDT');
    expect(tx.feeCurrency).toBe('USDT');
    expect(tx.isSwap).toBe(true);
    expect(tx.exchange).toBe('Binance');
  });

  it('parses ETHUSDT BUY row', () => {
    const text = `Time,Pair,Side,Price,Executed,Amount,Fee
27-08-15 14:30:00,ETHUSDT,BUY,3200.50,0.5ETH,1600.25USDT,1.60025USDT`;
    const txs = parseBinanceSpot(text);
    expect(txs[0].type).toBe('BUY');
    expect(txs[0].coin).toBe('ETH');
    expect(txs[0].amount).toBe(0.5);
  });

  it('parses coin-coin pair (DUSKBTC) with isSwap=true', () => {
    const text = `Time,Pair,Side,Price,Executed,Amount,Fee
27-03-10 08:59:30,DUSKBTC,SELL,0.000004,200DUSK,0.0008BTC,0.0000008BTC`;
    const txs = parseBinanceSpot(text);
    expect(txs[0].coin).toBe('DUSK');
    expect(txs[0].amount).toBe(200);
    expect(txs[0].quoteCurrency).toBe('BTC');
    expect(txs[0].feeCurrency).toBe('BTC');
    expect(txs[0].isSwap).toBe(true);
  });

  it('parses date as KST (UTC+9)', () => {
    const text = `Time,Pair,Side,Price,Executed,Amount,Fee
27-03-10 09:00:00,BTCUSDT,SELL,60000.5,0.002BTC,120.001USDT,0.120001USDT`;
    const txs = parseBinanceSpot(text);
    expect(txs[0].date.toISOString()).toBe('2027-03-10T00:00:00.000Z');
  });

  it('throws clear error on Binance Futures CSV', () => {
    const text = `Uid,Time,Symbol,Side,Price,Quantity,Amount,Fee,Realized Profit,Buyer,Maker,Trade ID,Order ID
123,27-03-11 10:00:00,ETHUSDT,BUY,3000,0.01,30,0.015 USDT,0,TRUE,FALSE,4,8`;
    expect(() => parseBinanceSpot(text)).toThrow(/선물/);
  });

  it('throws on unknown header', () => {
    expect(() => parseBinanceSpot('Foo,Bar,Baz\n1,2,3')).toThrow(
      /Trade History.*CSV가 아닌 것 같아요/,
    );
  });

  it('returns empty array for empty input', () => {
    expect(parseBinanceSpot('')).toEqual([]);
  });

  it('parses fixture file with 3 rows', () => {
    const csv = readFixture('binance-spot-sample.csv');
    const txs = parseBinanceSpot(csv);
    expect(txs).toHaveLength(3);
    expect(txs[0].coin).toBe('BTC');
    expect(txs[1].coin).toBe('DUSK');
    expect(txs[1].isSwap).toBe(true);
    expect(txs[2].coin).toBe('ETH');
    expect(txs[2].type).toBe('BUY');
  });

  // 실제 Binance export 파일은 헤더 앞에 UTF-8 BOM(﻿)이 붙는다.
  // parseText의 text.trim()이 BOM을 제거하므로 헤더 매칭이 깨지지 않아야 함.
  it('parses header with UTF-8 BOM (real Binance export)', () => {
    const text =
      '﻿Time,Pair,Side,Price,Executed,Amount,Fee\n' +
      '27-03-10 09:00:00,BTCUSDT,SELL,60000.5,0.002BTC,120.001USDT,0.120001USDT';
    const txs = parseBinanceSpot(text);
    expect(txs).toHaveLength(1);
    expect(txs[0].coin).toBe('BTC');
  });
});

describe('Bitget Spot parseText', () => {
  it('parses fixture (BUY/SELL/SWAP) with fee + Fee Coin', () => {
    const csv = readFixture('bitget-spot-sample.csv');
    const txs = parseBitgetSpot(csv);
    expect(txs).toHaveLength(3);
    const buy = txs[0];
    expect(buy.type).toBe('BUY');
    expect(buy.coin).toBe('ETH');
    expect(buy.quoteCurrency).toBe('USDT');
    expect(buy.pricePerUnit).toBeCloseTo(3200.5);
    expect(buy.amount).toBeCloseTo(0.5);
    expect(buy.total).toBeCloseTo(1600.25);
    expect(buy.fee).toBeCloseTo(1.60025);
    expect(buy.feeCurrency).toBe('USDT');
    expect(buy.exchange).toBe('Bitget');
    expect(buy.isSwap).toBe(true);
  });

  it('non-fiat quote(ETHBTC) → isSwap=true', () => {
    const txs = parseBitgetSpot(readFixture('bitget-spot-sample.csv'));
    expect(txs[2].coin).toBe('ETH');
    expect(txs[2].quoteCurrency).toBe('BTC');
    expect(txs[2].isSwap).toBe(true);
  });

  it('parses date as UTC+8 absolute time', () => {
    const txs = parseBitgetSpot(readFixture('bitget-spot-sample.csv'));
    // 2026-03-15 14:30:00 +08:00 == 06:30:00Z
    expect(txs[0].date.toISOString()).toBe('2026-03-15T06:30:00.000Z');
  });

  it('returns empty array for empty / header-only input', () => {
    expect(parseBitgetSpot('')).toEqual([]);
    const header =
      'Date,Trading pair,Base Asset,Quote Asset,Direction,Price,Amount,Total,Fee,Fee Coin';
    expect(parseBitgetSpot(header)).toEqual([]);
  });

  it('throws on unknown Direction', () => {
    const bad =
      'Date,Trading pair,Base Asset,Quote Asset,Direction,Price,Amount,Total,Fee,Fee Coin\n' +
      '2026-03-15 14:30:00,ETHUSDT,ETH,USDT,DEPOSIT,1,1,1,0,USDT';
    expect(() => parseBitgetSpot(bad)).toThrow();
  });
});

describe('Bybit Spot parseText', () => {
  it('parses fixture (BUY/SELL/SWAP) — splitPair + Fees + feeCoin', () => {
    const csv = readFixture('bybit-spot-sample.csv');
    const txs = parseBybitSpot(csv);
    expect(txs).toHaveLength(3);
    const sell = txs[0]; // BTCUSDT SELL
    expect(sell.type).toBe('SELL');
    expect(sell.coin).toBe('BTC');
    expect(sell.quoteCurrency).toBe('USDT');
    expect(sell.pricePerUnit).toBeCloseTo(68000);
    expect(sell.amount).toBeCloseTo(0.01);
    expect(sell.total).toBeCloseTo(680);
    expect(sell.fee).toBeCloseTo(0.68);
    expect(sell.feeCurrency).toBe('USDT');
    expect(sell.exchange).toBe('Bybit');
    expect(sell.isSwap).toBe(true);
  });

  it('non-fiat quote(ETHBTC) → isSwap=true', () => {
    const txs = parseBybitSpot(readFixture('bybit-spot-sample.csv'));
    expect(txs[2].coin).toBe('ETH');
    expect(txs[2].quoteCurrency).toBe('BTC');
    expect(txs[2].isSwap).toBe(true);
  });

  it('parses Timestamp (UTC) as +00:00 absolute time', () => {
    const txs = parseBybitSpot(readFixture('bybit-spot-sample.csv'));
    // 2026-03-15 14:30:00 UTC == 14:30:00Z
    expect(txs[0].date.toISOString()).toBe('2026-03-15T14:30:00.000Z');
  });

  it('returns empty array for empty / header-only input', () => {
    expect(parseBybitSpot('')).toEqual([]);
    const header =
      'Spot Pairs,Order Type,Direction,feeCoin,ExecFeeV2,Filled Value,Filled Price,Filled Quantity,Fees,Transaction ID,Order No.,Timestamp (UTC)';
    expect(parseBybitSpot(header)).toEqual([]);
  });

  it('throws on unknown Direction', () => {
    const bad =
      'Spot Pairs,Order Type,Direction,feeCoin,ExecFeeV2,Filled Value,Filled Price,Filled Quantity,Fees,Transaction ID,Order No.,Timestamp (UTC)\n' +
      'BTCUSDT,Market,DEPOSIT,USDT,0,1,1,1,0,tx,ord,2026-03-15 14:30:00';
    expect(() => parseBybitSpot(bad)).toThrow();
  });
});

describe('ReDoS / 셀 길이 가드 (MAX_CELL_CHARS)', () => {
  // 조작된 초장문 수치 셀은 파서 정규식의 super-linear(O(n²)) 백트래킹으로 이벤트 루프를
  // 장시간 마비시키는 DoS 벡터다. 길이 캡이 매칭 전에 즉시 throw 해야 한다.
  // (가드가 없으면 아래 행 파싱이 몇 분간 걸려 테스트가 timeout 된다 = 회귀 검출.)
  const huge = '9'.repeat(200_000) + '!';

  it('Binance: 초장문 Executed 셀을 정규식 매칭 전에 거절', () => {
    const csv =
      'Time,Pair,Side,Price,Executed,Amount,Fee\n' +
      `27-03-10 09:00:00,BTCUSDT,SELL,60000.5,${huge},120USDT,0.12USDT`;
    expect(() => parseBinanceSpot(csv)).toThrow(/너무 길어요/);
  });

  it('Bitget: 초장문 Amount 셀을 거절', () => {
    const csv =
      'Date,Trading pair,Base Asset,Quote Asset,Direction,Price,Amount,Total,Fee,Fee Coin\n' +
      `2026-03-15 14:30:00,ETHUSDT,ETH,USDT,BUY,1,${huge},1,0,USDT`;
    expect(() => parseBitgetSpot(csv)).toThrow(/너무 길어요/);
  });

  it('Bybit: 초장문 Filled Value 셀을 거절', () => {
    const csv =
      'Spot Pairs,Order Type,Direction,feeCoin,ExecFeeV2,Filled Value,Filled Price,Filled Quantity,Fees,Transaction ID,Order No.,Timestamp (UTC)\n' +
      `BTCUSDT,Market,BUY,USDT,0,${huge},1,1,0,tx,ord,2026-03-15 14:30:00`;
    expect(() => parseBybitSpot(csv)).toThrow(/너무 길어요/);
  });

  it('정상 길이 수치 셀은 그대로 파싱 (회귀 방지)', () => {
    const csv =
      'Time,Pair,Side,Price,Executed,Amount,Fee\n' +
      '27-03-10 09:00:00,BTCUSDT,SELL,60000.5,0.002BTC,120.001USDT,0.120001USDT';
    expect(parseBinanceSpot(csv)).toHaveLength(1);
  });
});

describe('Upbit parseText', () => {
  it('parses 매수 and 매도 rows, skipping 입금/출금', () => {
    const text = readFixture('upbit-sample.txt');
    const txs = parseUpbit(text);
    expect(txs).toHaveLength(2);

    const buy = txs[0];
    expect(buy.type).toBe('BUY');
    expect(buy.coin).toBe('USDT');
    expect(buy.amount).toBe(100);
    expect(buy.pricePerUnit).toBe(1500);
    expect(buy.total).toBe(150_000);
    expect(buy.fee).toBe(75);
    expect(buy.quoteCurrency).toBe('KRW');
    expect(buy.feeCurrency).toBe('KRW');
    expect(buy.exchange).toBe('Upbit');

    const sell = txs[1];
    expect(sell.type).toBe('SELL');
    expect(sell.coin).toBe('BTC');
    expect(sell.amount).toBe(0.005);
    expect(sell.pricePerUnit).toBe(95_000_000);
    expect(sell.total).toBe(475_000);
    expect(sell.fee).toBe(95);
  });

  it('parses date as KST', () => {
    const text = readFixture('upbit-sample.txt');
    const txs = parseUpbit(text);
    expect(txs[0].date.toISOString()).toBe('2027-04-13T15:30:00.000Z');
    expect(txs[1].date.toISOString()).toBe('2027-06-01T01:30:00.000Z');
  });

  it('returns empty array for empty input', () => {
    expect(parseUpbit('')).toEqual([]);
  });

  it('returns empty array for header-only text', () => {
    const text =
      '체결시간 \t코인 \t마켓 \t종류 \t거래수량 \t거래단가 \t거래금액 \t수수료 \t정산금액 \t주문시간';
    expect(parseUpbit(text)).toEqual([]);
  });
});

// UpbitStatement(lib/report) 가 만든 PDF 를 Upbit 파서가 그대로 읽는지 본다. PDF 생성·글자 추출·파싱을 한 번에 지난다.
describe('Upbit PDF 라운드트립 (UpbitStatement → PDF → 파싱)', () => {
  const rows: UpbitTransactionRow[] = [
    {
      executedAt: new Date('2027-01-15T10:30:00+09:00'),
      coin: 'BTC',
      market: 'KRW',
      type: '매수',
      amount: 0.1,
      amountUnit: 'BTC',
      pricePerUnitKRW: 50_000_000,
      totalKRW: 5_000_000,
      feeKRW: 5_000,
      settlementKRW: 5_005_000,
      orderedAt: new Date('2027-01-15T10:30:00+09:00'),
    },
    {
      executedAt: new Date('2027-09-15T16:20:00+09:00'),
      coin: 'BTC',
      market: 'KRW',
      type: '매도',
      amount: 0.1,
      amountUnit: 'BTC',
      pricePerUnitKRW: 80_000_000,
      totalKRW: 8_000_000,
      feeKRW: 8_000,
      settlementKRW: 7_992_000,
      orderedAt: new Date('2027-09-15T16:20:00+09:00'),
    },
  ];

  it('생성한 PDF 가 upbitParser 를 통과하고 거래를 정확히 복원한다', async () => {
    ensureFontRegistered();
    const buffer = await renderToBuffer(UpbitStatement({ rows }));
    const file = new File([new Uint8Array(buffer)], 'roundtrip.upbit.pdf', {
      type: 'application/pdf',
    });

    const txs = await upbitParser.parse(file);

    expect(txs).toHaveLength(2);

    const buy = txs.find((t) => t.type === 'BUY');
    const sell = txs.find((t) => t.type === 'SELL');
    expect(buy).toBeDefined();
    expect(sell).toBeDefined();

    expect(buy!.coin).toBe('BTC');
    expect(buy!.amount).toBe(0.1);
    expect(buy!.pricePerUnit).toBe(50_000_000);
    expect(buy!.total).toBe(5_000_000);
    expect(buy!.fee).toBe(5_000);
    expect(buy!.quoteCurrency).toBe('KRW');
    expect(buy!.exchange).toBe('Upbit');

    expect(sell!.coin).toBe('BTC');
    expect(sell!.amount).toBe(0.1);
    expect(sell!.pricePerUnit).toBe(80_000_000);
    expect(sell!.total).toBe(8_000_000);
    expect(sell!.fee).toBe(8_000);
  }, 30_000);
});

describe('Parser canParse', () => {
  it('binanceSpotParser matches CSV with Spot header', () => {
    expect(
      binanceSpotParser.canParse(
        'a.csv',
        'Time,Pair,Side,Price,Executed,Amount,Fee\n',
      ),
    ).toBe(true);
  });

  it('binanceSpotParser rejects non-CSV', () => {
    expect(binanceSpotParser.canParse('a.pdf', '')).toBe(false);
  });

  it('binanceSpotParser rejects Futures CSV', () => {
    expect(
      binanceSpotParser.canParse('a.csv', 'Uid,Time,Symbol,Realized Profit'),
    ).toBe(false);
  });

  it('binanceSpotParser rejects unknown CSV header', () => {
    expect(binanceSpotParser.canParse('a.csv', 'Foo,Bar,Baz')).toBe(false);
  });

  it('bitgetSpotParser matches Order details header', () => {
    expect(
      bitgetSpotParser.canParse(
        'a.csv',
        'Date,Trading pair,Base Asset,Quote Asset,Direction,Price,Amount,Total,Fee,Fee Coin\n',
      ),
    ).toBe(true);
  });

  it('bitgetSpotParser rejects Order history header (no Fee column)', () => {
    expect(
      bitgetSpotParser.canParse(
        'a.csv',
        'Date,Type,Order Id,Trading pair,Base Asset,Quote Asset,Direction,Price,Order amount,Executed,Average Price,Trading volume,Status',
      ),
    ).toBe(false);
  });

  it('bybitSpotParser matches Spot TradeHistory header', () => {
    expect(
      bybitSpotParser.canParse(
        'a.csv',
        'Spot Pairs,Order Type,Direction,feeCoin,ExecFeeV2,Filled Value,Filled Price,Filled Quantity,Fees,Transaction ID,Order No.,Timestamp (UTC)\n',
      ),
    ).toBe(true);
  });

  it('upbitParser matches .pdf', () => {
    expect(upbitParser.canParse('upbit.pdf', '')).toBe(true);
  });

  it('upbitParser rejects non-PDF', () => {
    expect(upbitParser.canParse('a.csv', '')).toBe(false);
  });
});

describe('looksLikeUpbitTransactionPdf (signature check)', () => {
  it('"업비트" 키워드 포함 → true', () => {
    expect(
      looksLikeUpbitTransactionPdf('업비트 거래내역 양도소득 기간 2024'),
    ).toBe(true);
  });

  it('영문 "Upbit" 포함 → true', () => {
    expect(looksLikeUpbitTransactionPdf('Upbit Transaction History')).toBe(true);
  });

  it('"체결시간" 컬럼 헤더만 있어도 → true', () => {
    expect(
      looksLikeUpbitTransactionPdf('체결시간 코인 마켓 종류 거래수량'),
    ).toBe(true);
  });

  it('"거래단가" 헤더 포함 → true', () => {
    expect(looksLikeUpbitTransactionPdf('일자 거래단가 거래금액')).toBe(true);
  });

  it('이용동의서·계약서 등 무관한 텍스트 → false', () => {
    expect(
      looksLikeUpbitTransactionPdf(
        '퀀트솔루션 이용동의서 본 동의서는 서비스 이용에 관한 약관입니다.',
      ),
    ).toBe(false);
  });

  it('영수증 무관 텍스트 → false', () => {
    expect(
      looksLikeUpbitTransactionPdf('카드 영수증 결제 일시 2024-03-10'),
    ).toBe(false);
  });

  it('빈 텍스트 → false', () => {
    expect(looksLikeUpbitTransactionPdf('')).toBe(false);
  });
});

describe('Registry', () => {
  it('isBinanceFutures detects via filename', () => {
    expect(
      isBinanceFutures('Binance-Futures-Trade-History.csv', ''),
    ).toBe(true);
    expect(isBinanceFutures('Binance-Spot-Trade-History.csv', '')).toBe(false);
  });

  it('isBinanceFutures detects via header sample', () => {
    expect(
      isBinanceFutures('foo.csv', 'Uid,Time,Symbol,Realized Profit,...'),
    ).toBe(true);
    expect(isBinanceFutures('foo.csv', 'Time,Pair,Side,Price')).toBe(false);
  });

  it('findParser routes CSV with Spot header to binanceSpotParser', () => {
    const sample = 'Time,Pair,Side,Price,Executed,Amount,Fee\n';
    expect(findParser('history.csv', sample)?.id).toBe('binance-spot');
  });

  it('findParser routes .pdf to upbitParser', () => {
    expect(findParser('upbit.pdf', '')?.id).toBe('upbit');
  });

  it('findParser returns undefined for unknown file', () => {
    expect(findParser('unknown.txt', '')).toBeUndefined();
  });

  it('parseFile parses Binance Spot CSV end-to-end', async () => {
    const csv = readFixture('binance-spot-sample.csv');
    const file = new File([csv], 'binance-spot.csv', { type: 'text/csv' });
    const txs = await parseFile(file);
    expect(txs).toHaveLength(3);
  });

  it('parseFile throws specific error for Binance Futures CSV', async () => {
    const csv = readFixture('binance-futures-sample.csv');
    const file = new File([csv], 'Binance-Futures-Trade-History.csv', {
      type: 'text/csv',
    });
    await expect(parseFile(file)).rejects.toThrow(/선물/);
  });

  it('parseFile throws clear error for unknown file type', async () => {
    const file = new File(['hello'], 'unknown.txt');
    await expect(parseFile(file)).rejects.toThrow(/지원하지 않는/);
  });

  // 바이낸스 Order History 친절 안내 — Trade History와 혼동하는 흔한 케이스.
  it('isBinanceOrderHistory detects via filename', () => {
    expect(
      isBinanceOrderHistory('Binance-Spot-Order-History-20260101.csv', ''),
    ).toBe(true);
    expect(
      isBinanceOrderHistory('Binance-Spot-Trade-History.csv', ''),
    ).toBe(false);
  });

  it('isBinanceOrderHistory detects via header (OrderNo + Status)', () => {
    const header =
      'Time,OrderNo,Pair,Type¹,Side,Order Price,Order Amount,Time,Executed²,Average Price,Trading total³,Status';
    expect(isBinanceOrderHistory('foo.csv', header)).toBe(true);
    // Trade History 헤더에는 OrderNo도 Status도 없음
    expect(
      isBinanceOrderHistory('foo.csv', 'Time,Pair,Side,Price,Executed,Amount,Fee'),
    ).toBe(false);
  });

  it('parseFile throws guided error for Binance Order History CSV', async () => {
    const csv = `Time,OrderNo,Pair,Type¹,Side,Order Price,Order Amount,Time,Executed²,Average Price,Trading total³,Status
24-03-10 09:00:00,3000000003,BTCUSDT,Market,SELL,0,0.002BTC,24-03-10 09:00:00,0.002BTC,60000.5,120.001USDT,FILLED`;
    const file = new File([csv], 'Binance-Spot-Order-History-20260101.csv', {
      type: 'text/csv',
    });
    // 메시지에 Trade History 안내가 포함돼야 함
    await expect(parseFile(file)).rejects.toThrow(/Trade History/);
  });

  it('isBitgetOrderHistory detects order history header, not order details', () => {
    const history =
      'Date,Type,Order Id,Trading pair,Base Asset,Quote Asset,Direction,Price,Order amount,Executed,Average Price,Trading volume,Status';
    expect(isBitgetOrderHistory('x.csv', history)).toBe(true);
    const details =
      'Date,Trading pair,Base Asset,Quote Asset,Direction,Price,Amount,Total,Fee,Fee Coin';
    expect(isBitgetOrderHistory('x.csv', details)).toBe(false);
  });

  it('findParser routes Bitget Order details CSV to bitget-spot', () => {
    const sample =
      'Date,Trading pair,Base Asset,Quote Asset,Direction,Price,Amount,Total,Fee,Fee Coin\n';
    expect(findParser('export.csv', sample)?.id).toBe('bitget-spot');
  });

  it('parseFile parses Bitget Order details CSV end-to-end', async () => {
    const csv = readFixture('bitget-spot-sample.csv');
    const file = new File([csv], 'bitget-details.csv', { type: 'text/csv' });
    const txs = await parseFile(file);
    expect(txs).toHaveLength(3);
  });

  it('parseFile throws guided error for Bitget Order history CSV', async () => {
    const csv = `Date,Type,Order Id,Trading pair,Base Asset,Quote Asset,Direction,Price,Order amount,Executed,Average Price,Trading volume,Status
2026-03-15 14:30:00,spot,123,ETHUSDT,ETH,USDT,BUY,3200,0.5,0.5,3200,1600,FILLED`;
    const file = new File([csv], 'bitget-order-history.csv', {
      type: 'text/csv',
    });
    await expect(parseFile(file)).rejects.toThrow(/Order details/);
  });

  it('findParser routes Bybit TradeHistory CSV to bybit-spot', () => {
    const sample =
      'Spot Pairs,Order Type,Direction,feeCoin,ExecFeeV2,Filled Value,Filled Price,Filled Quantity,Fees,Transaction ID,Order No.,Timestamp (UTC)\n';
    expect(findParser('Bybit-Spot-TradeHistory.csv', sample)?.id).toBe(
      'bybit-spot',
    );
  });

  it('parseFile parses Bybit TradeHistory CSV end-to-end', async () => {
    const csv = readFixture('bybit-spot-sample.csv');
    const file = new File([csv], 'Bybit-Spot-TradeHistory.csv', {
      type: 'text/csv',
    });
    const txs = await parseFile(file);
    expect(txs).toHaveLength(3);
  });

  // --- exchangeId 정규 키 + parseFileAs(수동 폴백) + UnsupportedFileError.kind (#173) ---

  it('파서가 정규 exchangeId 를 노출', () => {
    expect(binanceSpotParser.exchangeId).toBe('binance');
    expect(upbitParser.exchangeId).toBe('upbit');
    expect(bitgetSpotParser.exchangeId).toBe('bitget');
    expect(bybitSpotParser.exchangeId).toBe('bybit');
  });

  it('parseFile 이 Futures 를 wrong_export kind 로 태깅', async () => {
    const csv = readFixture('binance-futures-sample.csv');
    const file = new File([csv], 'Binance-Futures-Trade-History.csv', {
      type: 'text/csv',
    });
    await expect(parseFile(file)).rejects.toMatchObject({
      name: 'UnsupportedFileError',
      kind: 'wrong_export',
    });
  });

  it('parseFile 이 Bitget Order history 를 wrong_export kind 로 태깅', async () => {
    const csv = `Date,Type,Order Id,Trading pair,Base Asset,Quote Asset,Direction,Price,Order amount,Executed,Average Price,Trading volume,Status
2026-03-15 14:30:00,spot,123,ETHUSDT,ETH,USDT,BUY,3200,0.5,0.5,3200,1600,FILLED`;
    const file = new File([csv], 'bitget-order-history.csv', {
      type: 'text/csv',
    });
    await expect(parseFile(file)).rejects.toMatchObject({
      name: 'UnsupportedFileError',
      kind: 'wrong_export',
    });
  });

  it('parseFile 이 모르는 파일을 unidentified kind 로 태깅', async () => {
    const file = new File(['hello'], 'unknown.txt');
    await expect(parseFile(file)).rejects.toMatchObject({
      name: 'UnsupportedFileError',
      kind: 'unidentified',
    });
  });

  it('parseFileAs 가 detection 무시하고 지정 파서로 강제 라우팅', async () => {
    const csv = readFixture('binance-spot-sample.csv');
    const file = new File([csv], 'renamed-anything.csv', { type: 'text/csv' });
    const txs = await parseFileAs(file, 'binance');
    expect(txs).toHaveLength(3);
  });

  it('parseFileAs 가 미등록 거래소 id 에 UnsupportedFileError', async () => {
    // bitget·bybit 파서 추가로 모든 ExchangeId 가 파서를 보유 →
    // parseFileAs 의 "파서 없음" 분기는 미등록 id(캐스팅)로만 도달.
    const file = new File(['x'], 'a.csv');
    await expect(
      parseFileAs(file, 'okx' as ExchangeId),
    ).rejects.toMatchObject({
      name: 'UnsupportedFileError',
    });
  });

  it('parseFileAs 라도 파서 자체 가드 유지 (Futures → ParseError)', async () => {
    const csv = readFixture('binance-futures-sample.csv');
    const file = new File([csv], 'renamed.csv', { type: 'text/csv' });
    await expect(parseFileAs(file, 'binance')).rejects.toThrow(/선물/);
  });
});

// 2026-06-21 종합 검증 후속 — 파서 정합·견고성 회귀 가드.
describe('감사 후속 — Upbit 비KRW 마켓 swap (#1)', () => {
  it('비KRW 마켓(BTC) 매도 → isSwap=true, quoteCurrency=BTC', () => {
    // date / time / data row 3줄. BTC 마켓: XRP 를 BTC 로 매도.
    const text = [
      '2027.05.01',
      '10:00',
      'XRPBTC매도10XRP0.0001BTC0.001BTC0.000001BTC',
    ].join('\n');
    const txs = parseUpbit(text);
    expect(txs).toHaveLength(1);
    expect(txs[0].coin).toBe('XRP');
    expect(txs[0].type).toBe('SELL');
    expect(txs[0].quoteCurrency).toBe('BTC');
    expect(txs[0].isSwap).toBe(true);
  });

  it('KRW 마켓은 isSwap 미설정 (현금성)', () => {
    const txs = parseUpbit(readFixture('upbit-sample.txt'));
    expect(txs[0].quoteCurrency).toBe('KRW');
    expect(txs[0].isSwap).toBeUndefined();
  });
});

describe('감사 후속 — 파서 수치 무결성 가드 (#4)', () => {
  it('Bybit: 음수 거래수량 → ParseError', () => {
    const header =
      'Spot Pairs,Order Type,Direction,feeCoin,ExecFeeV2,Filled Value,Filled Price,Filled Quantity,Fees,Transaction ID,Order No.,Timestamp (UTC)';
    const bad =
      header +
      '\nBTCUSDT,Market,BUY,USDT,0,680,68000,-0.01,0.68,tx,ord,2026-03-15 14:30:00';
    expect(() => parseBybitSpot(bad)).toThrow(/거래수량/);
  });

  it('Bitget: Infinity 거래금액(1e999) → ParseError', () => {
    const header =
      'Date,Trading pair,Base Asset,Quote Asset,Direction,Price,Amount,Total,Fee,Fee Coin';
    const bad =
      header + '\n2026-03-15 14:30:00,ETHUSDT,ETH,USDT,BUY,3200,0.5,1e999,0,USDT';
    expect(() => parseBitgetSpot(bad)).toThrow(/거래금액/);
  });

  it('Binance: 음수 단가 → ParseError', () => {
    const text =
      'Time,Pair,Side,Price,Executed,Amount,Fee\n' +
      '27-03-10 09:00:00,BTCUSDT,SELL,-60000.5,0.002BTC,120USDT,0.12USDT';
    expect(() => parseBinanceSpot(text)).toThrow(/단가/);
  });

  it('정상 행은 가드를 통과', () => {
    const text =
      'Time,Pair,Side,Price,Executed,Amount,Fee\n' +
      '27-03-10 09:00:00,BTCUSDT,SELL,60000.5,0.002BTC,120USDT,0.12USDT';
    expect(parseBinanceSpot(text)).toHaveLength(1);
  });
});
