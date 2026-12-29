import { z } from 'zod';

export const OKX_MAX_DAYS = 7;
export const OKX_LOOKBACK_DAYS = 30;
export const OKX_MIN_AGE_MS = 72 * 3_600_000;
export const OKX_MAX_TRADES = 200;
export const OKX_MAX_ORDERS = 50;
export const OKX_LEDGER_MAX_TRADES = 10_000;
export const OKX_PAIRS = { 'BTC-USDT': { base: 'BTC', quote: 'USDT' } } as const;
const DAY_MS = 86_400_000;
export const okxScopeSchema = z.object({
  symbol: z.literal('BTC-USDT'), startDate: z.string().date(), endDate: z.string().date(),
});
export type OkxScope = z.infer<typeof okxScopeSchema>;
export type OkxResultScope = OkxScope & {
  timeBasis: 'record-generated'; fillStart: number | null; fillEnd: number | null; outOfRangeFillCount: number;
};
/** begin/end filter OKX record-generation ts, not the execution fillTime. */
export function okxTimeRange(scope: OkxScope, now = Date.now()) {
  if (!okxScopeSchema.safeParse(scope).success || !Number.isSafeInteger(now)) return null;
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const endTime = Date.parse(`${scope.endDate}T23:59:59.999+09:00`);
  const today = Date.parse(`${new Date(now + 9 * 3_600_000).toISOString().slice(0, 10)}T00:00:00+09:00`);
  if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime) || startTime < today - OKX_LOOKBACK_DAYS * DAY_MS ||
    endTime < startTime || endTime >= today || endTime > now - OKX_MIN_AGE_MS || endTime - startTime >= OKX_MAX_DAYS * DAY_MS) return null;
  return { startTime, endTime };
}
export const okxKeySchema = z.string().min(8).max(128).regex(/^[A-Za-z0-9_-]+$/);
export const okxSecretSchema = z.string().min(16).max(256).regex(/^[A-Za-z0-9_-]+$/);
export const okxPassphraseSchema = z.string().min(8).max(32).regex(/^[\x21-\x7e]+$/);
