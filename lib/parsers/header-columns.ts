import Papa from 'papaparse';

/**
 * CSV 헤더 컬럼 매칭.
 *
 * 파서들은 Papa.parse 를 header:true 로 쓴다. 즉 셀은 위치가 아니라 '컬럼 이름' 으로
 * 매핑된다. 그래서 파서가 읽지 않는 컬럼이 몇 개 더 붙어 있어도 계산에 쓰이는 값은
 * 달라지지 않는다. 반대로 파서가 읽는 컬럼이 하나라도 없으면 undefined 가 흘러들어
 * 세액이 틀어진다.
 *
 * 따라서 판별 기준은 '헤더 한 줄이 통째로 같은가' 가 아니라 '읽어야 할 컬럼이 이름으로
 * 전부 있는가' 다. 전자는 여행규칙(Travel Rule) 메타데이터처럼 거래소가 덧붙인 컬럼
 * 하나 때문에 정상 파일을 막아버린다.
 */

/** 헤더 첫 줄을 컬럼명 배열로. BOM·CR·따옴표·앞뒤 공백을 정규화한다. */
export function splitHeaderColumns(headerLine: string): string[] {
  const line = headerLine.replace(/^﻿/, '').replace(/\r$/, '');
  if (line.trim().length === 0) return [];
  const rows = Papa.parse<string[]>(line, { header: false }).data;
  return (rows[0] ?? []).map((cell) => (cell ?? '').trim());
}

export type HeaderMatch =
  | { ok: true; columns: string[] }
  | { ok: false; reason: 'missing'; columns: string[]; found: string[] }
  | { ok: false; reason: 'duplicate'; columns: string[]; found: string[] };

/**
 * 필수 컬럼이 이름으로 모두 있는지 본다. 순서는 보지 않고, 모르는 추가 컬럼은 통과시킨다.
 *
 * 중복은 거부한다: Papa 는 같은 이름이 두 번 나오면 뒤엣것을 'Amount_1' 로 바꾸고
 * 앞엣것만 원래 이름으로 남긴다. 그러면 파서는 둘 중 앞의 셀을 조용히 읽는데, 그게
 * 사용자가 기대한 컬럼이라는 보장이 없다. 어느 쪽이 맞는지 정할 수 없으면 멈추는 게
 * 틀린 세액을 내놓는 것보다 낫다.
 */
export function matchRequiredColumns(
  headerLine: string,
  required: readonly string[],
): HeaderMatch {
  const found = splitHeaderColumns(headerLine);
  const counts = new Map<string, number>();
  for (const col of found) counts.set(col, (counts.get(col) ?? 0) + 1);

  const missing = required.filter((col) => !counts.has(col));
  if (missing.length > 0) {
    return { ok: false, reason: 'missing', columns: missing, found };
  }

  const duplicated = required.filter((col) => (counts.get(col) ?? 0) > 1);
  if (duplicated.length > 0) {
    return { ok: false, reason: 'duplicate', columns: duplicated, found };
  }

  return { ok: true, columns: found };
}

export function hasRequiredColumns(
  headerLine: string,
  required: readonly string[],
): boolean {
  return matchRequiredColumns(headerLine, required).ok;
}

/** 컬럼 목록 미리보기. 헤더가 길어도 에러 메시지가 감당할 길이로 자른다. */
function previewColumns(found: string[], limit = 6): string {
  if (found.length === 0) return '없음';
  const head = found.slice(0, limit).join(', ');
  return found.length > limit ? `${head} 외 ${found.length - limit}개` : head;
}

/**
 * 헤더 불일치 사유를 사용자 문장으로. 어떤 컬럼이 문제인지, 파일에서 무엇을 읽었는지,
 * 어디서 받은 파일이어야 하는지 세 가지를 함께 준다.
 */
export function headerMismatchMessage(
  guide: string,
  match: Extract<HeaderMatch, { ok: false }>,
): string {
  if (match.reason === 'duplicate') {
    return `파일 첫 줄에 ${match.columns.join(', ')} 컬럼이 두 번 이상 나와요. 어느 쪽이 실제 값인지 정할 수 없어서 계산을 멈췄어요. 읽어낸 컬럼 ${match.found.length}개: ${previewColumns(match.found)}. ${guide}`;
  }
  return `${guide} 파일 첫 줄에서 ${match.columns.join(', ')} 컬럼을 찾지 못했어요. 읽어낸 컬럼 ${match.found.length}개: ${previewColumns(match.found)}.`;
}
