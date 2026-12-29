/** Safe on a server and in a browser; never carries source data. */
export class DirectSpotLedgerError extends Error {
  constructor() {
    super('체결 원문에서 금액·수수료를 확인하지 못해 이번 페이지를 가져오지 않았어요.');
    this.name = 'DirectSpotLedgerError';
  }
}
export const fail = (): never => {
  throw new DirectSpotLedgerError();
};
const numeric = /^[+]?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d{1,4}))?$/;

/** Decimal coefficient/scale, without converting source digits through Number. */
function decimalParts(value: string): { digits: string; scale: number } {
  if (value.length > 256) return fail();
  const match = numeric.exec(value);
  if (!match) return fail();
  const fraction = match[2] ?? match[3] ?? '';
  const all = ((match[1] ?? '') + fraction).replace(/^0+/, '');
  if (!all) return { digits: '0', scale: 0 };
  const digits = all.replace(/0+$/, '');
  return {
    digits,
    scale: fraction.length - Number(match[4] ?? 0) - (all.length - digits.length),
  };
}
/** The existing ledger uses Number. Reject decimals that its shortest decimal
 * representation would change, overflow or underflow instead of rounding them. */
export function ledgerDecimal(value: string, positive: boolean): number {
  const source = decimalParts(value),
    number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 1e15 || (positive && number === 0))
    return fail();
  const represented = decimalParts(String(number));
  if (source.digits !== represented.digits || source.scale !== represented.scale) return fail();
  return number;
}
export function fillProduct(price: string, size: string): number {
  const a = decimalParts(price),
    b = decimalParts(size);
  const coefficient = BigInt(a.digits) * BigInt(b.digits);
  return ledgerDecimal(`${coefficient}e${-(a.scale + b.scale)}`, true);
}
/** Application acceptance policy shared with mapped-spot-csv: the reported gross
 * quote may differ from price × quantity by at most half its final displayed
 * decimal place AND 1e-8 of the reported total. This is not a provider rounding
 * guarantee. Preserve the reported quoteQty when both limits pass. */
export function assertGrossConsistent(price: string, amount: string, total: string): void {
  const a = decimalParts(price),
    b = decimalParts(amount),
    c = decimalParts(total);
  const match = numeric.exec(total)!;
  const displayedScale = (match[2] ?? match[3] ?? '').length - Number(match[4] ?? 0);
  const productScale = a.scale + b.scale;
  const scale = Math.max(productScale, c.scale, displayedScale);
  const product = BigInt(a.digits) * BigInt(b.digits) * 10n ** BigInt(scale - productScale);
  const reported = BigInt(c.digits) * 10n ** BigInt(scale - c.scale);
  const difference = product > reported ? product - reported : reported - product;
  if (
    difference * 2n > 10n ** BigInt(scale - displayedScale) ||
    difference * 100_000_000n > reported
  )
    return fail();
}
