// 신고 PDF·거래원장 CSV·README·원본 파일 목록을 한 ZIP 으로 묶는다. 거래소에서 받은 원본 파일은 넣지 않고
// 목록만 남기며, README 가 원본을 함께 첨부하라고 안내한다.

import { FIRST_TAX_YEAR } from "@/lib/engine/constants";
import { zipSync, strToU8 } from "fflate";
import type { UploadMeta } from "@kontaxt/shared";
import { LEGAL_BASIS_ROWS } from "./legal-basis";
import { textCell, CSV_BOM } from "./transaction-ledger";
import { INTEGRITY_STATEMENT, manualInputLabel } from "./audit-info";

export type { UploadMeta } from "@kontaxt/shared";

export interface BundleMeta {
  year: number;
  generatedAt: string; // 표시용 'YYYY년 M월 D일' 등 (호출자가 포맷)
  uploads: UploadMeta[];
  manualOverrideCoins?: string[]; // 의제취득가액 직접 입력 코인 (감사 정보)
}

const MANIFEST_HEADERS = ["파일명", "거래소", "거래 건수", "업로드일(KST)"];

// 업로드 기록이 있을 때 목록 아래에 붙는 안내. "위 원본 파일", "이 목록"이 가리키는 표가
// 있어야 하므로 기록이 없으면 ORIGINAL_FILE_NOT_STORED_NOTICE 만 쓴다.
export const ORIGINAL_FILE_RETENTION_NOTICE =
  "위 원본 파일은 이 묶음에 들어 있지 않습니다. 세무사 전달·세무조사 대응 시 거래소에서 원본을 다시 내려받아 함께 첨부하시기 바랍니다.";

export const ORIGINAL_FILE_NOT_STORED_NOTICE = "원본 파일은 이 묶음에 들어 있지 않으므로 직접 보관해야 합니다.";

export function originalFileNotice(uploadCount: number): string {
  return uploadCount > 0 ? ORIGINAL_FILE_RETENTION_NOTICE : ORIGINAL_FILE_NOT_STORED_NOTICE;
}

export interface UploadEvidenceRow {
  fileName: string;
  exchange: string;
  txCount: number;
  uploadedDateKst: string;
}

