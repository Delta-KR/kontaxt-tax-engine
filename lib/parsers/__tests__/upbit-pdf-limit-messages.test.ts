import { describe, expect, it, vi } from 'vitest';
import { PdfPasswordError, PdfTextLimitError } from '../pdf-text.server';

const extractPdfText = vi.hoisted(() => vi.fn());
vi.mock('../pdf-text.server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../pdf-text.server')>()),
  extractPdfText,
}));

import { parseText, upbitParser } from '../upbit.parser';

const pdf = () => new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'upbit.pdf', { type: 'application/pdf' });

describe('upbitParser text limit messages', () => {
  it.each([
    [new PdfTextLimitError('pages', { numPages: 2_000 }), 'PDF가 2,000쪽이라 한 번에 읽을 수 있는 1,500쪽을 넘어요.'],
    [new PdfTextLimitError('chars'), 'PDF 내용이 너무 길어요.'],
    [new PdfTextLimitError('timeout'), 'PDF를 20초 안에 읽지 못했어요.'],
    [new PdfTextLimitError('memory'), 'PDF를 읽는 동안 서버 메모리가 한도를 넘어 멈췄어요.'],
    [new PdfTextLimitError('busy'), '지금 PDF를 읽는 요청이 많아요.'],
    [new Error('bad XRef entry'), 'PDF에서 거래 내역을 읽지 못했어요.'],
  ])('explains %s to the user', async (error, message) => {
    extractPdfText.mockRejectedValueOnce(error);
    await expect(upbitParser.parse(pdf())).rejects.toThrow(message);
  });
});

describe('upbitParser locked PDFs', () => {
  it('points to a readable file instead of asking for the original again', async () => {
    extractPdfText.mockRejectedValueOnce(new PdfPasswordError());
    await expect(upbitParser.parse(pdf())).rejects.toMatchObject({
      name: 'UnsupportedFileError', kind: 'wrong_export', message: expect.stringContaining('비밀번호가 걸린 PDF는 읽지 못해요.'),
    });
  });
});

describe('upbitParser no-trade PDFs', () => {
  it.each([
    ['another exchange statement that shares a common word', '거래내역 증명서\n거래금액 합계\n'],
    ['an official statement in another layout', '업비트 거래내역서\n2027-01-02 BTC 매수 0.1 140,000,000\n'],
  ])('refuses %s instead of reading it as no trades', async (_name, text) => {
    extractPdfText.mockResolvedValueOnce(text);
    await expect(upbitParser.parse(pdf())).rejects.toMatchObject({
      name: 'UnsupportedFileError', kind: 'wrong_export', message: expect.stringContaining('업비트 웹 거래내역을 저장한 PDF만 읽을 수 있어요.'),
    });
  });

  it.each([
    ['the branded print footer', '27. 12. 1. 오전 10:10 업비트 | 거래내역\nhttps://www.upbit.com/investments/history 1/1\n'],
    ['the web table header', '체결시간코인마켓종류거래수량\n거래단가\n거래금액수수료정산금액주문시간\n'],
  ])('keeps the no-trade path for %s', async (_name, text) => {
    extractPdfText.mockResolvedValueOnce(text);
    await expect(upbitParser.parse(pdf())).resolves.toEqual([]);
  });
});

describe('upbit parseText rows', () => {
  const page = (row: string) => `2027.04.14\n00:30\n${row}\n2027.04.14\n00:29\n`;

  it.each([
    ['1INCH', '1INCHKRW매수100.000000001INCH500KRW50,000KRW25.00KRW50,025KRW', 100, 500, 50_000, 25],
    ['0G', '0GKRW매도2.500000000G1,000KRW2,500KRW1.25KRW2,498.75KRW', 2.5, 1_000, 2_500, 1.25],
    ['2Z', '2ZKRW매수22Z700KRW1,400KRW0.7KRW1,400.7KRW', 2, 700, 1_400, 0.7],
  ])('keeps a %s trade with the coin digits out of the amount', (coin, row, amount, pricePerUnit, total, fee) => {
    expect(parseText(page(row))).toMatchObject([{ coin, amount, pricePerUnit, total, fee }]);
  });

  it('stops on a trade line it cannot read instead of dropping it', () => {
    expect(() => parseText(page('BTC/KRW 매수 0.1 140,000,000'))).toThrow('읽지 못한 거래 행이 있어 가져오지 않았어요.');
  });

  it('still skips an order time pair that is not a trade row', () => {
    expect(parseText('2027.04.14\n00:30\n업비트 | 거래내역\n')).toEqual([]);
  });
});
