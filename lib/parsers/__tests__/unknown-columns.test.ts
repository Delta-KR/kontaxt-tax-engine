import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import type { ParsedTransaction } from '@/lib/engine/types';
import {
  parseText as parseBinanceSpot,
  binanceSpotParser,
} from '../binance-spot.parser';
import {
  parseText as parseBitgetSpot,
  bitgetSpotParser,
} from '../bitget-spot.parser';
import {
  parseText as parseBybitSpot,
  bybitSpotParser,
} from '../bybit-spot.parser';
import { upbitParser } from '../upbit.parser';
import { findParser } from '../registry';
import { splitHeaderColumns, matchRequiredColumns } from '../header-columns';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturesDir = resolve(__dirname, 'fixtures');

function readFixture(name: string): string {
  return readFileSync(resolve(fixturesDir, name), 'utf-8');
}

/**
 * 여행규칙(Travel Rule) 메타데이터. 특금법상 VASP 간 이전에 송수신인 정보를 함께
 * 넘겨야 해서, 거래소가 export 에 이런 컬럼을 덧붙이는 건 충분히 있을 수 있는 변화다.
 * 파서가 읽지 않는 컬럼이므로 결과는 baseline 과 같아야 한다.
 */
const TRAVEL_RULE_COLUMNS = [
  'Originator Name',
  'Originator VASP',
  'Beneficiary Name',
  'Beneficiary VASP',
  'Travel Rule Status',
] as const;

const TRAVEL_RULE_VALUES = [
  'HONG GILDONG',
  'Upbit',
  'KIM CHEOLSU',
  'Bithumb',
  'VERIFIED',
] as const;

/** 헤더와 모든 데이터 행 끝에 컬럼을 덧붙인다 (거래소가 컬럼을 추가한 상황 재현). */
function appendColumns(csv: string): string {
  return csv
    .trimEnd()
    .split('\n')
    .map((line, i) =>
      i === 0
        ? `${line},${TRAVEL_RULE_COLUMNS.join(',')}`
        : `${line},${TRAVEL_RULE_VALUES.join(',')}`,
    )
    .join('\n');
}

/** 컬럼을 맨 앞에 끼워 넣는다 (위치 의존이 남아 있으면 여기서 깨진다). */
function prependColumn(csv: string): string {
  return csv
    .trimEnd()
    .split('\n')
    .map((line, i) => (i === 0 ? `Travel Rule ID,${line}` : `TR-${i},${line}`))
    .join('\n');
}

/** UUID와 원문 변경에 따른 document fingerprint를 제외하고 계산 값·원본 IDs를 비교한다. */
function withoutIds(txs: ParsedTransaction[]): Omit<ParsedTransaction, 'id'>[] {
  return txs.map(({ id: _id, source, ...rest }) => {
    if (!source) return rest;
    const { documentId: _documentId, ...sourceIdentity } = source;
    return { ...rest, source: sourceIdentity };
  });
}

const CSV_CASES = [
  {
    label: 'Binance Spot',
    fixture: 'binance-spot-sample.csv',
    parser: binanceSpotParser,
    parseText: parseBinanceSpot,
    filename: 'Binance-Spot-Trade-History.csv',
  },
  {
    label: 'Bitget Spot',
    fixture: 'bitget-spot-sample.csv',
    parser: bitgetSpotParser,
    parseText: parseBitgetSpot,
    filename: 'Bitget-Order-details.csv',
  },
  {
    label: 'Bybit Spot',
    fixture: 'bybit-spot-sample.csv',
    parser: bybitSpotParser,
    parseText: parseBybitSpot,
    filename: 'Bybit-Spot-TradeHistory.csv',
  },
] as const;

describe('모르는 추가 컬럼 허용 (여행규칙 메타데이터 등)', () => {
  for (const c of CSV_CASES) {
    describe(c.label, () => {
      it('추가 컬럼이 붙어도 canParse 가 인식한다', () => {
        const augmented = appendColumns(readFixture(c.fixture));
        expect(c.parser.canParse(c.filename, augmented)).toBe(true);
      });

      it('추가 컬럼이 붙어도 결과가 baseline 과 같다', () => {
        const baseline = readFixture(c.fixture);
        const augmented = appendColumns(baseline);
        expect(withoutIds(c.parseText(augmented))).toEqual(
          withoutIds(c.parseText(baseline)),
        );
      });

      it('추가 컬럼이 맨 앞에 와도 결과가 baseline 과 같다', () => {
        const baseline = readFixture(c.fixture);
        const shifted = prependColumn(baseline);
        expect(c.parser.canParse(c.filename, shifted)).toBe(true);
        expect(withoutIds(c.parseText(shifted))).toEqual(
          withoutIds(c.parseText(baseline)),
        );
      });

      it('컬럼 순서가 바뀌어도 결과가 baseline 과 같다', () => {
        const baseline = readFixture(c.fixture);
        const rows = baseline.trimEnd().split('\n');
        const cols = splitHeaderColumns(rows[0]);
        // 첫 컬럼을 맨 뒤로 돌린다. 위치가 아니라 이름으로 읽는지 확인.
        const order = [...cols.slice(1), cols[0]];
        const indexOf = order.map((name) => cols.indexOf(name));
        const rotated = rows
          .map((line) => {
            const cells = line.split(',');
            return indexOf.map((i) => cells[i]).join(',');
          })
          .join('\n');
        expect(c.parser.canParse(c.filename, rotated)).toBe(true);
        expect(withoutIds(c.parseText(rotated))).toEqual(
          withoutIds(c.parseText(baseline)),
        );
      });

      it('추가 컬럼이 붙은 파일도 이 파서 하나로만 라우팅된다', () => {
        const augmented = appendColumns(readFixture(c.fixture));
        expect(findParser(c.filename, augmented)?.id).toBe(c.parser.id);
      });
    });
  }
});

