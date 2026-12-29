export const FIRST_REPORT_YEAR = 2020;
export const TAX_START_DATE = '2029-01-01';
export const FIRST_TAX_YEAR = Number(TAX_START_DATE.slice(0, 4));

// 의안 2223414 제46조의3. 신고·결정·경정 등으로 확인한 연초 미공제 잔액만 입력한다.
// 거래내역의 음수 손익은 신고 여부나 이미 공제한 금액을 입증하지 않는다.
export type ConfirmedLoss = { year: number; amountKRW: number };
export const LOSS_YEARS = 3;

export function parseConfirmedLosses(raw: unknown, year: number): ConfirmedLoss[] | null {
  if (raw === undefined) return [];
  if (!Number.isSafeInteger(year) || !Array.isArray(raw) || raw.length > LOSS_YEARS) return null;
  const entries: ConfirmedLoss[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Object.keys(item).length !== 2) return null;
    const { year: origin, amountKRW } = item;
    if (!Number.isSafeInteger(origin) || origin < FIRST_TAX_YEAR || origin >= year ||
        year - origin > LOSS_YEARS || entries.some(entry => entry.year === origin) ||
        !Number.isSafeInteger(amountKRW) || amountKRW <= 0) return null;
    entries.push({ year: origin, amountKRW });
  }
  return entries.sort((a, b) => a.year - b.year);
}

const KST_OFFSET = 9 * 60 * 60 * 1000;

export function currentKstYear(now = Date.now()): number {
  return new Date(now + KST_OFFSET).getUTCFullYear();
}

// 과세 전에도 첫해 결손금의 만료까지 모의계산한다.
// 모듈이 연말을 넘겨도 매 요청마다 새 연도를 사용한다.
export function latestSupportedYear(currentYear = currentKstYear()): number {
  return Math.max(FIRST_TAX_YEAR, currentYear) + LOSS_YEARS;
}

export function supportedTaxYears(currentYear = currentKstYear()): readonly number[] {
  return Array.from({ length: latestSupportedYear(currentYear) - FIRST_TAX_YEAR + 1 },
    (_, i) => FIRST_TAX_YEAR + i);
}

export function isSupportedTaxYear(
  year: number | null | undefined,
  supported?: readonly number[],
): year is number {
  return typeof year === 'number' && Number.isInteger(year) &&
    (supported ? supported.includes(year) : year >= FIRST_TAX_YEAR && year <= latestSupportedYear());
}

// 자료 형식은 계산 연도까지 지원한다.
export function isReportYear(year: unknown): year is number {
  return typeof year === 'number' && Number.isInteger(year) &&
    year >= FIRST_REPORT_YEAR && year <= latestSupportedYear();
}

export function isOpenReportYear(year: number, currentYear = currentKstYear()): boolean {
  return Number.isInteger(year) && year >= FIRST_REPORT_YEAR && year <= currentYear;
}

export function lossOriginYears(year: number): number[] {
  if (!isSupportedTaxYear(year)) return [];
  const start = Math.max(FIRST_TAX_YEAR, year - LOSS_YEARS);
  return Array.from({ length: year - start }, (_, i) => start + i);
}

// 긴 타이머가 플랫폼 한도를 넘지 않도록 하루 단위로 다시 예약한다.
export function watchKstYear(onYear: (year: number) => void) {
  let timer: ReturnType<typeof setTimeout>;
  function refresh() {
    clearTimeout(timer);
    const now = Date.now();
    const year = currentKstYear(now);
    onYear(year);
    const next = Date.UTC(year + 1, 0, 1) - KST_OFFSET;
    timer = setTimeout(refresh, Math.min(next - now, 86_400_000));
  }
  refresh();
  return { refresh, stop: () => clearTimeout(timer) };
}

export function openingLossesFromFields(year: number, fields: Record<number, string>) {
  const entries: ConfirmedLoss[] = [];
  for (const origin of lossOriginYears(year)) {
    const text = fields[origin];
    if (text === undefined || text === '') continue;
    if (!/^\d+$/.test(text)) return null;
    entries.push({ year: origin, amountKRW: Number(text) });
  }
  return parseConfirmedLosses(entries, year);
}
