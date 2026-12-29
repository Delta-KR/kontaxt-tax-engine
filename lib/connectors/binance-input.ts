import { z } from 'zod';

export const BINANCE_MAX_DAYS = 31;
export const BINANCE_MAX_TRADES = 10_000;
export const DAY_MS = 86_400_000;

// No credentials belong in this shared range contract or in a saved session.
export const binanceScopeSchema = z.object({
  symbol: z.string().trim().toUpperCase().min(2).max(32).regex(/^[A-Z0-9]+$/),
  startDate: z.string().date(),
  endDate: z.string().date(),
});
export type BinanceScope = z.infer<typeof binanceScopeSchema>;

/** Inclusive calendar dates in Korea; clamp today's end to the request instant. */
export function binanceTimeRange(scope: BinanceScope, now = Date.now()) {
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const calendarEnd = Date.parse(`${scope.endDate}T23:59:59.999+09:00`);
  if (
    !Number.isSafeInteger(startTime) || !Number.isSafeInteger(calendarEnd) ||
    startTime < Date.parse('2017-07-13T00:00:00Z') || calendarEnd < startTime ||
    calendarEnd - startTime >= BINANCE_MAX_DAYS * DAY_MS || startTime > now ||
    scope.endDate > new Date(now + 9 * 3_600_000).toISOString().slice(0, 10)
  ) return null;
  return { startTime, endTime: Math.min(calendarEnd, now) };
}
