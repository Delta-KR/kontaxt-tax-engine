import { describe, expect, it } from 'vitest';
import {
  ALLOWED_EXT,
  ALLOWED_MIME,
  MAX_FILE_BYTES,
  MAX_PREV_ENTRIES,
  previousParsedSchema,
  validateFileList,
} from '../calculate';

function makeFile(name: string, size: number, type: string): File {
  return new File([new Uint8Array(size)], name, { type });
}

describe('validateFileList', () => {
  it('accepts a typical PDF', () => {
    const f = makeFile('upbit.pdf', 1024, 'application/pdf');
    expect(validateFileList([f]).ok).toBe(true);
  });

  it('accepts a CSV with empty MIME (some browsers)', () => {
    const f = makeFile('binance.csv', 1024, '');
    expect(validateFileList([f]).ok).toBe(true);
  });

  it('rejects empty file list', () => {
    expect(validateFileList([]).ok).toBe(false);
  });

  it('rejects single file > 10MB', () => {
    const f = makeFile('big.pdf', MAX_FILE_BYTES + 1, 'application/pdf');
    expect(validateFileList([f]).ok).toBe(false);
  });

  it('rejects aggregate > 50MB', () => {
    const files = Array.from({ length: 6 }, () =>
      makeFile('x.pdf', MAX_FILE_BYTES, 'application/pdf'),
    );
    expect(validateFileList(files).ok).toBe(false);
  });

  it('rejects > 20 files', () => {
    const files = Array.from({ length: 21 }, () =>
      makeFile('x.pdf', 1024, 'application/pdf'),
    );
    expect(validateFileList(files).ok).toBe(false);
  });

  it('rejects executable extension', () => {
    const f = makeFile('malware.exe', 1024, 'application/x-msdownload');
    expect(validateFileList([f]).ok).toBe(false);
  });

  it('rejects misnamed .pdf with explicit wrong MIME', () => {
    // 빈 MIME이 아닌 명시적으로 잘못된 MIME은 거부됨 (extension fallback이 같이 실패해야).
    // 사실상 application/json MIME에 .pdf 확장자면 fallback으로 통과 — defense-in-depth.
    const f = makeFile('fake.json', 1024, 'application/json');
    expect(validateFileList([f]).ok).toBe(false);
  });

  // 기계 판독 코드는 문구에 더하는 값이다: 앱이 크기 초과·받지 않는 형식을 거래소 지정 대상으로 읽지 않게 한다.
  it('adds a machine-readable code to each failure without changing the message', () => {
    const big = validateFileList([makeFile('big.pdf', MAX_FILE_BYTES + 1, 'application/pdf')]);
    expect(big).toEqual({ ok: false, error: '파일이 너무 커요 (big.pdf). 파일당 10MB 이하로 올려주세요.', code: 'file_too_large' });
    const exe = validateFileList([makeFile('malware.exe', 1024, 'application/x-msdownload')]);
    expect(exe).toMatchObject({ ok: false, code: 'unsupported_format' });
    expect(exe.error).toBe('지원하지 않는 파일 형식이에요 (malware.exe). 거래소에서 받은 PDF 또는 CSV 파일로 올려주세요.');
    expect(validateFileList([])).toMatchObject({ code: 'no_files' });
    expect(validateFileList(Array.from({ length: 21 }, () => makeFile('x.pdf', 1024, 'application/pdf')))).toMatchObject({
      code: 'too_many_files',
    });
    expect(validateFileList(Array.from({ length: 6 }, () => makeFile('x.pdf', MAX_FILE_BYTES, 'application/pdf')))).toMatchObject({
      code: 'total_too_large',
    });
    expect(validateFileList([makeFile('upbit.pdf', 1024, 'application/pdf')])).toEqual({ ok: true });
  });
});

// /api/v1/calculate and the app share this gate. Browser-side CSV conversion on
// the web must not widen or narrow it while the app is in store review.
describe('shared upload contract pins', () => {
  it('keeps the accepted extensions and MIME types', () => {
    expect([ALLOWED_EXT.source, ALLOWED_EXT.flags]).toEqual(['\\.(pdf|csv)$', 'i']);
    expect([...ALLOWED_MIME].sort()).toEqual(['', 'application/octet-stream', 'application/pdf', 'application/vnd.ms-excel', 'text/csv']);
  });

  it('keeps today\'s outcomes for spreadsheet names', () => {
    expect(validateFileList([makeFile('trades.xlsx', 1024, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')]))
      .toMatchObject({ ok: false, code: 'unsupported_format' });
    expect(validateFileList([makeFile('trades.xls', 1024, 'application/vnd.ms-excel')])).toEqual({ ok: true });
    expect(validateFileList([makeFile('trades.xlsx', 1024, 'application/octet-stream')])).toEqual({ ok: true });
  });
});

describe('previousParsedSchema', () => {
  function validEntry(id: string) {
    return {
      id,
      date: '2027-01-01T00:00:00+09:00',
      type: 'BUY' as const,
      coin: 'BTC',
      amount: 1,
      pricePerUnit: 100,
      total: 100,
      fee: 0.1,
      exchange: 'Upbit',
      quoteCurrency: 'KRW',
      feeCurrency: 'KRW',
    };
  }

  it('accepts a small valid array', () => {
    const arr = [validEntry('1'), validEntry('2')];
    expect(previousParsedSchema.safeParse(arr).success).toBe(true);
  });

  it('accepts 1000 entries', () => {
    const arr = Array.from({ length: 1000 }, (_, i) => validEntry(String(i)));
    expect(previousParsedSchema.safeParse(arr).success).toBe(true);
  });

  it('rejects > MAX_PREV_ENTRIES', () => {
    const arr = Array.from({ length: MAX_PREV_ENTRIES + 1 }, (_, i) =>
      validEntry(String(i)),
    );
    expect(previousParsedSchema.safeParse(arr).success).toBe(false);
  });

  it('rejects NaN in numeric fields', () => {
    const arr = [{ ...validEntry('1'), amount: Number.NaN }];
    expect(previousParsedSchema.safeParse(arr).success).toBe(false);
  });

  it('rejects malformed date', () => {
    const arr = [{ ...validEntry('1'), date: 'not-a-date' }];
    expect(previousParsedSchema.safeParse(arr).success).toBe(false);
  });

  it('rejects coin with special chars', () => {
    const arr = [{ ...validEntry('1'), coin: "BTC';--" }];
    expect(previousParsedSchema.safeParse(arr).success).toBe(false);
  });

  it('rejects underscore/hyphen 가짜 코인 — import JSON 주입 차단', () => {
    // 실제 티커엔 `_`·`-` 가 없음. 과거 정규식은 허용해 FAKE_COIN·UNKNOWN-123 주입이 통과했다.
    for (const coin of ['FAKE_COIN', 'UNKNOWN-123', 'A_B', 'x-y']) {
      const arr = [{ ...validEntry('1'), coin }];
      expect(previousParsedSchema.safeParse(arr).success).toBe(false);
    }
  });

  it('accepts 영숫자 티커 (1INCH·SHIB 등 정상 코인은 통과)', () => {
    for (const coin of ['1INCH', 'SHIB', 'BTC', 'eth']) {
      const arr = [{ ...validEntry('1'), coin }];
      expect(previousParsedSchema.safeParse(arr).success).toBe(true);
    }
  });

  it('rejects unknown type', () => {
    const arr = [{ ...validEntry('1'), type: 'SWAP' }];
    expect(previousParsedSchema.safeParse(arr).success).toBe(false);
  });
});
