import { describe, expect, it } from 'vitest';
import { unzipSync, strFromU8, strToU8 } from 'fflate';
import {
  buildUploadManifest,
  buildUploadEvidenceRows,
  buildBundleReadme,
  zipEvidenceBundle,
  bundleFileNames,
  EVIDENCE_BUNDLE_FILENAME,
  ORIGINAL_FILE_NOT_STORED_NOTICE,
  ORIGINAL_FILE_RETENTION_NOTICE,
  originalFileNotice,
  type UploadMeta,
} from '../evidence-bundle';

const UPLOADS: UploadMeta[] = [
  {
    fileName: 'upbit_2029.pdf',
    exchange: 'Upbit',
    txCount: 142,
    uploadedAt: '2029-05-09T20:00:00.000Z', // KST 2029-05-10
  },
  {
    fileName: 'binance.csv',
    exchange: 'Binance',
    txCount: 30,
    uploadedAt: '2029-05-11T01:00:00.000Z',
  },
];

describe('buildUploadManifest', () => {
  it('BOM·헤더·행·KST 날짜·주석을 담는다', () => {
    const m = buildUploadManifest(UPLOADS);
    expect(m.charCodeAt(0)).toBe(0xfeff);
    expect(m).toContain('파일명,거래소,거래 건수,업로드일(KST)');
    expect(m).toContain('upbit_2029.pdf,Upbit,142,2029-05-10');
    expect(m).toContain('binance.csv,Binance,30,2029-05-11');
    expect(m).toContain('# 위 원본 파일은 이 묶음에 들어 있지 않습니다');
  });

  it('파일명 수식 주입을 가드한다', () => {
    const m = buildUploadManifest([
      { fileName: '=cmd|calc', exchange: 'Upbit', txCount: 1, uploadedAt: '2029-01-01T00:00:00.000Z' },
    ]);
    expect(m).toContain("'=cmd|calc");
    expect(m).not.toContain(',=cmd|calc,');
  });

  it('빈 업로드도 헤더+주석은 내되, 가리킬 목록이 없으면 짧은 안내만 쓴다', () => {
    const m = buildUploadManifest([]);
    expect(m).toContain('파일명,거래소');
    expect(m).toContain(`# ${ORIGINAL_FILE_NOT_STORED_NOTICE}`);
    expect(m).not.toContain('위 원본 파일');
    expect(m).not.toContain('이 목록은');
  });

  it('업로드 기록 유무에 따라 안내 문구를 고른다', () => {
    expect(originalFileNotice(0)).toBe('원본 파일은 이 묶음에 들어 있지 않으므로 직접 보관해야 합니다.');
    expect(originalFileNotice(2)).toBe(ORIGINAL_FILE_RETENTION_NOTICE);
  });
});

describe('buildUploadEvidenceRows', () => {
  it('확인서와 매니페스트가 같은 KST 날짜·거래 건수 정규화를 쓴다', () => {
    const rows = buildUploadEvidenceRows([
      {
        fileName: 'upbit.pdf',
        exchange: 'Upbit',
        txCount: 1.6,
        uploadedAt: '2029-05-09T20:00:00.000Z',
      },
    ]);
    expect(rows).toEqual([
      {
        fileName: 'upbit.pdf',
        exchange: 'Upbit',
        txCount: 2,
        uploadedDateKst: '2029-05-10',
      },
    ]);
  });
});

describe('buildBundleReadme', () => {
  const readme = buildBundleReadme({
    year: 2029,
    generatedAt: '2026년 6월 19일',
    uploads: UPLOADS,
  });

  it('대상 연도·포함 파일·체크리스트를 담는다', () => {
    expect(readme).toContain('2029년 귀속');
    expect(readme).toContain('거래원장_전체.csv');
    expect(readme).toContain('세무사 전달 체크리스트');
    expect(readme).toContain('세무대리·세무기장 서비스가 아닙니다');
  });

  it('적용 세법 요약을 LEGAL_BASIS_ROWS 에서 파생(조문 포함)', () => {
    expect(readme).toContain('제88조 제1항'); // 총평균법
    expect(readme).toContain('제37조 제5항'); // 의제취득가액 본법
  });

  it('원본 파일 목록과 첨부 안내를 담는다', () => {
    expect(readme).toContain('upbit_2029.pdf');
    expect(readme).toContain('거래소에서 다시 내려받아 함께 첨부하시기 바랍니다');
  });

  it('감사 정보 블록: 무결성·수동 입력', () => {
    const withOverride = buildBundleReadme({
      year: 2029,
      generatedAt: '2026년 6월 19일',
      uploads: UPLOADS,
      manualOverrideCoins: ['BTC'],
    });
    expect(withOverride).toContain('[ 감사 정보 ]');
    expect(withOverride).toContain('다시 계산해 산출');
    expect(withOverride).toContain('의제취득가액 직접 입력 1종: BTC');

    // 수동 입력 없으면 '없음'
    expect(readme).toContain('사용자 수동 입력: 없음');
  });
});

describe('zipEvidenceBundle', () => {
  const pdf = strToU8('%PDF-1.4 fake');
  const csv = strToU8('﻿거래일,코인\r\n2029-05-10,BTC\r\n');

  it('유효한 ZIP(PK)·4개 엔트리·내용 round-trip', () => {
    const zip = zipEvidenceBundle({
      year: 2029,
      generatedAt: '2026년 6월 19일',
      uploads: UPLOADS,
      pdf,
      csv,
    });
    expect(zip.subarray(0, 2).join(',')).toBe('80,75'); // 'PK'

    const names = bundleFileNames(2029);
    const entries = unzipSync(zip);
    expect(Object.keys(entries).sort()).toEqual(
      [names.readme, names.pdf, names.csv, names.manifest].sort(),
    );
    // PDF·CSV 바이트가 그대로 보존
    expect(strFromU8(entries[names.pdf])).toBe('%PDF-1.4 fake');
    expect(strFromU8(entries[names.csv])).toContain('2029-05-10,BTC');
    // README·매니페스트 텍스트도 들어있음
    expect(strFromU8(entries[names.readme])).toContain('증빙 패키지');
    expect(strFromU8(entries[names.manifest])).toContain('upbit_2029.pdf');
  });

  it('다운로드 파일명 포맷', () => {
    expect(EVIDENCE_BUNDLE_FILENAME(2029)).toBe('증빙패키지_2029.zip');
  });
});
