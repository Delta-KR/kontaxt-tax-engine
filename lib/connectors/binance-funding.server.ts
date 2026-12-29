import 'server-only';
import { fetchSourceHttps, HttpsSourceTransportError } from './https-source-transport.server';
import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { assertBinanceReadOnly } from './binance-permissions';
import { parseFundingPage, type FundingScope, type FundingResult } from './binance-funding';
import { checkRateLimit, getExchangeRequestRateLimit, getBinanceFundingRateLimit } from '@/lib/rate-limit';

// Official contracts checked 2026-09-09. These are specification fixtures, not
// an actual-account validation. Only existing history is read, never withdraw/apply.
// https://developers.binance.com/en/docs/catalog/core-trading-wallet/api/rest-api/capital
// https://developers.binance.com/en/docs/products/wallet/general-info
const ORIGIN = 'https://api.binance.com';
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_REQUESTS = 4;
const DEADLINE_MS = 35_000;
type ReadPath = '/sapi/v1/account/apiRestrictions' | '/api/v3/account' |
  '/sapi/v1/capital/deposit/hisrec' | '/sapi/v1/capital/withdraw/history';
const PATHS: ReadonlySet<string> = new Set<ReadPath>([
  '/sapi/v1/account/apiRestrictions', '/api/v3/account', '/sapi/v1/capital/deposit/hisrec', '/sapi/v1/capital/withdraw/history',
]);
const errors = {
  permission: '읽기 권한만 켠 HMAC 키가 필요해요. 거래·이체·출금 권한을 끄고 다시 조회해 주세요.',
  credentials: 'API 키·시크릿·IP 허용 설정을 확인해 주세요. 서버 시각 차이로 조회가 거절될 수도 있어요.',
  limit: '조회 제공처의 요청 한도에 도달했어요. 자동으로 다시 요청하지 않아요. 잠시 후 직접 조회해 주세요.',
  unavailable: '입출금 내역을 조회하지 못했어요. 이전 조회 결과는 그대로 있어요. 잠시 후 다시 시도해 주세요.',
  restricted: '현재 서버에서 바이낸스 API에 접근할 수 없어요. 이전 조회 결과는 그대로 있어요.',
  invalid: '바이낸스 응답 형식을 확인하지 못했어요. 이전 조회 결과는 그대로 있어요.',
  size: '조회 응답이 처리할 수 있는 크기를 넘었어요. 기간을 좁혀 다시 조회해 주세요.',
  timeout: '조회 시간이 길어져 중단했어요. 이전 조회 결과는 그대로 있어요. 기간을 좁혀 다시 조회해 주세요.',
} as const;
export class FundingReadError extends Error {
  constructor(readonly code: keyof typeof errors, readonly retryAt?: number) { super(errors[code]); this.name = 'FundingReadError'; }
}
const uidSchema = z.union([z.number().int().nonnegative().safe().transform(String), z.string().regex(/^\d{1,20}$/)]);
type ReadInput = FundingScope & { apiKey: string; apiSecret: string; ownerId: string; startTime: number; endTime: number };

/** Request-scoped memory only. All-or-error on transport/validation failure; a
 * full first page is returned as partial and no offset or retry is attempted. */
