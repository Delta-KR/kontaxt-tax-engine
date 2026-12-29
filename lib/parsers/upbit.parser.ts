import { fileSourceFactory } from './transaction-source';
import { extractPdfText, PDF_TEXT_LIMITS, PdfPasswordError, PdfTextLimitError } from './pdf-text.server';
import { v4 as uuid } from 'uuid';
import { type ParsedTransaction, isCryptoQuote } from '@/lib/engine/types';
import {
  assertValidTradeNumbers,
  assertTransactionLimit,
  type ExchangeParser,
  ParseError,
  UnsupportedFileError,
} from './parser.interface';

// 업비트 거래내역 PDF가 맞는지 텍스트에서 검증. 무관한 PDF(이용동의서·계약서·영수증 등)는 거부.
// "거래내역" / "Upbit" / "체결시간" 등 한국 업비트 PDF의 흔한 키워드 하나라도 있으면 통과.
const UPBIT_SIGNATURES = [
  '업비트',
  'Upbit',
  'UPBIT',
  '체결시간',
  '주문시간',
  '거래수량',
  '거래단가',
  '거래금액',
];

export function looksLikeUpbitTransactionPdf(text: string): boolean {
  return UPBIT_SIGNATURES.some((s) => text.includes(s));
}

const NOT_UPBIT_PDF_MESSAGE =
  '업비트 웹 거래내역을 저장한 PDF만 읽을 수 있어요. 코인원·빗썸 증명서 PDF는 아직 읽지 못해요.';
const LOCKED_PDF_MESSAGE =
  '비밀번호가 걸린 PDF는 읽지 못해요. 업비트는 웹 거래내역을 PDF로 저장하고, 다른 거래소는 CSV로 받아 올려 주세요.';

// 위 서명은 '거래금액' 같은 일반 단어로도 통과한다. 행이 0건일 때 무거래로 넘기려면 업비트
// 문서가 맞고 읽지 못한 거래 줄이 없어야 한다. 다른 서식의 거래내역을 0건으로 끝내지 않는다.
function isUpbitPdfWithoutTrades(text: string): boolean {
  const identified = /업비트|upbit/i.test(text) ||
    ['체결시간', '거래수량', '거래단가'].every((word) => text.includes(word));
  return identified && !text.split('\n').some((line) => /매수|매도/.test(line) && /\d/.test(line));
}

const DATE_LINE = /^(\d{4})\.(\d{2})\.(\d{2})$/;
const TIME_LINE = /^(\d{2}):(\d{2})$/;
// Data row: {coin}{market: '-' or letters}{kind}{rest}
// Upbit row: {coin: any letters/digits}{market: '-' or 'KRW' or 'BTC' or 'USDT' or 'USDC'}{kind}{rest}
const ROW_REGEX =
  /^([A-Z0-9][A-Z0-9]*?)(-|KRW|BTC|USDT|USDC)(매수|매도|입금|출금)(.+)$/;
const NUMBER_UNIT_GLOBAL = /(\d[\d,.]*)([A-Z]+)/g;
// Bound both the row matcher and numeric extraction before either sees a
// hostile long digit run; the unanchored number regex backtracks quadratically.
const MAX_PDF_ROW_CHARS = 512;

function parseDateTime(dateStr: string, timeStr: string): Date {
  const dm = dateStr.match(DATE_LINE);
  const tm = timeStr.match(TIME_LINE);
  if (!dm || !tm) {
    throw new ParseError(
      `날짜·시각 형식을 읽을 수 없어요 (값: "${dateStr} ${timeStr}"). 업비트에서 받은 원본 PDF인지 확인해주세요.`,
    );
  }
  return new Date(
    `${dm[1]}-${dm[2]}-${dm[3]}T${tm[1]}:${tm[2]}:00+09:00`,
  );
}

interface NumUnit {
  value: number;
  unit: string;
}

function extractPairs(s: string): NumUnit[] {
  const pairs: NumUnit[] = [];
  NUMBER_UNIT_GLOBAL.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NUMBER_UNIT_GLOBAL.exec(s)) !== null) {
    const v = parseFloat(m[1].replace(/,/g, ''));
    if (Number.isNaN(v)) continue;
    pairs.push({ value: v, unit: m[2] });
  }
  return pairs;
}

