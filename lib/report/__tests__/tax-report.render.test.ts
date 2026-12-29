import { describe, expect, it } from 'vitest';
import { renderToBuffer } from '@react-pdf/renderer';
import { TaxReport } from '../tax-report';
import { ensureFontRegistered } from '../font-config';
import type { TaxResultWire } from '@kontaxt/shared';

// PDF 는 서버에서 @react-pdf 로 렌더된다. tsc 는 react-pdf 런타임 제약(모든 텍스트가
// <Text> 안이어야 함, 폰트 등록 등)을 못 잡으므로, 실제 renderToBuffer 가 유효한 PDF 를
// 내는지 스모크로 가드한다: /api/report 런타임 크래시의 유일한 자동 방어선.

function minimalResult(): TaxResultWire {
  return {
    year: 2029,
    totalGainKRW: 8_200_000,
    totalLossKRW: 0,
    netPnLKRW: 8_200_000,
    deductionKRW: 2_500_000,
    taxableIncomeKRW: 5_700_000,
    taxAmountKRW: 1_254_000,
    incomeTaxKRW: 1_140_000,
    localTaxKRW: 114_000,
    realizedGains: [
      {
        id: 'g1',
        coin: 'BTC',
        sellDate: '2029-05-10T01:00:00.000Z',
        sellAmount: 0.5,
        proceedsKRW: 20_000_000,
        costBasisKRW: 11_800_000,
        sellFeeKRW: 10_000,
        buyFeeKRW: 0,
        pnlKRW: 8_190_000,
        exchange: 'Upbit',
        consumedLots: [],
      },
    ],
    holdingsAfter: {},
    summary: [
      {
        coin: 'BTC',
        totalBuyKRW: 11_800_000,
        totalSellKRW: 20_000_000,
        realizedPnLKRW: 8_190_000,
        totalFeeKRW: 10_000,
        transactionCount: 2,
      },
    ],
    summaryByExchange: [
      {
        exchange: 'Upbit',
        coin: 'BTC',
        totalBuyKRW: 11_800_000,
        totalSellKRW: 20_000_000,
        realizedPnLKRW: 8_190_000,
        totalFeeKRW: 10_000,
        transactionCount: 2,
      },
    ],
    warnings: ['BTC 매도 1건이 보유량보다 많아요 (Upbit). 손익은 0원으로 계산했어요.'],
    // 데이터 출처 블록까지 렌더 경로를 커버.
    rateSource: {
      primary: '내부 DB 시세 (서버 재검증)',
      fallbackUsed: true,
      lastFetchedAt: '2026-06-19T00:00:00.000Z',
      fallbackName: '정적 분기별 환율 (fallback)',
    },
    deemedCostSource: {
      realCoins: ['BTC'],
      estimateCoins: ['ETH'],
      userOverrideCoins: ['XRP'], // 감사 정보 '사용자 수동 입력' 강조 경로 커버
      missingCoins: [],
      deemedDate: '2028-12-31',
    },
  };
}

describe('TaxReport 렌더 스모크', () => {
  it('법령 근거·신고 항목 섹션 포함 PDF 가 유효하게 렌더된다', async () => {
    ensureFontRegistered();
    const buf = await renderToBuffer(
      TaxReport({
        userName: '홍길동',
        year: 2029,
        result: minimalResult(),
        transactions: [
          {
            id: 't1',
            date: '2029-05-10T01:00:00.000Z',
            type: 'SELL',
            coin: 'BTC',
            amount: 0.5,
            pricePerUnitKRW: 40_000_000,
            totalKRW: 20_000_000,
            feeKRW: 10_000,
            exchange: 'Upbit',
            originalCurrency: 'KRW',
          },
        ],
        method: 'totalAverage',
      }),
    );
    // 유효한 PDF: '%PDF' 매직 + 합리적 크기.
    expect(buf.length).toBeGreaterThan(2_000);
    expect(buf.subarray(0, 4).toString('latin1')).toBe('%PDF');

    const { default: parsePdf } = await import('pdf-parse');
    const parsed = await parsePdf(buf);
    const text = parsed.text.replace(/\s+/g, ' ');
    expect(text).toContain('₩1,254,000');
    expect(text).toContain('소득세 ₩1,140,000 + 지방소득세 ₩114,000');
    expect(text).toContain('과세표준');
    expect(text).toContain('₩5,700,000');
    expect(text).toContain('감사 정보');
    expect(text).toContain('사용자 수동 입력');
    // source_type real 은 고시 거래소 0시 평균(법정 시가)만 뜻한다. 예전 '실측' 표기는 쓰지 않는다.
    expect(text.replace(/\s+/g, '')).toContain('법정시가:BTC');
    expect(text).not.toContain('실측');
    // 줄바꿈 위치와 무관하게 확인하려고 공백을 모두 걷어낸 텍스트로 대조한다.
    const compact = parsed.text.replace(/\s+/g, '');
    expect(compact).toContain('거래내역의진위를검증하지않습니다');
    expect(compact).toContain('원본파일은사용자가직접보관해야합니다');
  });

  it('1,280개 출처 자산이 페이지와 footer 경계를 넘지 않고 모두 남는다', async () => {
    ensureFontRegistered();
    const coins = (prefix: string) =>
      Array.from({ length: 320 }, (_, index) => `${prefix}${String(index + 1).padStart(3, '0')}`);
    const result = minimalResult();
    result.deemedCostSource = {
      deemedDate: '2028-12-31',
      realCoins: coins('REAL'),
      userOverrideCoins: coins('USER'),
      estimateCoins: coins('ESTIMATE'),
      missingCoins: coins('MISSING'),
    };
    const buffer = await renderToBuffer(TaxReport({
      userName: '홍길동', year: 2029, result, transactions: [], method: 'totalAverage',
    }));
    const { default: parsePdf } = await import('pdf-parse');
    const bodyBaselines: number[] = [];
    const parsed = await parsePdf(buffer, {
      pagerender: async (page) => {
        const { items } = await page.getTextContent() as {
          items: { str: string; transform: number[] }[];
        };
        const footer = items.find((item) => item.str.startsWith('사용자 거래내역 기반 자기 신고용 참고자료'));
        expect(footer).toBeDefined();
        // A footer can contain several font runs. Exclude only its shared baseline.
        const bodyItems = items.filter((item) =>
          item.str.trim() && Math.abs(item.transform[5] - footer!.transform[5]) > 0.01);
        bodyBaselines.push(...bodyItems.map((item) => item.transform[5]));
        return bodyItems.map((item) => item.str).join('\n');
      },
    });
    const text = parsed.text.replace(/-\s*/g, '').replace(/\s+/g, '');
    for (const prefix of ['REAL', 'USER', 'ESTIMATE', 'MISSING']) {
      for (const coin of coins(prefix)) expect(text).toContain(coin);
    }
    expect(text.match(/USER320/g)).toHaveLength(2); // audit row and source list
    // PDF coordinates start at the lower edge; normal content reserves 62 pt.
    expect(Math.min(...bodyBaselines)).toBeGreaterThanOrEqual(62);
  });

});
