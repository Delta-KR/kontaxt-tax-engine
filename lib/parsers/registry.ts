import type { ParsedTransaction } from '@/lib/engine/types';
import type { ExchangeId } from '@/lib/exchanges/manifest';
import { detectFileSource, readFileSourceSample } from '@/lib/exchanges/file-source-detection';
import {
  type ExchangeParser,
  UnsupportedFileError,
} from './parser.interface';
import { binanceSpotParser } from './binance-spot.parser';
import { upbitParser } from './upbit.parser';
import { bitgetSpotParser } from './bitget-spot.parser';
import { bybitSpotParser } from './bybit-spot.parser';
import { krakenTradesParser } from './kraken-trades.parser';
import { assertNativeCsvSourceIdentity } from './csv-source-identity';

export const parsers: readonly ExchangeParser[] = [
  binanceSpotParser,
  upbitParser,
  bitgetSpotParser,
  bybitSpotParser,
  krakenTradesParser,
];

async function sniffSample(file: File): Promise<string> {
  try {
    return await readFileSourceSample(file);
  } catch {
    return '';
  }
}

export function isBinanceFutures(filename: string, sample: string): boolean {
  if (/Binance-?Futures/i.test(filename)) return true;
  return sample.includes('Realized Profit');
}

// 바이낸스 '주문 내역(Order History)' export - Trade History와 다른 형식.
// 수수료(Fee) 컬럼 부재 + CANCELED 행 혼재 → 손익 계산 불가능. 사용자에게 Trade History 안내.
export function isBinanceOrderHistory(
  filename: string,
  sample: string,
): boolean {
  if (/Binance-?Spot-?Order-?History/i.test(filename)) return true;
  // 헤더에 OrderNo + Status 둘 다 있으면 Order History (Trade History에는 둘 다 없음)
  const firstLine = sample.split('\n')[0] ?? '';
  return firstLine.includes('OrderNo') && firstLine.includes('Status');
}

// Bitget '주문 내역(Order history)' export - Order details와 달리 Fee 컬럼 부재.
// 손익(필요경비) 계산 불가 → 사용자에게 Order details 안내.
export function isBitgetOrderHistory(
  filename: string,
  sample: string,
): boolean {
  if (/spot[ -]?order[ -]?history/i.test(filename)) return true;
  // Order history 헤더 특유 컬럼(Order details엔 없음): Average Price + Order amount + Status
  const firstLine = sample.split('\n')[0] ?? '';
  return (
    firstLine.includes('Average Price') &&
    firstLine.includes('Order amount') &&
    firstLine.includes('Status')
  );
}

export function findParser(
  filename: string,
  sample: string,
): ExchangeParser | undefined {
  const matches = parsers.filter((parser) => parser.canParse(filename, sample));
  if (matches.length !== 1) return undefined;
  const source = detectFileSource({ filename, sample });
  if (source.status === 'ambiguous' || (source.sourceDeclarations && source.reason === 'invalid-source-evidence') ||
      (source.status === 'identified' && source.exchangeId !== matches[0].exchangeId)) return undefined;
  return matches[0];
}

// 빈 파일(헤더만)이라 거래가 0건이어도 "어느 거래소로 인식했는지"는 sniff 로 알 수 있다.
// 거래가 없는 파일에도 거래소명을 알려 줄 때 쓴다 (parseFile 과 같은 매칭).
export async function detectExchangeId(
  file: File,
): Promise<string | undefined> {
  const sample = await sniffSample(file);
  return findParser(file.name, sample)?.exchangeId;
}

function assertSourceCompatible(filename: string, sample: string, exchangeId?: ExchangeId): void {
  const source = detectFileSource({ filename, sample });
  if (source.status === 'ambiguous' || (source.sourceDeclarations && source.reason === 'invalid-source-evidence') || (exchangeId && source.status === 'identified' && source.exchangeId !== exchangeId)) {
    throw new UnsupportedFileError(
      '파일의 거래소 출처를 확정하지 못했어요. 파일 이름·출처 열·원본 형식을 확인해 주세요.',
      'wrong_export',
    );
  }
}

