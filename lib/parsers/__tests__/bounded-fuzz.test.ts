/**
 * 파서 자원 경계 검사 (opt-in).
 *
 * 기본 게이트에서는 건너뛴다. 실행: `RUN_PARSER_FUZZ=1 npx vitest run lib/parsers/__tests__/bounded-fuzz.test.ts`
 *   · PARSER_FUZZ_BUDGET_MS  케이스당 허용 시간 (기본 15000)
 *   · PARSER_FUZZ_SEED       결정적 난수 시드 (기본 20260906)
 *   · PARSER_FUZZ_REPORT     결과 JSON 을 쓸 파일 경로 (선택)
 *
 * 검사 계약: 어떤 입력에도 (1) 예산 안에 끝나고 (2) 배열을 돌려주거나 Error 를 던진다.
 * 프로세스 크래시·무한 루프·초선형 백트래킹이 없어야 한다. 실제 거래소 파일의
 * 정확성은 parsers.test.ts 가 검증한다.
 */

import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { MAX_FILE_BYTES } from '@/lib/validation/calculate';
import { parseText as parseBinanceText } from '../binance-spot.parser';
import { parseText as parseBitgetText } from '../bitget-spot.parser';
import { parseText as parseBybitText } from '../bybit-spot.parser';
import { parseText as parseUpbitText } from '../upbit.parser';
import { parseFile } from '../registry';

const RUN = process.env.RUN_PARSER_FUZZ === '1';
const BUDGET_MS = Number(process.env.PARSER_FUZZ_BUDGET_MS ?? 15_000);
const SEED = Number(process.env.PARSER_FUZZ_SEED ?? 20_260_906);
const BOM = '﻿';

/** mulberry32: 재현 가능한 난수. 실패 케이스를 시드로 다시 만들 수 있다. */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const HEADERS = {
  binance: 'Time,Pair,Side,Price,Executed,Amount,Fee',
  bitget: 'Date,Trading pair,Base Asset,Quote Asset,Direction,Price,Amount,Total,Fee,Fee Coin',
  bybit:
    'Spot Pairs,Order Type,Direction,feeCoin,ExecFeeV2,Filled Value,Filled Price,Filled Quantity,Fees,Transaction ID,Order No.,Timestamp (UTC)',
} as const;

const ROWS = {
  binance: (i: number) =>
    `27-03-10 09:${String(i % 60).padStart(2, '0')}:20,BTCUSDT,${i % 2 ? 'BUY' : 'SELL'},60000.5,0.002BTC,120.001USDT,0.120001USDT`,
  bitget: (i: number) =>
    `2026-03-15 14:${String(i % 60).padStart(2, '0')}:00,ETHUSDT,ETH,USDT,${i % 2 ? 'BUY' : 'SELL'},3200.50,0.5,1600.25,1.60025,USDT`,
  bybit: (i: number) =>
    `BTCUSDT,Market,${i % 2 ? 'BUY' : 'SELL'},USDT,0.05,680.00,68000.00,0.01,0.68,tx${i},ord${i},2026-03-15 14:${String(i % 60).padStart(2, '0')}:00`,
} as const;

type ParserName = keyof typeof HEADERS | 'upbit';
const PARSERS: Record<ParserName, (text: string) => unknown> = {
  binance: parseBinanceText,
  bitget: parseBitgetText,
  bybit: parseBybitText,
  upbit: parseUpbitText,
};

function withRows(name: keyof typeof HEADERS, count: number): string {
  const rows = new Array<string>(count);
  for (let i = 0; i < count; i += 1) rows[i] = ROWS[name](i);
  return `${HEADERS[name]}\n${rows.join('\n')}\n`;
}

function randomText(random: () => number, length: number): string {
  const alphabet = `abcXYZ0123456789,;"'\n\r\t .-+eE가나다€🙂 ${BOM}`;
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += alphabet[Math.floor(random() * alphabet.length)];
  }
  return out;
}

interface Case {
  name: string;
  parser: ParserName;
  build: (random: () => number) => string;
}