export async function readBinanceFunding(input: ReadInput): Promise<FundingResult> {
  const requestedAt = new Date().toISOString();
  const operation = AbortSignal.timeout(DEADLINE_MS);
  let requests = 0;
  async function get(path: ReadPath, params: Record<string, string>): Promise<unknown> {
    if (!PATHS.has(path) || ++requests > MAX_REQUESTS) throw new FundingReadError('invalid');
    if (operation.aborted) throw new FundingReadError('timeout');
    try {
      if (!(await checkRateLimit('exchange:binance:requests', getExchangeRequestRateLimit())).ok) throw new FundingReadError('limit');
      const query = new URLSearchParams({ ...params, recvWindow: '5000', timestamp: String(Date.now()) });
      query.set('signature', createHmac('sha256', input.apiSecret).update(query.toString()).digest('hex'));
      const response = await fetchSourceHttps(`${ORIGIN}${path}?${query}`, {
        method: 'GET', headers: { 'X-MBX-APIKEY': input.apiKey }, cache: 'no-store', redirect: 'error',
        signal: AbortSignal.any([operation, AbortSignal.timeout(8000)]),
      });
      if ([418, 429].includes(response.status)) {
        const rawRetry = response.headers.get('retry-after');
        const seconds = rawRetry !== null && /^\d{1,6}$/.test(rawRetry) ? Number(rawRetry) : null;
        await response.body?.cancel().catch(() => undefined);
        throw new FundingReadError('limit', seconds !== null ? Date.now() + Math.max(1, seconds) * 1000 : undefined);
      }
      if ([403, 451].includes(response.status)) throw new FundingReadError('restricted');
      if (response.status >= 500) throw new FundingReadError('unavailable');
      // SAPI limits are independent of the spot MBX header. Missing headers do
      // not imply unused budget: our own per-UID admission limit still applies.
      for (const [header, ceiling] of [['x-sapi-used-ip-weight-1m', 12_000], ['x-sapi-used-uid-weight-1m', 180_000], ['x-mbx-used-weight-1m', 6000]] as const) {
        const value = response.headers.get(header);
        if (value !== null && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) throw new FundingReadError('invalid');
        if (value !== null && Number(value) >= ceiling) throw new FundingReadError('limit');
      }
      if (Number(response.headers.get('content-length')) > MAX_BYTES) throw new FundingReadError('size');
      const reader = response.body?.getReader();
      if (!reader) throw new FundingReadError('invalid');
      let body = ''; let bytes = 0;
      const decoder = new TextDecoder('utf-8', { fatal: true });
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          bytes += next.value.byteLength;
          if (bytes > MAX_BYTES) throw new FundingReadError('size');
          body += decoder.decode(next.value, { stream: true });
        }
        body += decoder.decode();
      } finally { await reader.cancel().catch(() => undefined); }
      let value: unknown;
      try { value = JSON.parse(body); } catch { throw new FundingReadError('invalid'); }
      const providerError = z.object({ code: z.number() }).safeParse(value);
      if (!response.ok || (providerError.success && providerError.data.code < 0)) {
        const code = providerError.success ? providerError.data.code : 0;
        if ([-1003, -1015].includes(code)) throw new FundingReadError('limit');
        if ([-1021, -1022, -2014, -2015].includes(code) || response.status === 401) throw new FundingReadError('credentials');
        throw new FundingReadError('unavailable');
      }
      return value;
    } catch (error) {
      if (error instanceof FundingReadError) throw error;
      if (error instanceof HttpsSourceTransportError) throw new FundingReadError(
        error.code === 'size' ? 'size' : error.code === 'timeout' ? 'timeout' : 'unavailable',
      );
      if (operation.aborted || (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))) throw new FundingReadError('timeout');
      // Never log errors: they may contain signed URLs, keys or account records.
      throw new FundingReadError('unavailable');
    }
  }
  if (!assertBinanceReadOnly(await get('/sapi/v1/account/apiRestrictions', {}))) throw new FundingReadError('permission');
  const account = z.object({ uid: uidSchema }).safeParse(await get('/api/v3/account', { omitZeroBalances: 'true' }));
  if (!account.success) throw new FundingReadError('invalid');
  const accountId = createHash('sha256').update(`kontaxt:binance:${input.ownerId}:${account.data.uid}`).digest('hex');
  // Limit one exchange UID across different owners and API-key rotation.
  const uidBudgetKey = createHash('sha256').update(`kontaxt:binance-funding-budget:${account.data.uid}`).digest('hex');
  if (!(await checkRateLimit(uidBudgetKey, getBinanceFundingRateLimit())).ok) throw new FundingReadError('limit');
  const params = { coin: input.coin, startTime: String(input.startTime), endTime: String(input.endTime), offset: '0', limit: '1000' };
  const deposits = parseFundingPage(await get('/sapi/v1/capital/deposit/hisrec', { ...params, includeSource: 'true' }), 'deposit', accountId, input.coin);
  if (!deposits) throw new FundingReadError('invalid');
  const withdrawals = parseFundingPage(await get('/sapi/v1/capital/withdraw/history', params), 'withdrawal', accountId, input.coin);
  if (!withdrawals) throw new FundingReadError('invalid');
  return {
    ownerId: input.ownerId, accountId, scope: { coin: input.coin, startDate: input.startDate, endDate: input.endDate },
    requestedRange: { startTime: input.startTime, endTime: input.endTime }, requestedAt, fetchedAt: new Date().toISOString(),
    source: 'Binance USER_DATA', connectorValidation: 'synthetic-only', coverageBasis: 'requested-first-pages',
    status: deposits.status === 'limit-reached' || withdrawals.status === 'limit-reached' ? 'partial' : 'pages-returned', deposits, withdrawals,
  };
}
