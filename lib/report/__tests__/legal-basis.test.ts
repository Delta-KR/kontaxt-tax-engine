import { describe, expect, it } from 'vitest';
import {
  DEEMED_ACQUISITION_LEGAL_BASIS,
  LEGAL_BASIS_ROWS,
  LEGACY_BASIS_ROWS,
  FILING_STEPS,
} from '../legal-basis';

// 조문은 신고 자료에 인쇄되는 load-bearing 사실 — law guide §10 검증 테이블(✅) 기준.
// 실수로 조문이 바뀌면(특히 본법 §37 ↔ 시행령 제88조 혼동) 신고 자료가 틀려지므로 핀 고정.

function rowFor(itemFragment: string) {
  const r = LEGAL_BASIS_ROWS.find((x) => x.item.includes(itemFragment));
  if (!r) throw new Error(`row not found: ${itemFragment}`);
  return r;
}

describe('LEGAL_BASIS_ROWS — 검증된 조문 핀', () => {
  it('의결안 기준 자료와 종전 보관본에 서로 다른 날짜와 공제 규칙을 쓴다', () => {
    expect(rowFor('결손금').article).toContain('제46조의3');
    expect(rowFor('결손금').detail).toContain('3년');
    expect(rowFor('시행 전').detail).toContain('2028-12-31');
    expect(rowFor('시행·신고').detail).toContain('2029-01-01');
    const legacy = JSON.stringify(LEGACY_BASIS_ROWS);
    expect(legacy).toContain('2026-12-31');
    expect(legacy).toContain('2027-01-01');
    expect(legacy).not.toMatch(/결손금|2028-12-31|2029-01-01/);
  });

  it('모든 행이 항목·내용·조문을 채운다', () => {
    expect(LEGAL_BASIS_ROWS.length).toBeGreaterThanOrEqual(7);
    for (const r of LEGAL_BASIS_ROWS) {
      expect(r.item.length).toBeGreaterThan(0);
      expect(r.detail.length).toBeGreaterThan(0);
      // 조문 형태 휴리스틱 — 법조항 표기(제N조) 준수 확인
      expect(r.article).toMatch(/제\d+조/);
    }
  });

  it('총평균법은 시행령 제88조 제1항(제92조 제2항 제4호)을 인용한다 (이동평균/선입선출 아님)', () => {
    const r = rowFor('취득가액 산정');
    expect(r.detail).toContain('총평균법');
    expect(r.article).toContain('제88조 제1항');
    expect(r.article).toContain('제92조 제2항 제4호');
  });

  it('의제취득가액의 실체 근거는 본법 제37조 제5항 (제88조 제2항만 쓰지 않음)', () => {
    const r = rowFor('시행 전');
    expect(r.detail).toContain('Max');
    expect(r.article).toContain('제37조 제5항');
    expect(r.article).toContain('제88조 제2항');
    expect(r).toBe(DEEMED_ACQUISITION_LEGAL_BASIS);
  });

  it('50% 폴백은 제37조 제6항·시행령 제88조 제5항', () => {
    const r = rowFor('확인 곤란');
    expect(r.detail).toContain('50%');
    expect(r.article).toContain('제37조 제6항');
    expect(r.article).toContain('제88조 제5항');
  });

  it('기본공제·세율은 제64조의3 제2항, 지방세는 제93조', () => {
    expect(rowFor('기본공제').article).toContain('제64조의3 제2항');
    expect(rowFor('기본공제').detail).toContain('250만원');
    expect(rowFor('기본공제').detail).toContain('20%');
    expect(rowFor('지방소득세').article).toContain('제93조');
    expect(rowFor('지방소득세').detail).toContain('2%');
  });

  it('분리과세 기타소득 근거', () => {
    const r = rowFor('과세 구분');
    expect(r.detail).toContain('분리과세');
    expect(r.article).toContain('제21조 제1항 제27호');
    expect(r.article).toContain('제14조 제3항 제8호');
  });

  it('신고기간(5.1~5.31)은 제70조 제2항 으로 앵커 — 시행일 부칙과 별개', () => {
    const r = rowFor('시행·신고');
    expect(r.detail).toContain('5.1~5.31');
    expect(r.article).toContain('제70조 제2항'); // 신고기간 근거
    expect(r.article).toContain('부칙'); // 시행일 근거
  });
});

describe('FILING_STEPS — 신고 항목 안내', () => {
  it('250만원 공제와 5월 신고 기한을 포함한다', () => {
    const joined = FILING_STEPS.map((s) => `${s.step} ${s.label}`).join(' ');
    expect(joined).toContain('250만원');
    expect(joined).toContain('5.1~5.31');
    expect(joined).toContain('제70조 제2항');
    expect(joined).toContain('지방소득세');
  });
});
