import { describe, expect, it, vi } from 'vitest';
import { finalizedBlockRange } from '../block-range';

const HEAD = 23_000_000; const HEAD_TIME = 1_790_000_000;
// A missed slot every 127 blocks: block numbers alone cannot give a time range.
const timestamp = (number: number) => HEAD_TIME - (HEAD - number) * 12
  - (Math.floor(HEAD / 127) - Math.floor(number / 127)) * 12;
const header = (number: number) => ({ number, timestamp: timestamp(number) });
const anchor = header(HEAD);

describe('exact finalized historical block boundaries', () => {
  it('finds inclusive start and exclusive end across missed slots with cached nearby probes', async () => {
    const from = HEAD - 210_000; const exclusiveEnd = from + 1800;
    const read = vi.fn(async (number: number) => header(number));
    expect(await finalizedBlockRange(anchor, { start: timestamp(from), end: timestamp(exclusiveEnd) }, read))
      .toEqual({ from, to: exclusiveEnd - 1 });
    const called = read.mock.calls.map(([number]) => number);
    expect(called).toEqual([...new Set(called)]);
    for (const boundary of [from - 1, from, exclusiveEnd - 1, exclusiveEnd]) expect(called).toContain(boundary);
    expect(called.length).toBeLessThanOrEqual(14);
    expect(Math.min(...called)).toBeGreaterThan(HEAD - 300_000);
  });

  it('finds the next observed block when a requested minute falls in a missed slot', async () => {
    const next = Math.floor((HEAD - 100_000) / 127) * 127;
    expect(timestamp(next) - timestamp(next - 1)).toBe(24);
    expect(await finalizedBlockRange(anchor, { start: timestamp(next) - 6, end: timestamp(next + 20) - 6 }, async (n) => header(n)))
      .toEqual({ from: next, to: next + 19 });
  });

  it('supports an empty gap only after observing both sides and clips to the finalized anchor', async () => {
    const next = Math.floor((HEAD - 100_000) / 127) * 127;
    const read = vi.fn(async (number: number) => header(number));
    expect(await finalizedBlockRange(anchor, { start: timestamp(next) - 10, end: timestamp(next) - 1 }, read))
      .toEqual({ from: next, to: next - 1 });
    expect(read.mock.calls.map(([n]) => n)).toEqual(expect.arrayContaining([next - 1, next]));
    expect(await finalizedBlockRange(anchor, { start: HEAD_TIME, end: HEAD_TIME + 60 }, async (n) => header(n)))
      .toEqual({ from: HEAD, to: HEAD });
  });

  it('does not impose real chain height or 12-second slots on synthetic canonical histories', async () => {
    const small = { number: 30_000, timestamp: HEAD_TIME };
    const synthetic = (number: number) => ({ number, timestamp: HEAD_TIME - (30_000 - number) * 120 });
    expect(await finalizedBlockRange(small, { start: synthetic(9000).timestamp, end: synthetic(9180).timestamp }, async (n) => synthetic(n)))
      .toEqual({ from: 9000, to: 9179 });
  });

  it('falls back to a bounded binary search for uneven timestamps', async () => {
    const nonlinear = (number: number) => ({ number, timestamp: number + (number >= 70_000 ? 100_000 : 0) });
    const read = vi.fn(async (number: number) => nonlinear(number));
    expect(await finalizedBlockRange(nonlinear(100_000), { start: 130_000, end: 171_000 }, read)).toEqual({ from: 70_000, to: 70_999 });
    expect(read.mock.calls.length).toBeLessThanOrEqual(64);
  });

  it('matches a linear boundary oracle for varied gaps, genesis and finalized edges', async () => {
    const history = Array.from({ length: 80 }, (_, number) => ({ number, timestamp: 1000 + number * 12 + Math.floor(number / 9) * 36 }));
    const last = history.at(-1)!;
    for (let start = 995; start <= last.timestamp + 5; start += 29) {
      const end = start + 61;
      const firstIndex = history.findIndex((block) => block.timestamp >= start);
      const endIndex = history.findIndex((block) => block.timestamp >= end);
      expect(await finalizedBlockRange(last, { start, end }, async (number) => history[number]))
        .toEqual({ from: firstIndex < 0 ? history.length : firstIndex, to: (endIndex < 0 ? history.length : endIndex) - 1 });
    }
  });

  it.each([
    ['null', null], ['wrong number', { number: 7, timestamp: HEAD_TIME - 10 }],
    ['bad timestamp', { number: 0, timestamp: NaN }], ['nonmonotonic', { number: 0, timestamp: HEAD_TIME }],
  ])('rejects a %s lookup response instead of inventing a boundary', async (_label, value) => {
    await expect(finalizedBlockRange(anchor, { start: HEAD_TIME - 2_500_000, end: HEAD_TIME - 2_490_000 }, async (number) => (
      value && value.number === 0 ? { ...value, number } : value
    ) as ReturnType<typeof header>)).rejects.toThrow('블록 경계');
  });

  it('detects a timestamp inversion between sampled neighbors below the finalized anchor', async () => {
    let calls = 0; let previousTime = 0;
    await expect(finalizedBlockRange(anchor, { start: HEAD_TIME - 2_500_000, end: HEAD_TIME - 2_490_000 }, async (number) => {
      const candidate = header(number); calls++;
      if (calls === 1) previousTime = candidate.timestamp;
      return calls === 2 ? { ...candidate, timestamp: previousTime - 1 } : candidate;
    })).rejects.toThrow('블록 경계');
  });

  it('propagates a timeout without reporting an empty completed range', async () => {
    await expect(finalizedBlockRange(anchor, { start: HEAD_TIME - 2_500_000, end: HEAD_TIME - 2_490_000 }, async () => {
      throw new Error('timeout');
    })).rejects.toThrow('timeout');
  });
});
