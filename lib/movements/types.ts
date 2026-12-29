import { z } from 'zod';

/** The file's decimal text as written: no sign, separator or exponent, 30 integer and 30 fraction digits at most.
 * Movement records never reach the engine, so amounts and fees are never converted to floats. */
export const MOVEMENT_DECIMAL = /^\d{1,30}(?:\.\d{1,30})?$/;
const decimalText = z.string().max(64).regex(MOVEMENT_DECIMAL);
const code = z.string().regex(/^[A-Z0-9]{1,16}$/);
const sourceText = z.string().min(1).max(256);

/** A deposit or withdrawal row read from a mapped CSV. Kept as CSV only: it never enters the ledger,
 * the calculation, the fingerprint, the receipt or billing counts. Client-safe (zod only). */
export const assetMovementRecordSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  kind: z.enum(['deposit', 'withdrawal']),
  date: z.string().datetime(),
  asset: code,
  amount: decimalText.refine((value) => /[1-9]/.test(value)),
  /** Whether the amount includes the fee is not stated by the file. */
  amountBasis: z.literal('unverified'),
  /** null means the file left the fee empty, not zero. */
  fee: decimalText.nullable(),
  feeCurrency: code.nullable(),
  exchangeId: z.string().min(1).max(100).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  exchange: z.string().min(1).max(32),
  source: z.object({
    kind: z.literal('file'), accountId: sourceText, documentId: sourceText, row: z.number().int().nonnegative(),
    tradeId: sourceText.optional(), orderId: sourceText.optional(),
  }).strict(),
  calculation: z.literal('excluded'),
}).strict().refine((record) => record.fee === null ? record.feeCurrency === null : record.feeCurrency !== null || !/[1-9]/.test(record.fee));
export type AssetMovementRecord = z.infer<typeof assetMovementRecordSchema>;
