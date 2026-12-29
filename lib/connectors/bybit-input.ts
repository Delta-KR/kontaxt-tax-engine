import { z } from 'zod';
export const BYBIT_MAX_DAYS = 7;
export const BYBIT_MAX_TRADES = 200;
export const BYBIT_MAX_ORDERS = 50;
export const BYBIT_LEDGER_MAX_TRADES = 10_000;
export const DAY_MS = 86_400_000;
export const BYBIT_PAIRS: Readonly<Record<string, { base: string; quote: string }>> = {
  BTCUSDT: { base: 'BTC', quote: 'USDT' }, ETHUSDT: { base: 'ETH', quote: 'USDT' },
  SOLUSDT: { base: 'SOL', quote: 'USDT' }, XRPUSDT: { base: 'XRP', quote: 'USDT' },
};
export const bybitScopeSchema = z.object({
  symbol: z.string().trim().toUpperCase().refine((value) => Object.hasOwn(BYBIT_PAIRS, value)),
  startDate: z.string().date(), endDate: z.string().date(),
});
export type BybitScope = z.infer<typeof bybitScopeSchema>;
export function bybitTimeRange(scope: BybitScope, now = Date.now()) {
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const endTime = Date.parse(`${scope.endDate}T23:59:59.999+09:00`);
  const today = Date.parse(`${new Date(now + 9 * 3_600_000).toISOString().slice(0, 10)}T00:00:00+09:00`);
  if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime) || startTime < today - BYBIT_MAX_DAYS * DAY_MS ||
    endTime < startTime || endTime >= today || endTime >= now - 120_000 || endTime - startTime >= BYBIT_MAX_DAYS * DAY_MS) return null;
  return { startTime, endTime };
}
export const bybitKeySchema = z.string().min(8).max(128).regex(/^[A-Za-z0-9_-]+$/);
export const bybitSecretSchema = z.string().min(16).max(256).regex(/^[A-Za-z0-9_-]+$/);
