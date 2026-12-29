// 결과가 어떤 입력과 방식으로 나왔는지 적는 표. 사람이 직접 넣은 값(의제취득가액)을 드러낸다.

export type ReportMethod = 'totalAverage' | 'fifo' | 'avg';

export interface AuditInfoInput {
  year: number;
  method: ReportMethod;
  generatedAt: string; // 표시용(호출자가 포맷)
  userOverrideCoins?: string[]; // 의제취득가액 직접 입력 코인
}

export interface AuditInfoRow {
  label: string;
  value: string;
  emphasize?: boolean; // 수동 입력이 있으면 강조
}

function methodLabel(method: ReportMethod): string {
  switch (method) {
    case 'totalAverage':
      return '거주자 총평균법 (소득세법 시행령 제88조 제1항)';
    case 'fifo':
      return '선입선출법(FIFO) · 참고용';
    case 'avg':
      return '이동평균법 · 참고용';
  }
}

export const INTEGRITY_STATEMENT =
  '입력한 거래를 계산 코드로 다시 계산해 산출. 입력 거래내역 자체의 진위는 검증 대상이 아닙니다.';

export function manualInputLabel(coins: string[] | undefined): string {
  const list = (coins ?? []).filter((c) => c.length > 0);
  if (list.length === 0) return '없음 (시가·취득가액 전부 자동 산출)';
  return `의제취득가액 직접 입력 ${list.length}종: ${list.join(', ')}`;
}

export function buildAuditInfoRows(input: AuditInfoInput): AuditInfoRow[] {
  const hasOverride = (input.userOverrideCoins ?? []).some(
    (c) => c.length > 0,
  );
  return [
    { label: '생성 일시', value: input.generatedAt },
    { label: '신고 대상 연도', value: `${input.year}년 귀속` },
    { label: '적용 방식', value: methodLabel(input.method) },
    { label: '데이터 무결성', value: INTEGRITY_STATEMENT },
    // 환율·시가 데이터 기준은 하단 '데이터 출처' 블록에서 fallback 경고와 함께
    // 상세 표시하므로 여기서 중복 표기하지 않는다.
    {
      label: '사용자 수동 입력',
      value: manualInputLabel(input.userOverrideCoins),
      emphasize: hasOverride,
    },
  ];
}
