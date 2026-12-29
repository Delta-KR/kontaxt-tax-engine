import { afterEach, describe, expect, it } from 'vitest';
import { checkRateLimit, createMemoryRateLimiter, getExchangeRequestRateLimit, setRateLimiterFactory } from './rate-limit';

const memory = (_name: string, count: number, windowMs: number) => createMemoryRateLimiter(count, windowMs);
afterEach(() => setRateLimiterFactory(memory));

describe('request rate limits', () => {
  it('lets calls through again only after the window has passed', async () => {
    let now = 1_000;
    const limiter = createMemoryRateLimiter(2, 100, () => now);
    expect(await limiter.limit('a')).toEqual({ success: true, limit: 2, remaining: 1, reset: 1_100 });
    now = 1_050;
    expect((await limiter.limit('a')).success).toBe(true);
    expect(await limiter.limit('a')).toEqual({ success: false, limit: 2, remaining: 0, reset: 1_100 });
    expect((await limiter.limit('b')).success).toBe(true);
    now = 1_101;
    expect((await limiter.limit('a')).success).toBe(true);
    expect((await limiter.limit('a')).success).toBe(false);
  });

  it('keeps one limiter per name and uses a replacement factory', async () => {
    expect(getExchangeRequestRateLimit()).toBe(getExchangeRequestRateLimit());
    expect(getExchangeRequestRateLimit('gopax')).not.toBe(getExchangeRequestRateLimit());
    const names: string[] = [];
    setRateLimiterFactory((name) => {
      names.push(name);
      return { limit: async () => { throw new Error('store down'); } };
    });
    expect(await checkRateLimit('x', getExchangeRequestRateLimit())).toMatchObject({ ok: false, remaining: 0 });
    expect(names).toEqual(['exchange-requests']);
  });
});
