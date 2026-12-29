import { describe, expect, it } from 'vitest';
import {
  buildTransactionLedger,
  ledgerToCsv,
  rateSourceLabel,
} from '../transaction-ledger';
import type { UnifiedTransactionWire } from '@kontaxt/shared';

function wireTx(
  overrides: Partial<UnifiedTransactionWire> = {},
): UnifiedTransactionWire {
  return {
    id: 'tx-1',
    date: '2027-03-10T01:00:00.000Z',
    type: 'BUY',
    coin: 'BTC',
    amount: 0.5,
    pricePerUnitKRW: 50_000_000,
    totalKRW: 25_000_000,
    feeKRW: 1_250,
    exchange: 'Upbit',
    originalCurrency: 'KRW',
    ...overrides,
  };
}

describe('rateSourceLabel', () => {
  it('원화 거래(rateMeta 없음)는 환산 없음으로 표기', () => {
    expect(rateSourceLabel(wireTx())).toBe('원화 거래 (환산 없음)');
  });

  it('환산 거래는 출처·환율·기준일을 풀어 표기', () => {
    const tx = wireTx({
      originalCurrency: 'USDT',
      rateMeta: {
        rateKRW: 1352,
        sourceDate: '2027-03-10',
        source: 'db',
        sourceName: 'Upbit',
      },
    });
    expect(rateSourceLabel(tx)).toBe('Upbit · 1 USDT=1,352원 (2027-03-10 기준)');
  });

  it('정적 fallback 환율은 추정 환율 경고로 표기', () => {
    const tx = wireTx({
      originalCurrency: 'USDT',
      rateMeta: {
        rateKRW: 1300,
        sourceDate: '2027-01-01',
        source: 'static',
        sourceName: '정적 분기별',
      },
    });
    expect(rateSourceLabel(tx)).toContain('추정 환율');
  });

  it('rateMeta 없는 비-KRW 거래는 환율 결함을 드러낸다', () => {
    // rateMeta 부재를 '원화 거래'로 오추론하지 않고 확인 필요로 경고.
    const tx = wireTx({ originalCurrency: 'USDT', rateMeta: undefined });
    expect(rateSourceLabel(tx)).toBe('환율 정보 없음 (확인 필요)');
  });
});

describe('buildTransactionLedger', () => {
  it('시간순(오름차순)으로 정렬한다', () => {
    const rows = buildTransactionLedger([
      wireTx({ id: 'b', date: '2027-05-02T00:00:00.000Z' }),
      wireTx({ id: 'a', date: '2027-05-01T00:00:00.000Z' }),
      wireTx({ id: 'c', date: '2027-05-03T00:00:00.000Z' }),
    ]);
    expect(rows.map((r) => r.date)).toEqual([
      '2027-05-01',
      '2027-05-02',
      '2027-05-03',
    ]);
  });

  it('유형 라벨을 한국어로 매핑한다', () => {
    const rows = buildTransactionLedger([
      wireTx({ type: 'BUY' }),
      wireTx({ type: 'SELL' }),
      wireTx({ type: 'SWAP' }),
    ]);
    expect(rows.map((r) => r.type)).toEqual(['매수', '매도', '스왑']);
  });

  it('날짜를 KST(+9h) 기준으로 변환한다', () => {
    // UTC 20:00 → KST 다음날 05:00
    const rows = buildTransactionLedger([
      wireTx({ date: '2027-03-10T20:00:00.000Z' }),
    ]);
    expect(rows[0].date).toBe('2027-03-11');
  });

  it('빈 입력은 빈 배열', () => {
    expect(buildTransactionLedger([])).toEqual([]);
  });
});