export function parseText(text: string): ParsedTransaction[] {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const txs: ParsedTransaction[] = [];
  const sourceForRow = fileSourceFactory(text);

  let i = 0;
  while (i < lines.length) {
    if (!DATE_LINE.test(lines[i])) {
      i++;
      continue;
    }

    if (i + 2 >= lines.length) break;
    if (!TIME_LINE.test(lines[i + 1])) {
      i++;
      continue;
    }

    const dateStr = lines[i];
    const timeStr = lines[i + 1];
    const dataLine = lines[i + 2];

    if (dataLine.length > MAX_PDF_ROW_CHARS) {
      throw new ParseError('PDF 거래 행이 너무 길어요. 업비트에서 받은 원본 파일을 확인해 주세요.');
    }

    const match = dataLine.match(ROW_REGEX);
    if (!match) {
      // 거래 줄을 건너뛰면 장부에서 조용히 빠진다. 형식이 다르면 파일 전체를 멈춘다.
      if (/매수|매도/.test(dataLine) && /\d/.test(dataLine)) {
        throw new ParseError('읽지 못한 거래 행이 있어 가져오지 않았어요. 업비트 웹 거래내역을 다시 저장해 올려 주세요.');
      }
      i++;
      continue;
    }

    const coin = match[1];
    const kind = match[3];
    const rest = match[4];

    if (kind === '입금' || kind === '출금') {
      i += 3;
      continue;
    }

    if (kind !== '매수' && kind !== '매도') {
      throw new ParseError(`거래 종류를 인식할 수 없어요 (값: "${kind}").`);
    }

    // 수량과 코인이 붙어 있어 1INCH·0G 의 첫 숫자가 수량에 섞이지 않게 코인 이름으로 먼저 자른다.
    const amountPart = rest.match(new RegExp(`^(\\d[\\d,.]*)${coin}`));
    const pairs = amountPart
      ? [{ value: parseFloat(amountPart[1].replace(/,/g, '')), unit: coin }, ...extractPairs(rest.slice(amountPart[0].length))]
      : extractPairs(rest);
    if (pairs.length < 4) {
      throw new ParseError(
        '거래 행에서 필요한 숫자를 모두 찾지 못했어요. 업비트에서 받은 원본 PDF인지 확인해주세요.',
      );
    }

    const [amount, price, total, fee] = pairs;
    if (amount.unit !== coin) {
      throw new ParseError(
        `거래수량 단위(${amount.unit})가 코인(${coin})과 맞지 않아요. 업비트에서 받은 원본 PDF인지 확인해주세요.`,
      );
    }

    // 비KRW 마켓(BTC·USDT 등) 매매는 quote 코인의 처분이기도 하므로 swap 으로 분해.
    // 법정통화만 단일 거래. 스테이블코인도 지급·수취 양쪽을 가상자산 원장에 반영.
    const quoteCurrency = price.unit;
    const isSwap = isCryptoQuote(quoteCurrency);

    assertValidTradeNumbers(
      {
        amount: amount.value,
        pricePerUnit: price.value,
        total: total.value,
        fee: fee.value,
      },
      'Upbit',
    );

    txs.push({
      id: uuid(),
      source: sourceForRow(i, `${coin}/${quoteCurrency}`),
      date: parseDateTime(dateStr, timeStr),
      type: kind === '매수' ? 'BUY' : 'SELL',
      coin,
      amount: amount.value,
      pricePerUnit: price.value,
      total: total.value,
      fee: fee.value,
      exchange: 'Upbit',
      quoteCurrency,
      feeCurrency: fee.unit,
      ...(isSwap && { isSwap: true }),
    });
    assertTransactionLimit(txs.length);

    // 매수/매도는 주문시간 date+time이 뒤따름 → 추가 2줄 스킵
    i += 3;
    if (i + 1 < lines.length && DATE_LINE.test(lines[i]) && TIME_LINE.test(lines[i + 1])) {
      // 다음 행 시작인지 주문시간인지 구분: 그 다음 줄이 data row인지 확인
      // 주문시간이면 그 뒤에 또 date가 나오거나 끝남
      // 다음 체결시간이면 그 뒤에 data row가 나옴
      // 간단히: 주문시간 가능성 우선해서 스킵 (Upbit 매수/매도는 항상 주문시간 있음)
      const after = i + 2 < lines.length ? lines[i + 2] : '';
      const isNextChegyeol =
        ROW_REGEX.test(after);
      if (!isNextChegyeol) {
        i += 2;
      }
    }
  }

  return txs;
}

