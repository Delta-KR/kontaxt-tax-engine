import { z } from 'zod';
import { transactionSourceSchema, validCryptoComSourceContext } from './transaction-source';
import { incomeKindSchema } from './income-kind';
import { MAX_TRANSACTION_ENTRIES } from './transaction-limits';
import { boundedArray } from './bounded-array';

// 파일·장부 입력 캡. PDF·CSV 파싱이 메모리·CPU 무한 소비하는 것을 방어.
export const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10MB per file
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024; // 50MB aggregate
export const MAX_FILES = 20;
export const MAX_PREV_STRING = 5 * 1024 * 1024; // 5MB JSON
export const MAX_PREV_ENTRIES = MAX_TRANSACTION_ENTRIES;

// 일부 브라우저는 `.pdf`에 `application/pdf` 대신 `application/octet-stream` 또는 빈 문자열을 줌.
// extension 체크와 함께 fallback.
export const ALLOWED_MIME = new Set<string>([
  'application/pdf',
  'text/csv',
  'application/vnd.ms-excel',
  'application/octet-stream',
  '',
]);
export const ALLOWED_EXT = /\.(pdf|csv)$/i;

/** 파일 목록 검증 실패의 기계 판독 코드 (@kontaxt/shared UploadFailureCode 의 검증 부분). 응답 errorCode 로 나간다. */
export type FileValidationCode = 'no_files' | 'too_many_files' | 'file_too_large' | 'unsupported_format' | 'total_too_large';

export interface FileValidationResult {
  ok: boolean;
  error?: string;
  /** 실패 이유 코드. 문구(error)는 그대로이며 이 값을 쓰지 않는 호출자(웹 액션)는 지금처럼 동작한다. */
  code?: FileValidationCode;
}

export function validateFileList(
  files: ReadonlyArray<Pick<File, 'name' | 'type' | 'size'>>,
  options?: { allowEmpty?: boolean },
): FileValidationResult {
  if (files.length === 0 && !options?.allowEmpty) {
    return {
      ok: false,
      error: '파일이 첨부되지 않았어요. 거래내역 파일을 선택해주세요.',
      code: 'no_files',
    };
  }
  if (files.length > MAX_FILES) {
    return {
      ok: false,
      error: `파일은 한 번에 ${MAX_FILES}개까지 업로드할 수 있어요. 나눠서 올려주세요.`,
      code: 'too_many_files',
    };
  }
  let totalBytes = 0;
  for (const f of files) {
    if (f.size > MAX_FILE_BYTES) {
      return {
        ok: false,
        error: `파일이 너무 커요 (${f.name}). 파일당 ${MAX_FILE_BYTES / 1024 / 1024}MB 이하로 올려주세요.`,
        code: 'file_too_large',
      };
    }
    if (!ALLOWED_MIME.has(f.type) && !ALLOWED_EXT.test(f.name)) {
      return {
        ok: false,
        error: `지원하지 않는 파일 형식이에요 (${f.name}). 거래소에서 받은 PDF 또는 CSV 파일로 올려주세요.`,
        code: 'unsupported_format',
      };
    }
    totalBytes += f.size;
  }
  if (totalBytes > MAX_TOTAL_BYTES) {
    return {
      ok: false,
      error: `전체 파일 크기가 너무 커요. 합계 ${MAX_TOTAL_BYTES / 1024 / 1024}MB 이하로 나눠서 올려주세요.`,
      code: 'total_too_large',
    };
  }
  return { ok: true };
}

const moneyOrCount = z.number().finite().min(-1e15).max(1e15);
// 실제 거래소 티커는 영숫자만 (BTC·ETH·1INCH·SHIB…). `_`·`-` 허용은 import JSON 으로
// 가짜 코인(FAKE_COIN·UNKNOWN-123)을 주입해 UI 드롭다운·telemetry bucket 을 오염시킬 수
// 있어 제거.
const coinName = z.string().min(1).max(16).regex(/^[A-Za-z0-9]+$/);
const exchangeName = z.string().min(1).max(32);
const currency = z.string().min(1).max(16);
const isoDate = z.string().datetime({ offset: true });

export const parsedTransactionSchema = z.object({
  id: z.string().min(1).max(64),
  date: isoDate,
  type: z.enum(['BUY', 'SELL']),
  coin: coinName,
  amount: moneyOrCount,
  pricePerUnit: moneyOrCount,
  total: moneyOrCount,
  fee: moneyOrCount,
  exchange: exchangeName,
  quoteCurrency: currency,
  feeCurrency: currency,
  isSwap: z.boolean().optional(),
  incomeKind: incomeKindSchema.optional(),
  source: transactionSourceSchema.optional(),
}).refine(validCryptoComSourceContext, { message: 'Invalid Crypto.com source interpretation.' });

export const previousParsedSchema = boundedArray(parsedTransactionSchema, { max: MAX_PREV_ENTRIES });

export type PreviousParsed = z.infer<typeof previousParsedSchema>;