function kstDateStr(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  // KST(+9h) 기준 날짜. UTC 서버·브라우저 어디서 만들어도 동일.
  return new Date(t + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

// 거래 건수 음수·소수 방어와 KST 날짜 변환이 산출물별로 드리프트하지 않게 한다.
export function buildUploadEvidenceRows(
  uploads: UploadMeta[],
): UploadEvidenceRow[] {
  return uploads.map((upload) => ({
    fileName: upload.fileName,
    exchange: upload.exchange,
    txCount: Math.max(0, Math.round(upload.txCount)),
    uploadedDateKst: kstDateStr(upload.uploadedAt),
  }));
}

// 업로드 원본 파일 목록 CSV. 거래원장과 동일한 수식 주입 가드(textCell)·BOM 을 쓴다.
export function buildUploadManifest(uploads: UploadMeta[]): string {
  const lines: string[] = [];
  const rows = buildUploadEvidenceRows(uploads);
  lines.push(MANIFEST_HEADERS.map(textCell).join(","));
  for (const row of rows) {
    lines.push(
      [
        textCell(row.fileName),
        textCell(row.exchange),
        String(row.txCount),
        textCell(row.uploadedDateKst),
      ].join(","),
    );
  }
  lines.push(
    [
      textCell(`# ${originalFileNotice(rows.length)}`),
      ...Array(MANIFEST_HEADERS.length - 1).fill(""),
    ].join(","),
  );
  return CSV_BOM + lines.join("\r\n") + "\r\n";
}

// 세무사 전달용 README. 적용 세법 요약은 LEGAL_BASIS_ROWS 단일 소스에서 파생(드리프트 차단).
export function buildBundleReadme(meta: BundleMeta): string {
  if (meta.year < FIRST_TAX_YEAR)
    return [
      `${meta.year}년 거래손익 정리자료`,
      "세무신고용 자료가 아닙니다. 실제 취득 내역과 수수료를 기준으로 과거 거래 손익을 정리한 참고자료입니다.",
      `생성: ${meta.generatedAt}`,
      "[ 포함 파일 ]",
      `거래손익_정리자료_${meta.year}.pdf: 거래 손익 요약과 계산 기준`,
      `계산명세_전체_${meta.year}.csv: 해당 연도의 전체 매도 계산 명세`,
      "거래원장_전체.csv: 계산 근거가 된 입력 거래 원장",
      "업로드_매니페스트.csv: 사용자가 별도로 보관할 원본 파일 목록",
      "[ 확인 사항 ]",
      "취득 내역이 누락된 거래나 지원하지 않는 거래가 있으면 먼저 보완해야 합니다.",
      "PDF의 계산 기준과 실제 거래소 원본을 함께 확인하십시오. 원본 파일은 이 ZIP에 포함되지 않습니다.",
      "",
    ].join("\r\n");
  const legal = LEGAL_BASIS_ROWS.map(
    (r) => `- ${r.item}: ${r.detail} (${r.article})`,
  ).join("\r\n");
  const sources =
    meta.uploads.length > 0
      ? meta.uploads
          .map((u) => `  · ${u.fileName} (${u.exchange}, ${u.txCount}건)`)
          .join("\r\n")
      : "  · (업로드 파일 정보 없음)";

  return [
    "가상자산 양도소득 증빙 패키지",
    "국회 의결안 제2223414호 기준 모의 계산입니다. 신고 전 공포본과 시행령을 확인하세요.",
    "이월결손금은 사용자가 입력한 신고·결정·경정 잔액을 반영합니다. 신고 내역과 이전 공제액을 확인하세요.",
    `생성: ${meta.generatedAt} · 대상: ${meta.year}년 귀속`,
    `국회 의결안 기준 신고 시작 예정일은 ${meta.year + 1}년 5월 1일입니다. 마감일은 해당 연도 국세청 안내를 확인하세요.`,
    "",
    "[ 포함 파일 ]",
    `1. 양도소득_신고자료_${meta.year}.pdf: 연간 손익 요약·코인별/거래소별 명세·적용 법령 근거·신고 항목 안내·매도 손익 명세`,
    "2. 거래원장_전체.csv: 업로드한 전 기간 거래 원장(거래별 환율·시세 출처 포함)",
    "3. 업로드_매니페스트.csv: 계산 근거가 된 원본 파일 목록",
    `4. 계산명세_전체_${meta.year}.csv: 해당 연도의 전체 매도 손익·취득가액·수수료 명세(첨부된 경우)`,
    "",
    "[ 원본 거래소 파일 ]",
    "세무사 전달·세무조사 대응 시 아래 원본 파일을 거래소에서 다시 내려받아 함께 첨부하시기 바랍니다.",
    sources,
    "",
    "[ 적용 세법 요약 ]",
    legal,
    '자세한 근거 조문은 PDF "적용 법령·규칙 근거" 표를 참고하시기 바랍니다.',
    "",
    "[ 감사 정보 ]",
    `데이터 무결성: ${INTEGRITY_STATEMENT}`,
    `사용자 수동 입력: ${manualInputLabel(meta.manualOverrideCoins)}`,
    "",
    "[ 세무사 전달 체크리스트 ]",
    "[ ] 본 PDF·거래원장 CSV",
    "[ ] 매니페스트의 원본 거래소 파일 첨부",
    "[ ] 누락 거래·해외 거래소 보유분 추가 확인",
    "[ ] 최종 신고 전 자격자(세무사) 검토",
    "",
    "본 자료는 사용자가 넣은 거래내역 기반 자기 신고용 참고자료이며, 이 프로그램은 거래소 원본을 검증하지 않습니다. 세무대리·세무기장 서비스가 아닙니다.",
    "",
  ].join("\r\n");
}

export interface EvidenceBundleInput {
  year: number;
  generatedAt: string;
  uploads: UploadMeta[];
  manualOverrideCoins?: string[];
  pdf: Uint8Array;
  csv: Uint8Array;
  calculationCsv?: Uint8Array;
}

// 번들 내부 파일명. 한글 파일명은 일부 압축 해제 환경에서 깨질 수 있으나, fflate 는
// UTF-8 로 기록하고 macOS/Windows 기본 도구는 정상 처리한다.
export function bundleFileNames(year: number) {
  return {
    pdf:
      year < FIRST_TAX_YEAR
        ? `거래손익_정리자료_${year}.pdf`
        : `양도소득_신고자료_${year}.pdf`,
    csv: "거래원장_전체.csv",
    manifest: "업로드_매니페스트.csv",
    readme: "README.txt",
  } as const;
}

export function zipEvidenceBundle(input: EvidenceBundleInput): Uint8Array {
  const names = bundleFileNames(input.year);
  const readme = buildBundleReadme({
    year: input.year,
    generatedAt: input.generatedAt,
    uploads: input.uploads,
    manualOverrideCoins: input.manualOverrideCoins,
  });
  const manifest = buildUploadManifest(input.uploads);
  return zipSync({
    [names.readme]: strToU8(readme),
    [names.pdf]: input.pdf,
    [names.csv]: input.csv,
    ...(input.calculationCsv
      ? { [`계산명세_전체_${input.year}.csv`]: input.calculationCsv }
      : {}),
    [names.manifest]: strToU8(manifest),
  });
}

export const EVIDENCE_BUNDLE_FILENAME = (year: number) =>
  year < FIRST_TAX_YEAR
    ? `거래손익_정리자료_${year}.zip`
    : `증빙패키지_${year}.zip`;
