import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { boundedArray } from '../bounded-array';
import { reportRequestSchema, taxResultSchema } from '../report';

const point = z.object({ x: z.number(), label: z.string().transform((value) => value.trim()) });

describe('boundedArray', () => {
  it('returns each element through the element schema', () => {
    const result = boundedArray(point, { max: 3 }).safeParse([{ x: 1, label: ' a ' }, { x: 2, label: 'b' }]);
    expect(result).toEqual({ success: true, data: [{ x: 1, label: 'a' }, { x: 2, label: 'b' }] });
  });

  it('enforces min and max on the length', () => {
    const schema = boundedArray(point, { min: 1, max: 2 });
    expect(schema.safeParse([]).success).toBe(false);
    expect(schema.safeParse([{ x: 1, label: 'a' }]).success).toBe(true);
    expect(schema.safeParse(Array.from({ length: 3 }, () => ({ x: 1, label: 'a' }))).success).toBe(false);
  });

  it('rejects an oversized array with one issue and parses no element', () => {
    let calls = 0;
    const counted = z.unknown().refine(() => { calls += 1; return true; });
    const result = boundedArray(counted, { max: 10 }).safeParse(Array.from({ length: 1_000_000 }, () => 0));
    expect(result.success).toBe(false);
    expect(result.error?.issues).toHaveLength(1);
    expect(calls).toBe(0);
  });

  it('stops at the first invalid element and keeps its path', () => {
    const items = [{ x: 1, label: 'a' }, { x: 'bad', label: 'b' }, ...Array.from({ length: 50_000 }, () => ({}))];
    const result = boundedArray(point, { max: 60_000 }).safeParse(items);
    expect(result.success).toBe(false);
    expect(result.error?.issues).toEqual([expect.objectContaining({ code: 'custom', path: [1, 'x'] })]);
  });
});

// GHSA-mrhx-c7xc-m3w5: nested wire arrays multiplied the per-array caps.
describe('wire schemas bound nested failures', () => {
  const gain = (lots: unknown[]) => ({
    id: 'g', coin: 'BTC', sellDate: '2027-01-02T00:00:00.000Z', sellAmount: 1, proceedsKRW: 1, costBasisKRW: 1,
    sellFeeKRW: 0, buyFeeKRW: 0, pnlKRW: 0, exchange: 'Upbit', consumedLots: lots,
  });

  it('rejects 1,500 gains × 1,000 failing lots with a handful of issues', () => {
    const consumedLots = Array.from({ length: 1_000 }, () => ({}));
    const realizedGains = Array.from({ length: 1_500 }, () => gain(consumedLots));
    const started = performance.now();
    const result = taxResultSchema.shape.realizedGains.safeParse(realizedGains);
    expect(result.success).toBe(false);
    expect(result.error!.issues.length).toBeLessThanOrEqual(2);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('checks the holdings coin count before parsing any lot', () => {
    const holdingsAfter = Object.fromEntries(Array.from({ length: 501 }, (_, index) => [`C${index}`, Array.from({ length: 2_000 }, () => ({}))]));
    const result = taxResultSchema.shape.holdingsAfter.safeParse(holdingsAfter);
    expect(result.success).toBe(false);
    expect(result.error!.issues).toEqual([expect.objectContaining({ message: 'holdingsAfter exceeds 500 keys' })]);
  });

  it('stops each holdings coin at its first failing lot', () => {
    const holdingsAfter = Object.fromEntries(Array.from({ length: 500 }, (_, index) => [`C${index}`, Array.from({ length: 2_000 }, () => ({}))]));
    const result = taxResultSchema.shape.holdingsAfter.safeParse(holdingsAfter);
    expect(result.success).toBe(false);
    expect(result.error!.issues.length).toBeLessThanOrEqual(500);
  });

  it('keeps one issue for a failing report ledger', () => {
    const failing = Array.from({ length: 10_000 }, () => ({}));
    expect(reportRequestSchema.shape.transactions.safeParse(failing).error?.issues).toHaveLength(1);
  });
});