function pdfTextFailureMessage(e: unknown): string {
  if (!(e instanceof PdfTextLimitError)) {
    return 'PDF에서 거래 내역을 읽지 못했어요. 업비트에서 받은 원본 PDF인지 확인해주세요.';
  }
  if (e.reason === 'pages') {
    const pages = (e.detail.numPages ?? 0).toLocaleString('ko-KR');
    return `PDF가 ${pages}쪽이라 한 번에 읽을 수 있는 ${PDF_TEXT_LIMITS.maxPages.toLocaleString('ko-KR')}쪽을 넘어요. 업비트에서 기간을 나눠 다시 받아 주세요.`;
  }
  if (e.reason === 'chars') return 'PDF 내용이 너무 길어요. 업비트 거래내역 PDF가 맞는지 확인해주세요.';
  // 메모리 감시는 인스턴스 전체를 보므로 다른 요청 때문에 걸릴 수도 있다. 파일 탓으로 단정하지 않는다.
  if (e.reason === 'memory') {
    return 'PDF를 읽는 동안 서버 메모리가 한도를 넘어 멈췄어요. 잠시 뒤 다시 올려 주시고, 계속되면 업비트에서 기간을 나눠 다시 받아 주세요.';
  }
  if (e.reason === 'busy') return '지금 PDF를 읽는 요청이 많아요. 잠시 뒤에 다시 올려 주세요.';
  return `PDF를 ${PDF_TEXT_LIMITS.timeoutMs / 1000}초 안에 읽지 못했어요. 업비트에서 받은 원본 거래내역 PDF인지 확인하고, 기간이 길면 나눠서 다시 받아 주세요.`;
}

export const upbitParser: ExchangeParser = {
  id: 'upbit',
  exchangeId: 'upbit',
  name: '업비트',
  extensions: ['.pdf'],
  canParse(filename) {
    return filename.toLowerCase().endsWith('.pdf');
  },
  async parse(file: File): Promise<ParsedTransaction[]> {
    let buf: Buffer;
    try {
      buf = Buffer.from(await file.arrayBuffer());
    } catch (e) {
      throw new ParseError(
        'PDF 파일을 열 수 없어요. 파일이 손상되지 않았는지 확인하고 다시 업로드해주세요.',
        e,
      );
    }

    // 텍스트 추출은 별도 스레드에서 시간·메모리·페이지·글자 수 상한 안에서만 한다
    // (lib/parsers/pdf-text.server.ts). 압축 폭탄·메타데이터 폭탄 PDF 가 함수를 묶지 못한다.
    let text: string;
    try {
      text = await extractPdfText(buf);
    } catch (e) {
      // 원본을 다시 받아도 잠겨 있으므로 '파일 확인' 실패가 아니라 형식 안내로 끝낸다.
      if (e instanceof PdfPasswordError) throw new UnsupportedFileError(LOCKED_PDF_MESSAGE, 'wrong_export');
      throw new ParseError(pdfTextFailureMessage(e), e);
    }

    // 시그니처 검증: 업비트 거래내역 PDF가 아니면 즉시 거부 (이용동의서·영수증 등 차단).
    // PDF 를 읽는 파서는 업비트뿐이라 거래소를 다시 골라도 달라지지 않는다. 안내 문구를 보여 준다.
    if (!looksLikeUpbitTransactionPdf(text)) throw new UnsupportedFileError(NOT_UPBIT_PDF_MESSAGE, 'wrong_export');

    // 거래 행이 0건이면 무거래 기간 PDF 일 때만 [] 를 반환한다. ParseError(빨간 '실패') 대신
    // CSV 파서들과 동일하게 calculate 의 empty(무거래) 경로로 흘려보낸다.
    const transactions = parseText(text);
    if (transactions.length === 0 && !isUpbitPdfWithoutTrades(text)) {
      throw new UnsupportedFileError(NOT_UPBIT_PDF_MESSAGE, 'wrong_export');
    }
    return transactions;
  },
};
