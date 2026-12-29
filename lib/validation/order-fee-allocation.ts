import { z } from 'zod';

// Bound exponents before BigInt powers; input length alone does not bound work.
export const orderFeeDecimalSchema = z.string().min(1).max(256)
  .regex(/^\+?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d{1,3})?$/)
  .refine(value => Math.abs(Number(value.split(/[eE]/)[1] ?? 0)) <= 100);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const orderFeeAllocationSchema = z.object({
  version: z.literal('quote-gross-v1'), groupDigest: hash, evidenceDigest: hash,
  totalFee: orderFeeDecimalSchema, currency: z.string().regex(/^[A-Z0-9]{1,16}$/),
  fillCount: z.number().int().min(1).max(100), weight: orderFeeDecimalSchema,
  weightTotal: orderFeeDecimalSchema,
}).strict();