const CASES: Case[] = [
  // 정상 형태·대량 행: 10MB 상한 근처까지 선형으로 끝나야 한다.
  { name: 'binance 100k rows', parser: 'binance', build: () => withRows('binance', 100_000) },
  { name: 'bitget 80k rows', parser: 'bitget', build: () => withRows('bitget', 80_000) },
  { name: 'bybit 70k rows', parser: 'bybit', build: () => withRows('bybit', 70_000) },
  // 초대형 단일 셀 (ReDoS 시도): 셀 길이 가드가 매칭 전에 끊어야 한다.
  {
    name: 'binance 5M-char numeric cell',
    parser: 'binance',
    build: () => `${HEADERS.binance}\n27-03-10 09:00:00,BTCUSDT,SELL,${'9'.repeat(5_000_000)},0.002BTC,120USDT,0.12USDT\n`,
  },
  {
    name: 'bybit 5M-char numeric cell',
    parser: 'bybit',
    build: () => `${HEADERS.bybit}\nBTCUSDT,Market,SELL,USDT,0.05,680.00,${'1'.repeat(5_000_000)},0.01,0.68,tx,ord,2026-03-15 14:30:00\n`,
  },
  // 10MB 헤더 없는 한 줄.
  { name: 'binance 10MB single line', parser: 'binance', build: () => 'A'.repeat(MAX_FILE_BYTES) },
  { name: 'upbit 10MB single line', parser: 'upbit', build: () => '가'.repeat(MAX_FILE_BYTES / 3) },
  // 따옴표·개행 병리.
  {
    name: 'bitget unbalanced quotes',
    parser: 'bitget',
    build: () => `${HEADERS.bitget}\n${'"'.repeat(200_000)}\n${'a,"b\n'.repeat(50_000)}`,
  },
  { name: 'binance CR-only newlines', parser: 'binance', build: () => withRows('binance', 20_000).replace(/\n/g, '\r') },
  { name: 'bybit BOM + CRLF', parser: 'bybit', build: () => `${BOM}${withRows('bybit', 20_000).replace(/\n/g, '\r\n')}` },
  // 수치 경계.
  {
    name: 'bitget NaN/Infinity/negative/exponent',
    parser: 'bitget',
    build: () =>
      `${HEADERS.bitget}\n2026-03-15 14:30:00,ETHUSDT,ETH,USDT,BUY,NaN,-1,Infinity,1e309,USDT\n2026-03-15 14:31:00,ETHUSDT,ETH,USDT,BUY,0x10,1,1,1,USDT\n`,
  },
  // 무작위 바이트 (시드 고정).
  { name: 'binance random 2MB', parser: 'binance', build: (random) => randomText(random, 2_000_000) },
  { name: 'upbit random 2MB', parser: 'upbit', build: (random) => randomText(random, 2_000_000) },
  { name: 'bitget random 2MB with header', parser: 'bitget', build: (random) => `${HEADERS.bitget}\n${randomText(random, 2_000_000)}` },
  { name: 'bybit random 2MB with header', parser: 'bybit', build: (random) => `${HEADERS.bybit}\n${randomText(random, 2_000_000)}` },
  // 빈 입력·헤더만.
  { name: 'binance empty', parser: 'binance', build: () => '' },
  { name: 'bybit header only', parser: 'bybit', build: () => `${HEADERS.bybit}\n` },
];

interface Observation {
  name: string;
  parser: ParserName;
  bytes: number;
  ms: number;
  heapDeltaMb: number;
  outcome: 'rows' | 'error';
  detail: string;
}

const observations: Observation[] = [];

function observe(name: string, parser: ParserName, input: string, fn: () => unknown): Observation {
  const heapBefore = process.memoryUsage().heapUsed;
  const started = performance.now();
  let outcome: Observation['outcome'] = 'rows';
  let detail = '';
  try {
    const result = fn();
    detail = Array.isArray(result) ? `${result.length} rows` : typeof result;
  } catch (error) {
    outcome = 'error';
    // 예외는 Error 이어야 한다. 문자열·undefined throw 는 계약 위반.
    expect(error).toBeInstanceOf(Error);
    detail = `${(error as Error).name}: ${(error as Error).message.slice(0, 60)}`;
  }
  const ms = Math.round(performance.now() - started);
  const heapDeltaMb = Math.round((process.memoryUsage().heapUsed - heapBefore) / 1_048_576);
  const record = { name, parser, bytes: Buffer.byteLength(input, 'utf8'), ms, heapDeltaMb, outcome, detail };
  observations.push(record);
  return record;
}

describe.skipIf(!RUN)('파서 자원 경계 (bounded fuzz)', () => {
  for (const testCase of CASES) {
    it(`${testCase.name} finishes within ${BUDGET_MS}ms and returns rows or throws Error`, () => {
      const input = testCase.build(prng(SEED));
      const record = observe(testCase.name, testCase.parser, input, () => PARSERS[testCase.parser](input));
      expect(record.ms, `${record.name}: ${record.detail}`).toBeLessThan(BUDGET_MS);
    });
  }

  it('registry.parseFile rejects random bytes for csv and pdf names within budget', async () => {
    const random = prng(SEED + 1);
    for (const name of ['random.csv', 'random.pdf', 'Binance-Spot-Trade-History-random.csv']) {
      const text = randomText(random, 512_000);
      const file = new File([text], name, { type: name.endsWith('.pdf') ? 'application/pdf' : 'text/csv' });
      const started = performance.now();
      let outcome: Observation['outcome'] = 'rows';
      let detail = '';
      try {
        const rows = await parseFile(file);
        detail = `${rows.length} rows`;
      } catch (error) {
        outcome = 'error';
        expect(error).toBeInstanceOf(Error);
        detail = `${(error as Error).name}: ${(error as Error).message.slice(0, 60)}`;
      }
      const ms = Math.round(performance.now() - started);
      observations.push({ name: `parseFile ${name}`, parser: 'binance', bytes: file.size, ms, heapDeltaMb: 0, outcome, detail });
      expect(ms, `${name}: ${detail}`).toBeLessThan(BUDGET_MS);
    }
  });

  it('writes the observation table', () => {
    const table = observations
      .map((o) => `${o.name.padEnd(42)} ${String(o.bytes).padStart(9)}B ${String(o.ms).padStart(6)}ms ${String(o.heapDeltaMb).padStart(5)}MB ${o.outcome.padEnd(5)} ${o.detail}`)
      .join('\n');
    console.log(`\n[parser fuzz] seed=${SEED} budget=${BUDGET_MS}ms\n${table}\n`);
    const reportPath = process.env.PARSER_FUZZ_REPORT;
    if (reportPath) {
      writeFileSync(reportPath, JSON.stringify({ seed: SEED, budgetMs: BUDGET_MS, observations }, null, 2));
    }
    expect(observations.length).toBeGreaterThan(0);
  });
});
