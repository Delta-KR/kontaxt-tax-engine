import { z } from 'zod';
import { ETHEREUM_ADDRESS, formatTokenAmount, type WalletActivityResult } from './activity';

const UINT256_MAX = (1n << 256n) - 1n;
export const TRANSFER_AMOUNT_MAX_LENGTH = 334;
const optionalAddress = z.string().trim().max(42).refine((value) => value === '' || ETHEREUM_ADDRESS.test(value)).transform((value) => value.toLowerCase()).default('');

// These are user-entered observations, never authenticated exchange records.
const observationSchema = z.object({
  transactionHash: z.string().trim().regex(/^0x[0-9a-fA-F]{64}$/).transform((value) => value.toLowerCase()),
  from: optionalAddress,
  to: optionalAddress,
  amount: z.string().trim().max(TRANSFER_AMOUNT_MAX_LENGTH).refine((value) => value === '' || /^\d+(?:\.\d+)?$/.test(value)).default(''),
  isTransferAmount: z.boolean().default(false),
}).strict();

export type FundingObservation = z.infer<typeof observationSchema>;
export type ReviewField = 'transactionHash' | 'from' | 'to' | 'amount';
export type ComparisonReason = 'not-provided' | 'amount-basis' | 'decimals-missing' | 'precision' | 'range' | 'provider-value';
export interface FieldComparison {
  input: string | null;
  observed: string | null;
  state: 'equal' | 'different' | 'unknown';
  reason?: ComparisonReason;
}
export interface TransferCandidate {
  sourceId: string;
  transactionHash: string;
  logIndex: number;
  rawAmount: string;
  decimals: number | null;
  from: FieldComparison;
  to: FieldComparison;
  amount: FieldComparison;
}
export type TransferReview = { ok: false; errors: Partial<Record<ReviewField, string>> } | {
  ok: true;
  provenance: 'user-entered';
  evidence: 'provider-log';
  ownership: 'unverified';
  observation: FundingObservation;
  candidates: TransferCandidate[];
};

function addressComparison(input: string, observed: string): FieldComparison {
  return input === '' ? { input: null, observed, state: 'unknown', reason: 'not-provided' }
    : { input, observed, state: input === observed.toLowerCase() ? 'equal' : 'different' };
}

function amountComparison(observation: FundingObservation, raw: string, decimals: number | null): FieldComparison {
  const validRaw = /^\d{1,78}$/.test(raw) && BigInt(raw) <= UINT256_MAX;
  const validDecimals = decimals !== null && Number.isInteger(decimals) && decimals >= 0 && decimals <= 255;
  const observed = validRaw && validDecimals ? formatTokenAmount(BigInt(raw).toString(), decimals) : null;
  const unknown = (reason: ComparisonReason): FieldComparison => ({ input: observation.amount || null, observed, state: 'unknown', reason });
  if (observation.amount === '') return unknown('not-provided');
  if (!observation.isTransferAmount) return unknown('amount-basis');
  if (!validDecimals) return unknown('decimals-missing');
  if (!validRaw) return unknown('provider-value');
  const [whole, fraction = ''] = observation.amount.split('.');
  // Do not round, trim excess fractional digits, or apply a fee/tolerance.
  if (fraction.length > decimals) return unknown('precision');
  const inputRaw = BigInt(whole + fraction.padEnd(decimals, '0'));
  if (inputRaw > UINT256_MAX) return unknown('range');
  return { input: observation.amount, observed, state: inputRaw === BigInt(raw) ? 'equal' : 'different' };
}

/** Compare only the already-fetched Ethereum/token snapshot; no ownership or receipt verification. */
export function compareFundingObservation(result: WalletActivityResult, input: unknown): TransferReview {
  const parsed = observationSchema.safeParse(input);
  if (!parsed.success) {
    const errors: Partial<Record<ReviewField, string>> = {};
    for (const issue of parsed.error.issues) {
      const field = issue.path[0];
      if (field === 'transactionHash') errors.transactionHash = '거래 해시는 0x 뒤에 64자리 영문·숫자가 오는 16진수예요.';
      else if (field === 'from' || field === 'to') errors[field] = '주소는 0x 뒤에 40자리 영문·숫자가 오는 16진수예요.';
      else if (field === 'amount') errors.amount = '수량은 부호·쉼표·지수 없이 숫자와 소수점으로 입력해 주세요.';
      else errors.transactionHash = '거래 해시와 선택 입력 항목을 확인해 주세요.';
    }
    return { ok: false, errors };
  }
  const observation = parsed.data;
  return {
    ok: true, provenance: 'user-entered', evidence: 'provider-log', ownership: 'unverified', observation,
    // Do not filter candidates by user-entered addresses/amount or infer deposit/withdrawal direction.
    candidates: result.activities.filter((row) => row.chainId === 1
      && row.token.toLowerCase() === result.scope.token.toLowerCase()
      && row.transactionHash.toLowerCase() === observation.transactionHash).map((row) => ({
      sourceId: row.sourceId, transactionHash: row.transactionHash, logIndex: row.logIndex,
      rawAmount: row.rawAmount, decimals: row.decimals,
      from: addressComparison(observation.from, row.from),
      to: addressComparison(observation.to, row.to),
      amount: amountComparison(observation, row.rawAmount, row.decimals),
    })),
  };
}
