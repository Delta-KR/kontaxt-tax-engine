import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { OrderFeeAllocationProof } from '@kontaxt/shared';
import { orderFeeAllocationSchema, orderFeeDecimalSchema } from '@/lib/validation/order-fee-allocation';
import { ParseError } from '@/lib/parsers/parser.interface';
import { FIAT_LIKE_QUOTES, type ParsedTransaction } from './types';
import type { ExchangeRateProvider } from './exchange-rate';

// No provider/authenticity assertion: these hashes only bind the stored policy,
// scope and economic group. The server's fresh-response receipt is separate.
type Fraction = { n: bigint; d: bigint };
const ZERO: Fraction = { n: 0n, d: 1n };
const MAX_BITS = 8192;
const MAX_VALUE = 1e15;
function fail(): never {
  throw new ParseError('주문 수수료를 배분한 체결 내역이 서로 맞지 않아요. 일부 체결이 빠졌거나 원본이 바뀌었는지 확인한 뒤 주문 전체를 다시 조회해 주세요. 기존 내역은 유지돼요.', undefined, 'order_fee_mismatch');
}
function gcd(a: bigint, b: bigint): bigint { while (b) [a, b] = [b, a % b]; return a; }
function fraction(n: bigint, d: bigint): Fraction {
  if (n < 0n || d <= 0n || n.toString(2).length > MAX_BITS || d.toString(2).length > MAX_BITS) return fail();
  const divisor = gcd(n, d); return { n: n / divisor, d: d / divisor };
}
function add(a: Fraction, b: Fraction): Fraction {
  const common = gcd(a.d, b.d);
  return fraction(a.n * (b.d / common) + b.n * (a.d / common), a.d * (b.d / common));
}
function multiply(a: Fraction, b: Fraction): Fraction {
  const g1 = gcd(a.n, b.d), g2 = gcd(b.n, a.d);
  return fraction((a.n / g1) * (b.n / g2), (a.d / g2) * (b.d / g1));
}
function divide(a: Fraction, b: Fraction): Fraction {
  if (b.n === 0n) return fail(); return multiply(a, { n: b.d, d: b.n });
}
function equal(a: Fraction, b: Fraction): boolean { return a.n === b.n && a.d === b.d; }
function decimal(value: string, positive = false): Fraction {
  if (!orderFeeDecimalSchema.safeParse(value).success) return fail();
  const [mantissa, power = '0'] = value.replace(/^\+/, '').split(/[eE]/);
  const [whole, tail = ''] = mantissa.split('.');
  const exponent = Number(power) - tail.length;
  const coefficient = BigInt(whole + tail);
  const result = exponent >= 0 ? fraction(coefficient * 10n ** BigInt(exponent), 1n)
    : fraction(coefficient, 10n ** BigInt(-exponent));
  if ((positive && result.n === 0n) || result.n > BigInt(MAX_VALUE) * result.d) return fail();
  return result;
}
// Correctly rounded binary64 projection of a positive exact rational. Never use
// this approximation for group weights or KRW rounding. Ties are round-to-even.
function asNumber(value: Fraction): number {
  if (value.n === 0n) return 0;
  let exponent = value.n.toString(2).length - value.d.toString(2).length;
  if (exponent >= 0 ? value.n < (value.d << BigInt(exponent)) : (value.n << BigInt(-exponent)) < value.d) exponent--;
  if (exponent > 1023 || exponent < -1075) return fail();
  const shift = exponent < -1022 ? 1074 : 52 - exponent;
  const n = shift >= 0 ? value.n << BigInt(shift) : value.n;
  const d = shift >= 0 ? value.d : value.d << BigInt(-shift);
  let q = n / d;
  const remainder = n % d;
  if (2n * remainder > d || (2n * remainder === d && q % 2n === 1n)) q++;
  const result = Number(q) * 2 ** (-shift);
  if (!Number.isFinite(result) || result <= 0 || result > MAX_VALUE) return fail();
  return result;
}
function decimalText(value: Fraction): string {
  // Sums of decimal weights have finite decimal representations.
  let n = value.n, d = value.d, twos = 0, fives = 0;
  while (d % 2n === 0n) { d /= 2n; twos++; }
  while (d % 5n === 0n) { d /= 5n; fives++; }
  if (d !== 1n) return fail();
  const scale = Math.max(twos, fives);
  n *= 2n ** BigInt(scale - twos) * 5n ** BigInt(scale - fives);
  const digits = n.toString().padStart(scale + 1, '0');
  const text = scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}`.replace(/0+$/, '').replace(/\.$/, '') : digits;
  if (!orderFeeDecimalSchema.safeParse(text).success) return fail();
  return text;
}
export function orderFeeAllocationKey(proof: OrderFeeAllocationProof): string {
  return JSON.stringify([proof.version, proof.groupDigest, proof.evidenceDigest, proof.totalFee,
    proof.currency, proof.fillCount, proof.weight, proof.weightTotal]);
}
export function orderFeeAllocationGroupKey(proof: OrderFeeAllocationProof): string {
  return JSON.stringify([proof.version, proof.groupDigest, proof.evidenceDigest, proof.totalFee,
    proof.currency, proof.fillCount, proof.weightTotal]);
}
function scope(tx: ParsedTransaction): string | undefined {
  const source = tx.source;
  return source?.orderId && source.accountId && source.market ? JSON.stringify([
    tx.exchange.toLowerCase(), source.accountId, source.market, source.orderId,
  ]) : undefined;
}
function nativeIdentity(tx: ParsedTransaction): string | undefined {
  const source = tx.source;
  return source?.tradeId && source.accountId && source.market ? JSON.stringify([
    tx.exchange.toLowerCase(), source.accountId, source.market, source.tradeId,
  ]) : undefined;
}
function proofOf(tx: ParsedTransaction): OrderFeeAllocationProof | undefined {
  if (tx.source?.orderFeeAllocation === undefined) return undefined;
  const parsed = orderFeeAllocationSchema.safeParse(tx.source.orderFeeAllocation);
  if (!parsed.success) return fail();
  const proof = parsed.data, source = tx.source;
  if (!['upbit', 'bithumb'].includes(tx.exchange.toLowerCase()) || source.kind !== 'api' ||
      !/^credential:[a-f0-9]{64}$/.test(source.accountId ?? '') ||
      !/^[A-Za-z0-9_-]{1,256}$/.test(source.orderId ?? '') || !/^[A-Za-z0-9_-]{1,256}$/.test(source.tradeId ?? '') ||
      !/^[A-Z0-9]{1,16}$/.test(tx.coin) || !/^[A-Z0-9]{1,16}$/.test(tx.quoteCurrency) ||
      source.market !== `${tx.coin}/${tx.quoteCurrency}` || tx.coin === tx.quoteCurrency ||
      proof.currency !== tx.quoteCurrency || tx.feeCurrency !== proof.currency ||
      Boolean(tx.isSwap) !== !FIAT_LIKE_QUOTES.includes(tx.quoteCurrency) || tx.incomeKind !== undefined ||
      !['BUY', 'SELL'].includes(tx.type) || !(tx.date instanceof Date) || !Number.isSafeInteger(tx.date.getTime()) ||
      tx.date.getUTCFullYear() < 2009 || tx.date.getUTCFullYear() > 9999 ||
      ![tx.amount, tx.pricePerUnit, tx.total].every(n => Number.isFinite(n) && n > 0 && n <= MAX_VALUE) ||
      !Number.isFinite(tx.fee) || tx.fee < 0 || tx.fee > MAX_VALUE) return fail();
  const weight = decimal(proof.weight, true), total = decimal(proof.weightTotal, true);
  if (weight.n * total.d > total.n * weight.d || asNumber(weight) !== tx.total) return fail();
  const share = divide(multiply(decimal(proof.totalFee), weight), total);
  if (asNumber(share) !== tx.fee) return fail();
  return proof;
}
function compare(a: ParsedTransaction, b: ParsedTransaction): number {
  const difference = a.date.getTime() - b.date.getTime();
  if (difference) return difference;
  const x = a.source!.tradeId!, y = b.source!.tradeId!;
  return x < y ? -1 : x > y ? 1 : 0;
}
function digest(rows: readonly ParsedTransaction[], proof: OrderFeeAllocationProof): string {
  const first = rows[0];
  const payload = ['kontaxt:order-fee-allocation:quote-gross-v1', scope(first),
    [proof.version, proof.evidenceDigest, proof.totalFee, proof.currency, proof.fillCount, proof.weightTotal],
    [...rows].sort(compare).map(tx => [tx.source!.tradeId, tx.date.toISOString(), tx.type, tx.coin,
      tx.amount, tx.pricePerUnit, tx.total, tx.source!.orderFeeAllocation!.weight])];
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(payload))));
}
/** Before dedupe: identical complete reimports are allowed, but changed group
 * evidence may never be erased by value-based duplicate detection. */
export function assertOrderFeeAllocationCompatibility(rows: readonly ParsedTransaction[]): void {
  const headers = new Map<string, string>(), identities = new Map<string, string | undefined>();
  for (const row of rows) {
    const proof = proofOf(row), key = scope(row);
    if (proof) {
      if (!key) return fail();
      const previous = headers.get(key), current = orderFeeAllocationGroupKey(proof);
      if (previous !== undefined && previous !== current) return fail();
      headers.set(key, current);
    }
    const identity = nativeIdentity(row);
    if (identity) {
      const current = proof ? orderFeeAllocationKey(proof) : undefined;
      if (identities.has(identity) && identities.get(identity) !== current &&
          (identities.get(identity) !== undefined || current !== undefined)) return fail();
      identities.set(identity, current);
    }
  }
  for (const row of rows) {
    const key = scope(row);
    if (key && headers.has(key) && !row.source?.orderFeeAllocation) return fail();
  }
}
function groups(rows: readonly ParsedTransaction[]): ParsedTransaction[][] {
  assertOrderFeeAllocationCompatibility(rows);
  const grouped = new Map<string, ParsedTransaction[]>();
  for (const row of rows) if (row.source?.orderFeeAllocation) {
    const key = scope(row)!; const group = grouped.get(key) ?? []; group.push(row); grouped.set(key, group);
  }
  for (const group of grouped.values()) {
    const first = group[0], proof = first.source!.orderFeeAllocation!;
    if (group.length !== proof.fillCount || new Set(group.map(row => row.source!.tradeId)).size !== group.length ||
        group.some(row => row.type !== first.type || row.coin !== first.coin || row.quoteCurrency !== first.quoteCurrency ||
          Boolean(row.isSwap) !== Boolean(first.isSwap) || row.incomeKind !== first.incomeKind)) return fail();
    const totalWeight = group.reduce((sum, row) => add(sum, decimal(row.source!.orderFeeAllocation!.weight, true)), ZERO);
    if (!equal(totalWeight, decimal(proof.weightTotal, true)) || digest(group, proof) !== proof.groupDigest) return fail();
  }
  return [...grouped.values()];
}
/** Call after dedupe and before any FX access; normalize also protects direct callers. */
export function validateOrderFeeAllocationGroups(rows: readonly ParsedTransaction[]): void { groups(rows); }

/** Preserve input order. Numeric fee is an explicitly derived approximation;
 * normalization instead uses the exact rational source fields in the proof. */
export function applyOrderFeeAllocation(rows: ParsedTransaction[], input: {
  totalFee: string; currency: string; evidenceDigest: string; weights: string[];
}): ParsedTransaction[] {
  if (rows.length < 1 || rows.length > 100 || rows.length !== input.weights.length ||
      rows.some(row => row.source?.orderFeeAllocation !== undefined)) return fail();
  const totalFee = decimal(input.totalFee);
  const weights = input.weights.map(weight => decimal(weight, true));
  const weightTotal = decimalText(weights.reduce(add, ZERO));
  const common = { version: 'quote-gross-v1' as const, groupDigest: '0'.repeat(64), evidenceDigest: input.evidenceDigest,
    totalFee: input.totalFee, currency: input.currency, fillCount: rows.length, weightTotal };
  const result = rows.map((row, index) => ({ ...row, fee: asNumber(divide(multiply(totalFee, weights[index]), decimal(weightTotal, true))),
    feeCurrency: input.currency, source: { ...row.source!, orderFeeAllocation: { ...common, weight: input.weights[index] } } }));
  for (const row of result) proofOf(row);
  if (new Set(result.map(scope)).size !== 1) return fail();
  const groupDigest = digest(result, result[0].source.orderFeeAllocation);
  for (const row of result) row.source.orderFeeAllocation.groupDigest = groupDigest;
  validateOrderFeeAllocationGroups(result);
  return result;
}

/** Whole-group conversion precedes year filtering. Each fill uses its own fee
 * date's FX rate. Largest remainders preserve round(sum(exact converted fee)). */
export async function normalizeOrderFeeAllocations(rows: readonly ParsedTransaction[], rates: ExchangeRateProvider): Promise<Map<ParsedTransaction, number>> {
  const result = new Map<ParsedTransaction, number>();
  for (const group of groups(rows)) {
    const proof = group[0].source!.orderFeeAllocation!;
    const fee = decimal(proof.totalFee), total = decimal(proof.weightTotal, true);
    const converted: { row: ParsedTransaction; value: Fraction; floor: bigint; remainder: Fraction }[] = [];
    let sum = ZERO;
    for (const row of group) {
      const share = divide(multiply(fee, decimal(row.source!.orderFeeAllocation!.weight, true)), total);
      const rate = share.n === 0n ? 1 : (await rates.getRateWithMeta(row.date, proof.currency, 'KRW')).rate;
      if (!Number.isFinite(rate) || rate <= 0 || rate > MAX_VALUE) return fail();
      const value = multiply(share, decimal(String(rate), true));
      if (value.n > BigInt(MAX_VALUE) * value.d) return fail();
      const floor = value.n / value.d;
      sum = add(sum, value);
      converted.push({ row, value, floor, remainder: fraction(value.n % value.d, value.d) });
    }
    const roundedTotal = (2n * sum.n + sum.d) / (2n * sum.d);
    if (roundedTotal > BigInt(Number.MAX_SAFE_INTEGER)) return fail();
    let remainder = roundedTotal - converted.reduce((acc, row) => acc + row.floor, 0n);
    if (remainder < 0n || remainder > BigInt(converted.length)) return fail();
    converted.sort((a, b) => {
      const difference = a.remainder.n * b.remainder.d - b.remainder.n * a.remainder.d;
      return difference > 0n ? -1 : difference < 0n ? 1 : compare(a.row, b.row);
    });
    for (const row of converted) {
      const extra = remainder > 0n ? 1n : 0n; remainder -= extra;
      result.set(row.row, Number(row.floor + extra));
    }
  }
  return result;
}
