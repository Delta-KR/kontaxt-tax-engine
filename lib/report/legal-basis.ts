// 적용 법령·규칙 근거 + 신고 항목 안내.
//
// PDF 신고 자료에 "이 세액이 어떤 법령·규칙으로 산출됐는지"를 조문 단위로 명시한다.
// 의안 제2223414호 국회 의결안 기준 모의 계산. 발급 당시 기준은 보관본에만 사용한다.
import { TAX_CONSTANTS } from "@/lib/engine/constants";

export interface LegalBasisRow {
  item: string; // 항목
  detail: string; // 적용 내용
  article: string; // 근거 조문
}

// 의제취득가액 표기는 확인서·신고 PDF·증빙 README가 함께 쓰는 단일 소스.
// 실체 근거(본법 제37조 제5항)와 시가 산정 근거(시행령 제88조 제2항)를 분리해
// 표시해야 하며, 어느 산출물도 시행령만 단독 인용하면 안 된다.
export function deemedAcquisitionBasis(date: string): LegalBasisRow {
  return {
    item: '시행 전 보유분',
    detail: `의제취득가액 = Max(${date} 시가, 실제취득가액)`,
    article: '소득세법 제37조 제5항 · 시가 산정 시행령 제88조 제2항',
  };
}

export const DEEMED_ACQUISITION_LEGAL_BASIS = deemedAcquisitionBasis(TAX_CONSTANTS.DEEMED_COST_DATE);

const lossBasis: LegalBasisRow = {
  item: '결손금 이월공제',
  detail: '신고·결정·경정된 미공제 잔액을 다음 3년간 발생 순서대로 당해 소득 한도 내에서 공제',
  article: '소득세법 개정안 제46조의3 (의안 제2223414호)',
};
export const LEGAL_BASIS_ROWS: LegalBasisRow[] = [
  {
    item: '과세 구분',
    detail: '가상자산 양도소득 = 기타소득, 분리과세(종합소득 합산 제외)',
    article: '소득세법 제21조 제1항 제27호 · 제14조 제3항 제8호 다목',
  },
  {
    item: '취득가액 산정',
    detail: '거주자 총평균법(이동평균·선입선출 아님)',
    article: '소득세법 시행령 제88조 제1항(제92조 제2항 제4호, 2025-02-28 개정)',
  },
  DEEMED_ACQUISITION_LEGAL_BASIS,
  {
    item: '취득가액 확인 곤란',
    detail: '2029-01-01 이후 취득·법정 확인곤란 사유 충족 시 선택: 같은 종류 전체 총양도가액 × 50% (부대비용 불산입)',
    article: '소득세법 제37조 제6항 · 시행령 제88조 제4항 · 제88조 제5항',
  },
  lossBasis,
  {
    item: '기본공제·세율',
    detail: '(가상자산소득금액 − 250만원) × 20%',
    article: '소득세법 제64조의3 제2항',
  },
  {
    item: '지방소득세',
    detail: '과세표준 × 2% (1천분의 20), 국세와 별도 신고',
    article: '지방세법 제93조',
  },
  {
    item: '시행·신고',
    detail: '의결안 기준 2029-01-01부터, 신고·납부 다음 해 5.1~5.31',
    // 시행일 = 부칙, 신고기간(5.1~5.31) = 제70조 제2항(종합소득세 신고기간) — 각 사실 1:1 앵커.
    article: '소득세법 개정안 부칙 · 소득세법 제70조 제2항',
  },
];

// 신고 항목 안내 — 계산 결과가 신고 시 어느 항목에 대응하는지. 실제 신고서식을 대신
// 작성·제출하는 것이 아니라(세무대리 아님) 대응 항목을 안내한다.
export interface FilingStep {
  step: string; // 연산
  label: string; // 신고 항목명
}

export const FILING_STEPS: FilingStep[] = [
  { step: '양도차익 합계', label: '가상자산 기타소득금액' },
  { step: '(−) 이월결손금', label: '직전 3년의 공제 가능 잔액 (개정안 제46조의3)' },
  { step: '(−) 기본공제', label: '250만원 (소득세법 제64조의3 제2항)' },
  { step: '(=) 과세표준', label: '분리과세 기타소득 과세표준' },
  { step: '(×) 20%', label: '산출세액 · 국세(소득세)' },
  { step: '(×) 2%', label: '개인지방소득세 · 별도 신고(지방세법 제93조)' },
  {
    step: '신고 기한',
    label: '다음 해 5.1~5.31 종합소득세 신고기간(소득세법 제70조 제2항), 국세·지방세 별도',
  },
];

export const LEGACY_BASIS_ROWS = LEGAL_BASIS_ROWS.filter((row) => row !== lossBasis).map((row) => {
  if (row === DEEMED_ACQUISITION_LEGAL_BASIS) return deemedAcquisitionBasis('2026-12-31');
  if (row.item === '시행·신고') return {
    ...row,
    detail: '종전 기준 2027-01-01, 신고·납부 다음 해 5.1~5.31',
    article: '소득세법 제21조 제1항 제27호 부칙 · 제70조 제2항 · 시행령 제88조 부칙',
  };
  return { ...row, detail: row.detail.replace('2029-01-01', '2027-01-01') };
});
export const LEGACY_FILING_STEPS = FILING_STEPS.filter(({ step }) => step !== '(−) 이월결손금');
