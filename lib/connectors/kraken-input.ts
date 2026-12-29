import { z } from 'zod';
import { KRAKEN_PAIRS, KRAKEN_PAIR_ROWS } from '@/lib/parsers/kraken-pairs';

export const KRAKEN_MAX_DAYS = 31;
export const KRAKEN_MAX_TRADES = 500;
export const KRAKEN_LEDGER_MAX_TRADES = 10_000;
export const DAY_MS = 86_400_000;
export const krakenScopeSchema = z.object({
  symbol: z.string().trim().toUpperCase().min(2).max(32).regex(/^[A-Z0-9/]+$/)
    .refine((value) => KRAKEN_PAIRS.has(value)),
  startDate: z.string().date(), endDate: z.string().date(),
});
export type KrakenScope = z.infer<typeof krakenScopeSchema>;
export function krakenPair(symbol: string) {
  const row = KRAKEN_PAIR_ROWS.find((aliases) => aliases.some((alias) => alias === symbol));
  const assets = KRAKEN_PAIRS.get(symbol);
  return row && assets ? { id: row[0], altname: row[1], wsname: row[2], ...assets } : null;
}
export function krakenTimeRange(scope: KrakenScope, now = Date.now()) {
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const calendarEnd = Date.parse(`${scope.endDate}T23:59:59.999+09:00`);
  if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(calendarEnd) ||
    startTime < Date.parse('2013-09-10T00:00:00+09:00') || calendarEnd < startTime ||
    calendarEnd - startTime >= KRAKEN_MAX_DAYS * DAY_MS || startTime > now ||
    scope.endDate > new Date(now + 9 * 3_600_000).toISOString().slice(0, 10)) return null;
  return { startTime, endTime: Math.min(calendarEnd, now) };
}
// Kraken secrets are canonical padded base64, unlike Binance's alphanumeric keys.
export const krakenKeySchema = z.string().min(16).max(256).regex(/^[A-Za-z0-9+/]+={0,2}$/);
export const krakenSecretSchema = z.string().min(24).max(256)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