async function assertFullFileSourceCompatible(file: File, sample: string, exchangeId: ExchangeId): Promise<void> {
  if (!/\.csv$/i.test(file.name)) return;
  const source = detectFileSource({ filename: file.name, sample });
  // A complete, valid sniffed header proves that no explicit source columns
  // exist. Avoid another full read for these ordinary native exports. Empty or
  // limited/invalid samples cannot establish that absence.
  if (sample.trim() && !source.sourceDeclarations &&
      source.reason !== 'sample-limit-exceeded' && source.reason !== 'invalid-source-evidence') return;
  try {
    assertNativeCsvSourceIdentity(await file.text(), exchangeId, file.name);
  } catch {
    throw new UnsupportedFileError(
      '파일의 거래소 출처를 확정하지 못했어요. 파일 이름·출처 열·원본 형식을 확인해 주세요.',
      'wrong_export',
    );
  }
}

export async function parseFile(file: File): Promise<ParsedTransaction[]> {
  const sample = await sniffSample(file);
  assertSourceCompatible(file.name, sample);

  if (isBinanceFutures(file.name, sample)) {
    // wrong_export: 알려진 거래소(바이낸스)지만 잘못된 export → 수동 지정 무의미, 고정 안내.
    throw new UnsupportedFileError(
      '바이낸스 선물(Futures) 거래내역은 아직 지원하지 않아요. Spot(현물) 거래내역을 업로드해주세요.',
      'wrong_export',
    );
  }

  if (isBinanceOrderHistory(file.name, sample)) {
    throw new UnsupportedFileError(
      "바이낸스 '주문 내역(Order History)' 파일이에요. 이 파일은 수수료가 없고 미체결 주문이 섞여 있어 손익을 정확히 계산할 수 없어요. 대신 '거래 내역(Trade History)'을 받아주세요. (바이낸스 웹 → Orders → Spot Order → Trade History 탭 → Export. 파일명이 'Binance-Spot-Trade-History-...'로 시작해요.)",
      'wrong_export',
    );
  }

  if (isBitgetOrderHistory(file.name, sample)) {
    throw new UnsupportedFileError(
      "비트겟 '주문 내역(Order history)' 파일이에요. 이 파일은 수수료(Fee)가 없어 손익을 정확히 계산할 수 없어요. 대신 '주문 상세(Order details)'를 받아주세요. (비트겟 웹 → Orders → Spot orders → Order details 탭 → Export. Base Asset·Quote Asset·Fee·Fee Coin 컬럼이 있는 파일이에요.)",
      'wrong_export',
    );
  }

  const parser = findParser(file.name, sample);
  if (!parser) {
    // unidentified: 어느 파서도 못 알아봄 → 사용자가 거래소를 직접 지정(parseFileAs)하는 폴백 가능.
    throw new UnsupportedFileError(
      `지원하지 않는 파일이에요 (${file.name}). 지금은 업비트 PDF, 바이낸스 Spot 거래 내역(Trade History) CSV, 비트겟 Spot 주문 상세(Order details) CSV, 바이빗 Spot 거래 내역(TradeHistory) CSV, 크라켄 Trades CSV를 지원해요.`,
      'unidentified',
    );
  }
  await assertFullFileSourceCompatible(file, sample, parser.exchangeId);
  return parser.parse(file);
}

/**
 * 수동 폴백 - 자동 인식(parseFile)이 실패한 파일을 사용자가 거래소를 직접 지정해
 * 강제 파싱. 출처 충돌은 자동 경로와 똑같이 거부하고, 나머지 detection을 건너뛰어 parse()를
 * 바로 호출한다.
 *
 * ⚠️ 안전성은 각 파서 parse()의 자체 가드에 의존: 예) 잘못된 파일을 강제하면 파서가
 *    ParseError 를 던진다 (바이낸스 parseText 는 Futures·헤더 불일치를 자체 차단,
 *    업비트 parse 는 무관 PDF 를 자체 거부). 새 파서 추가 시 parse() 자체 가드 필수.
 */
export async function parseFileAs(
  file: File,
  exchangeId: ExchangeId,
): Promise<ParsedTransaction[]> {
  const sample = await sniffSample(file);
  assertSourceCompatible(file.name, sample, exchangeId);
  const parser = parsers.find((p) => p.exchangeId === exchangeId);
  if (!parser) {
    throw new UnsupportedFileError(
      `${exchangeId} 거래소는 아직 지원하지 않아요.`,
      'unidentified',
    );
  }
  await assertFullFileSourceCompatible(file, sample, parser.exchangeId);
  return parser.parse(file);
}