describe('ledgerToCsv', () => {
  it('UTF-8 BOM으로 시작하고 헤더 행을 포함한다', () => {
    const csv = ledgerToCsv(buildTransactionLedger([wireTx()]));
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain('거래일(KST),거래소,유형,코인,수량,단가(KRW),거래금액(KRW),수수료(KRW),환율·시세 출처');
  });

  it('쉼표가 포함된 출처 값은 따옴표로 감싼다', () => {
    const csv = ledgerToCsv(
      buildTransactionLedger([
        wireTx({
          originalCurrency: 'USDT',
          rateMeta: {
            rateKRW: 1352,
            sourceDate: '2027-03-10',
            source: 'db',
            sourceName: 'Upbit',
          },
        }),
      ]),
    );
    // "Upbit · 1 USDT=1,352원 (...)" 에 콤마가 있어 따옴표로 감싸짐
    expect(csv).toContain('"Upbit · 1 USDT=1,352원 (2027-03-10 기준)"');
  });

  it('KRW 셀은 정수, 수량은 콤마 없는 숫자', () => {
    const csv = ledgerToCsv(
      buildTransactionLedger([
        wireTx({ amount: 0.12345678, totalKRW: 25_000_000.7, feeKRW: 1250 }),
      ]),
    );
    expect(csv).toContain('0.12345678');
    expect(csv).toContain('25000001'); // 반올림
    expect(csv).not.toContain('25,000,000');
  });

  it('수식 주입 방지 — 위험 선행문자 텍스트 셀은 작은따옴표로 무력화', () => {
    // exchange·sourceName 은 charset 제한이 없어 수식 주입 가능 → 가드 필요.
    const csv = ledgerToCsv(
      buildTransactionLedger([
        wireTx({ exchange: '=HYPERLINK("http://evil")' }),
      ]),
    );
    // '=...' → "'=..." 로 텍스트화되고, 따옴표(")가 있어 CSV 따옴표로 감싸짐.
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(csv).not.toContain(',=HYPERLINK');
  });

  it('음수 KRW 셀은 수식으로 오인되지 않게 숫자로 유지한다', () => {
    const csv = ledgerToCsv(
      buildTransactionLedger([wireTx({ feeKRW: -1250 })]),
    );
    // 음수는 작은따옴표 없이 숫자 그대로 (엑셀 합계 가능).
    expect(csv).toContain(',-1250,');
    expect(csv).not.toContain(`'-1250`);
  });

  it('CRLF로 줄을 구분한다', () => {
    const csv = ledgerToCsv(buildTransactionLedger([wireTx(), wireTx()]));
    expect(csv).toContain('\r\n');
    // 헤더 + 2행 + 면책행 + 끝 줄바꿈 → split 5
    expect(csv.split('\r\n').length).toBe(5);
  });

  it('선행 공백·개행 + 수식문자도 가드한다(임포터 트림 우회 방지)', () => {
    const lead = ledgerToCsv(
      buildTransactionLedger([wireTx({ exchange: ' =1+1' })]),
    );
    // 선행 공백 후 = → 작은따옴표 가드 적용 (특수문자 없어 따옴표 미적용)
    expect(lead).toContain("' =1+1");
    expect(lead).not.toContain(', =1+1,');
    const nl = ledgerToCsv(
      buildTransactionLedger([wireTx({ exchange: '\n=1+1' })]),
    );
    expect(nl).toContain(`"'\n=1+1"`);
  });

  it.each([
    [1e-9, '0.000000001'],
    [1e-18, '0.000000000000000001'],
    [0.12345678912345678, '0.12345678912345678'],
    [1e21, '1000000000000000000000'],
  ])('keeps normalized quantity %s without an eight-decimal cutoff', (amount, expected) => {
    const csv = ledgerToCsv(buildTransactionLedger([wireTx({ amount })]));
    expect(csv.split('\r\n')[1].split(',')[4]).toBe(expected);
  });

  it('1사토시(1e-8)는 지수표기가 아니라 고정 소수점으로 출력', () => {
    const csv = ledgerToCsv(
      buildTransactionLedger([wireTx({ amount: 0.00000001 })]),
    );
    expect(csv).toContain('0.00000001');
    expect(csv).not.toContain('1e-8');
  });

  it('후행 0은 정리하되 정수·0은 깔끔하게', () => {
    const csv = ledgerToCsv(
      buildTransactionLedger([
        wireTx({ id: 'a', amount: 0.5, date: '2027-01-01T00:00:00.000Z' }),
        wireTx({ id: 'b', amount: 0, date: '2027-01-02T00:00:00.000Z' }),
      ]),
    );
    expect(csv).toContain(',0.5,');
    expect(csv).toContain(',0,');
  });

  it('면책 고지 행을 마지막에 포함한다(PDF 푸터 대칭)', () => {
    const csv = ledgerToCsv(buildTransactionLedger([wireTx()]));
    expect(csv).toContain('# 본 파일은 사용자가 넣은 거래내역');
    expect(csv.trimEnd().endsWith(',,,,,,,,')).toBe(true);
  });
});