describe('필수 컬럼은 여전히 강제된다', () => {
  it('읽어야 할 컬럼이 빠지면 canParse 가 거부한다', () => {
    // Fee 컬럼 제거 (필요경비 산정 불가).
    const header = 'Time,Pair,Side,Price,Executed,Amount';
    expect(binanceSpotParser.canParse('a.csv', header)).toBe(false);
  });

  it('빠진 컬럼 이름을 에러 메시지가 알려준다', () => {
    const csv =
      'Time,Pair,Side,Price,Executed,Amount\n' +
      '27-03-10 09:00:00,BTCUSDT,SELL,60000.5,0.002BTC,120.001USDT';
    expect(() => parseBinanceSpot(csv)).toThrow(/Fee/);
  });

  it('필수 컬럼이 중복되면 거부한다 (어느 셀이 진짜인지 정할 수 없음)', () => {
    const header = 'Time,Pair,Side,Price,Executed,Amount,Fee,Amount';
    expect(binanceSpotParser.canParse('a.csv', header)).toBe(false);
    expect(() => parseBinanceSpot(`${header}\nx,BTCUSDT,SELL,1,1BTC,1USDT,1USDT,9USDT`)).toThrow(
      /중복|두 번/,
    );
  });

  it('추가 컬럼만으로 남의 거래소 파일이 되지는 않는다', () => {
    // Bitget Order details 헤더에 Binance 컬럼 이름 일부를 덧붙여도
    // Binance 필수 컬럼(Pair·Side·Executed)이 없으므로 Binance 로 새지 않는다.
    const header =
      'Date,Trading pair,Base Asset,Quote Asset,Direction,Price,Amount,Total,Fee,Fee Coin,Time';
    expect(binanceSpotParser.canParse('a.csv', header)).toBe(false);
    expect(bitgetSpotParser.canParse('a.csv', header)).toBe(true);
  });
});

describe('잘못된 export 판별은 느슨해지지 않았다', () => {
  it('Binance Order History 는 여전히 거부한다', () => {
    const header =
      'Time,OrderNo,Pair,Type¹,Side,Order Price,Order Amount,Time,Executed²,Average Price,Trading total³,Status';
    expect(binanceSpotParser.canParse('a.csv', header)).toBe(false);
  });

  it('Binance Futures 는 여전히 거부한다', () => {
    expect(
      binanceSpotParser.canParse('a.csv', 'Uid,Time,Symbol,Realized Profit'),
    ).toBe(false);
  });

  it('Bitget Order history 는 여전히 거부한다', () => {
    const header =
      'Date,Type,Order Id,Trading pair,Base Asset,Quote Asset,Direction,Price,Order amount,Executed,Average Price,Trading volume,Status';
    expect(bitgetSpotParser.canParse('a.csv', header)).toBe(false);
  });
});

describe('splitHeaderColumns / matchRequiredColumns', () => {
  it('BOM·CRLF·따옴표·공백을 정규화한다', () => {
    expect(splitHeaderColumns('﻿"Time", Pair ,Side\r')).toEqual([
      'Time',
      'Pair',
      'Side',
    ]);
  });

  it('빠진 컬럼을 이름으로 돌려준다', () => {
    const m = matchRequiredColumns('Time,Pair', ['Time', 'Pair', 'Fee']);
    expect(m).toMatchObject({ ok: false, reason: 'missing', columns: ['Fee'] });
  });

  it('중복 컬럼을 이름으로 돌려준다', () => {
    const m = matchRequiredColumns('Time,Pair,Time', ['Time', 'Pair']);
    expect(m).toMatchObject({
      ok: false,
      reason: 'duplicate',
      columns: ['Time'],
    });
  });
});

describe('업비트는 컬럼 기반이 아니다', () => {
  it('PDF 확장자로만 인식한다 (CSV 헤더 규칙과 무관)', () => {
    // 업비트는 PDF 텍스트를 행 단위로 읽어서 컬럼 매칭 자체가 없다.
    // 실제 내용 검증은 parse() 안의 looksLikeUpbitTransactionPdf 가 맡는다.
    expect(upbitParser.canParse('upbit.pdf', '')).toBe(true);
    expect(upbitParser.canParse('upbit.txt', readFixture('upbit-sample.txt'))).toBe(
      false,
    );
  });
});
