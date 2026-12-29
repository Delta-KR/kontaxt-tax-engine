import { z } from 'zod';
import { orderFeeAllocationSchema } from './order-fee-allocation';

const identifier = z.string().trim().min(1).max(256);

/** Shape/context only; native proof is reviewed separately before import. */
export function validCryptoComSourceContext(tx: {
  exchange: string; quoteCurrency?: string; feeCurrency?: string; originalCurrency?: string;
  source?: { kind: string; market?: string; cryptoCom?: {
    quoteCurrencyKind?: 'usd-bundle'; feeCurrencyKind?: 'usd-bundle';
  } };
}): boolean {
  const detail = tx.source?.cryptoCom;
  if (!detail) return true;
  const quote = tx.quoteCurrency ?? tx.originalCurrency;
  return tx.exchange === 'Crypto.com Exchange' && tx.source?.kind === 'api' &&
    tx.source.market?.split('/').length === 2 && tx.source.market.split('/')[1] === quote &&
    (detail.quoteCurrencyKind === 'usd-bundle') === (quote === 'USD') &&
    (tx.feeCurrency === undefined || (detail.feeCurrencyKind === 'usd-bundle') === (tx.feeCurrency === 'USD'));
}

// Optional for legacy sessions. This validates shape, not exchange authenticity;
// checkout must use the server's stored calculation, not a client-provided count.
export const transactionSourceSchema = z.object({
  kind: z.enum(['file', 'api', 'manual']),
  accountId: identifier.optional(),
  market: z.string().trim().min(1).max(64).optional(),
  tradeId: identifier.optional(),
  orderId: identifier.optional(),
  documentId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  row: z.number().int().min(0).max(10_000_000).optional(),
  orderFeeAllocation: orderFeeAllocationSchema.optional(),
  cryptoCom: z.object({
    timestampKind: z.enum(['execution', 'record-creation']),
    feeCredits: z.string().max(256).regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/)
      .refine(value => value.startsWith('-') || !/[1-9]/.test(value.split(/[eE]/)[0])).optional(),
    quoteCurrencyKind: z.literal('usd-bundle').optional(),
    feeCurrencyKind: z.literal('usd-bundle').optional(),
  }).strict().optional(),
});
