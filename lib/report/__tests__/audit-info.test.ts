import { describe, expect, it } from 'vitest';
import {
  buildAuditInfoRows,
  manualInputLabel,
  INTEGRITY_STATEMENT,
} from '../audit-info';

describe('manualInputLabel', () => {
  it('수동 입력 없으면 전부 자동 산출', () => {
    expect(manualInputLabel([])).toContain('없음');
    expect(manualInputLabel(undefined)).toContain('자동 산출');
  });

  it('수동 입력 코인을 종수·목록으로', () => {
    expect(manualInputLabel(['BTC', 'ETH'])).toBe(
      '의제취득가액 직접 입력 2종: BTC, ETH',
    );
  });

  it('빈 문자열 코인은 무시', () => {
    expect(manualInputLabel(['', ''])).toContain('없음');
  });
});

describe('buildAuditInfoRows', () => {
  const base = {
    year: 2027,
    method: 'totalAverage' as const,
    generatedAt: '2026년 6월 19일',
  };

  it('5개 행과 핵심 라벨을 낸다 (환율 행은 데이터 출처 블록으로 이관)', () => {
    const rows = buildAuditInfoRows(base);
    const labels = rows.map((r) => r.label);
    expect(labels).toEqual([
      '생성 일시',
      '신고 대상 연도',
      '적용 방식',
      '데이터 무결성',
      '사용자 수동 입력',
    ]);
  });

  it('총평균법은 제88조 제1항 을 인용', () => {
    const rows = buildAuditInfoRows(base);
    expect(rows.find((r) => r.label === '적용 방식')?.value).toContain('제88조 제1항');
  });

  it('데이터 무결성은 다시 계산했다는 사실을 명시하고 거래 진위는 검증 대상 아님을 명시', () => {
    const rows = buildAuditInfoRows(base);
    const v = rows.find((r) => r.label === '데이터 무결성')?.value;
    expect(v).toBe(INTEGRITY_STATEMENT);
    expect(v).toContain('다시 계산해 산출');
    expect(v).toContain('진위는 검증 대상이 아닙니다');
  });

  it('수동 입력이 있으면 강조(emphasize) 플래그', () => {
    const LABEL = '사용자 수동 입력';
    const withOverride = buildAuditInfoRows({
      ...base,
      userOverrideCoins: ['BTC'],
    });
    const row = withOverride.find((r) => r.label === LABEL);
    expect(row?.emphasize).toBe(true);
    expect(row?.value).toContain('BTC');

    const none = buildAuditInfoRows(base);
    expect(none.find((r) => r.label === LABEL)?.emphasize).toBe(false);
  });
});
