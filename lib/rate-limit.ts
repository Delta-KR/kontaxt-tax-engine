// 거래소·블록체인 조회 횟수 제한. 기본 구현은 프로세스 메모리에서 센다. 여러 프로세스가 같은 거래소를 함께
// 조회한다면 setRateLimiterFactory 로 Redis 같은 공용 저장소 구현을 넣는다.

export interface RateLimiterResponse {
  success: boolean;
  limit: number;
  remaining: number;
  /** 다시 시도할 수 있는 시각 (epoch ms). */
  reset: number;
}
export interface RateLimiter {
  limit(identifier: string): Promise<RateLimiterResponse>;
}
export type RateLimiterFactory = (name: string, count: number, windowMs: number) => RateLimiter;

/** 지난 windowMs 동안의 호출 시각을 기억하는 슬라이딩 윈도우. */
export function createMemoryRateLimiter(count: number, windowMs: number, now: () => number = Date.now): RateLimiter {
  const calls = new Map<string, number[]>();
  return {
    async limit(identifier) {
      const at = now();
      for (const [key, times] of calls) {
        const alive = times.filter((time) => time > at - windowMs);
        if (alive.length) calls.set(key, alive);
        else calls.delete(key);
      }
      const recent = calls.get(identifier) ?? [];
      const success = recent.length < count;
      if (success) calls.set(identifier, [...recent, at]);
      return {
        success,
        limit: count,
        remaining: Math.max(0, count - recent.length - (success ? 1 : 0)),
        reset: (recent[0] ?? at) + windowMs,
      };
    },
  };
}

let factory: RateLimiterFactory = (_name, count, windowMs) => createMemoryRateLimiter(count, windowMs);
const limiters = new Map<string, RateLimiter>();

export function setRateLimiterFactory(next: RateLimiterFactory): void {
  factory = next;
  limiters.clear();
}

const SECOND = 1_000;
const MINUTE = 60_000;

export function getRateLimiter(name: string, count: number, windowMs: number): RateLimiter {
  const cached = limiters.get(name);
  if (cached) return cached;
  const limiter = factory(name, count, windowMs);
  limiters.set(name, limiter);
  return limiter;
}

export const getExchangeImportRateLimit = () => getRateLimiter('exchange-import', 2, MINUTE);
// Bitfinex v2 public config and private account/history methods: 90 requests/minute.
export const getBitfinexRequestRateLimit = () => getRateLimiter('bitfinex-requests', 90, MINUTE);
// BingX public symbols: 1 request/second/IP; private reads: at least 2/second/IP.
export const getBingxRequestRateLimit = () => getRateLimiter('bingx-requests', 1, SECOND);
// Crypto.com private/get-trades: one request/second per API key. Pass a one-way key digest.
export const getCryptoComTradesRateLimit = () => getRateLimiter('cryptocom-trades', 1, SECOND);
export const getExchangeRequestRateLimit = (provider?: 'bitvavo' | 'gopax') => provider === 'gopax'
  ? getRateLimiter('gopax-requests', 2, SECOND)
  : provider === 'bitvavo'
  // One page can contain 100 unique orders: markets + trades + 100 read-only order proofs.
  ? getRateLimiter('bitvavo-requests', 120, MINUTE)
  : getRateLimiter('exchange-requests', 100, MINUTE);
// Two withdrawals/minute use 36,000 weight of the 180,000/minute UID ceiling.
export const getBinanceFundingRateLimit = () => getRateLimiter('binance-funding', 2, MINUTE);
export const getBitgetHistoryRateLimit = () => getRateLimiter('bitget-history', 2, MINUTE);
export const getWalletRequestRateLimit = () => getRateLimiter('wallet-rpc', 120, MINUTE);

export interface RateLimitResult {
  ok: boolean;
  limit: number;
  remaining: number;
  reset: number;
}

/** 제한기가 오류를 내면 통과시키지 않고 막는다. */
export async function checkRateLimit(identifier: string, rateLimit: RateLimiter): Promise<RateLimitResult> {
  try {
    const { success, limit, remaining, reset } = await rateLimit.limit(identifier);
    return { ok: success, limit, remaining, reset };
  } catch {
    return { ok: false, limit: 0, remaining: 0, reset: Date.now() + MINUTE };
  }
}
