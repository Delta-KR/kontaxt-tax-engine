import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('./https-source-transport.server', async importOriginal => ({
  ...await importOriginal<typeof import('./https-source-transport.server')>(), fetchSourceHttps: vi.fn(),
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: vi.fn(), getExchangeRequestRateLimit: vi.fn(() => ({ label: 'requests' })), getBinanceFundingRateLimit: vi.fn(() => ({ label: 'uid' })) }));
import { checkRateLimit } from '@/lib/rate-limit';
import { readBinanceFunding } from './binance-funding.server';
import { fetchSourceHttps } from './https-source-transport.server';
import { fundingPermissions, syntheticDeposit, syntheticWithdrawal } from '@/lib/testing/binance-funding-fixtures';

const input = { ownerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', apiKey: 'syntheticKey123456', apiSecret: 'syntheticSecret123456', coin: 'USDT', startDate: '2026-09-01', endDate: '2026-09-01', startTime: 1788188400000, endTime: 1788274799999 };
const json = (value: unknown, init?: ResponseInit) => new Response(JSON.stringify(value), init);
let calls: { url: URL; init: RequestInit }[];
function standard(url: URL) {
  if (url.pathname.endsWith('apiRestrictions')) return json(fundingPermissions);
  if (url.pathname.endsWith('account')) return json({ uid: '123456', canWithdraw: true, balances: [{ free: 'private-balance' }] });
  return json(url.pathname.endsWith('hisrec') ? [syntheticDeposit] : [syntheticWithdrawal]);
}
let responder: (url: URL) => Response | Promise<Response>;
beforeEach(() => {
  vi.clearAllMocks(); calls = []; responder = standard;
  vi.mocked(checkRateLimit).mockResolvedValue({ ok: true, limit: 2, remaining: 1, reset: 0 });
  const syntheticTransport = vi.fn(async (url: string, init?: RequestInit) => {
    const parsed = new URL(url); calls.push({ url: parsed, init: init! }); return responder(parsed);
  });
  vi.stubGlobal('fetch', syntheticTransport);
  vi.mocked(fetchSourceHttps).mockReset().mockImplementation(syntheticTransport);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
describe('one-shot Binance funding: synthetic official-contract tests, no real API key', () => {
  it('performs exactly four signed fixed-origin GETs, with explicit bounds and no execution endpoint', async () => {
    const result = await readBinanceFunding(input);
    expect(calls.map(({ url }) => url.pathname)).toEqual(['/sapi/v1/account/apiRestrictions', '/api/v3/account', '/sapi/v1/capital/deposit/hisrec', '/sapi/v1/capital/withdraw/history']);
    for (const { url, init } of calls) {
      expect(url.origin).toBe('https://api.binance.com');
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'error', headers: { 'X-MBX-APIKEY': input.apiKey } });
      const params = new URLSearchParams(url.search); const signature = params.get('signature'); params.delete('signature');
      expect(signature).toBe(createHmac('sha256', input.apiSecret).update(params.toString()).digest('hex'));
    }
    expect(calls[2].url.searchParams.get('includeSource')).toBe('true');
    expect(calls[3].url.searchParams.get('offset')).toBe('0');
    expect(calls[3].url.searchParams.get('limit')).toBe('1000');
    expect(calls[3].url.searchParams.get('startTime')).toBe(String(input.startTime));
    expect(result.requestedRange).toEqual({ startTime: input.startTime, endTime: input.endTime });
    expect(result.withdrawals.records[0].applyTime).toBe(syntheticWithdrawal.applyTime);
    expect(JSON.stringify(result)).not.toMatch(/syntheticKey|syntheticSecret|private-balance|"uid"/);
  });
  it('keeps account identity after key rotation, separates owners/UIDs, and budgets the same UID across owners', async () => {
    const a = await readBinanceFunding(input);
    const b = await readBinanceFunding({ ...input, apiKey: 'rotatedSyntheticKey' });
    const c = await readBinanceFunding({ ...input, ownerId: 'other-owner' });
    expect(a.accountId).toBe(b.accountId); expect(a.accountId).not.toBe(c.accountId);
    const budgets = vi.mocked(checkRateLimit).mock.calls.filter(([, limit]) => (limit as unknown as { label: string }).label === 'uid');
    expect(new Set(budgets.map(([key]) => key)).size).toBe(1);
    responder = (url) => url.pathname.endsWith('account') ? json({ uid: '654321' }) : standard(url);
    expect((await readBinanceFunding(input)).accountId).not.toBe(a.accountId);
  });
  it.each(['enableWithdrawals', 'enableInternalTransfer', 'enableSpotAndMarginTrading', 'permitsUniversalTransfer', 'enableFutureUnknown'])('rejects enabled permission %s before account/funding reads', async (permission) => {
    responder = () => json({ ...fundingPermissions, [permission]: true });
    await expect(readBinanceFunding(input)).rejects.toMatchObject({ code: 'permission' }); expect(calls).toHaveLength(1);
  });
  it('rejects missing permissions and unsafe/missing UID', async () => {
    responder = () => json({ enableReading: true });
    await expect(readBinanceFunding(input)).rejects.toMatchObject({ code: 'permission' });
    responder = (url) => url.pathname.endsWith('account') ? json({ uid: 9007199254740992 }) : standard(url);
    await expect(readBinanceFunding(input)).rejects.toMatchObject({ code: 'invalid' });
  });
  it('returns both empty pages without inferring account-wide absence', async () => {
    responder = (url) => url.pathname.includes('/capital/') ? json([]) : standard(url);
    const result = await readBinanceFunding(input);
    expect(result.status).toBe('pages-returned'); expect(result.deposits.records).toHaveLength(0); expect(result.withdrawals.records).toHaveLength(0);
    expect(result.coverageBasis).toBe('requested-first-pages');
  });
  it('returns 1000 rows as partial, never offsets, retries or silently truncates', async () => {
    responder = (url) => url.pathname.endsWith('hisrec') ? json(Array.from({ length: 1000 }, (_, id) => ({ ...syntheticDeposit, id: String(id) }))) : standard(url);
    const result = await readBinanceFunding(input);
    expect(result.status).toBe('partial'); expect(result.deposits.records).toHaveLength(1000); expect(calls).toHaveLength(4);
  });
  it.each([418, 429, 403, 451, 500])('stops without retry or partial success for HTTP %s', async (status) => {
    responder = (url) => url.pathname.endsWith('history') ? json({ msg: 'private-provider-error' }, { status }) : standard(url);
    await expect(readBinanceFunding(input)).rejects.not.toThrow('private-provider-error'); expect(calls).toHaveLength(4);
  });
  it.each([418, 429])('preserves valid Retry-After seconds for HTTP %s without retrying', async (status) => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-09-09T00:00:00Z'));
    responder = () => json({}, { status, headers: { 'Retry-After': '120' } });
    await expect(readBinanceFunding(input)).rejects.toMatchObject({ code: 'limit', retryAt: Date.now() + 120000 });
    expect(calls).toHaveLength(1);
  });
  it.each([['x-sapi-used-uid-weight-1m', '180000'], ['x-sapi-used-ip-weight-1m', '12000'], ['x-mbx-used-weight-1m', '6000']])('enforces the %s budget', async (header, value) => {
    responder = () => json(fundingPermissions, { headers: { [header]: value } });
    await expect(readBinanceFunding(input)).rejects.toMatchObject({ code: 'limit' }); expect(calls).toHaveLength(1);
  });
  it('stops before fetch when the shared request budget refuses', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue({ ok: false, limit: 2, remaining: 0, reset: 0 });
    await expect(readBinanceFunding(input)).rejects.toMatchObject({ code: 'limit' }); expect(calls).toHaveLength(0);
  });
  it('stops before funding when the account budget refuses', async () => {
    vi.mocked(checkRateLimit).mockImplementation(async (_, limiter) => ({ ok: (limiter as unknown as { label: string }).label !== 'uid', limit: 2, remaining: 0, reset: 0 }));
    await expect(readBinanceFunding(input)).rejects.toMatchObject({ code: 'limit' }); expect(calls).toHaveLength(2);
  });
  it('enforces streamed response bytes even without content-length', async () => {
    responder = () => new Response('x'.repeat(2 * 1024 * 1024 + 1));
    await expect(readBinanceFunding(input)).rejects.toMatchObject({ code: 'size' });
  });
  it('maps timeout and raw credential errors to fixed messages, with no retry', async () => {
    responder = async () => { throw new DOMException('private-secret-url', 'TimeoutError'); };
    await expect(readBinanceFunding(input)).rejects.toMatchObject({ code: 'timeout' }); expect(calls).toHaveLength(1);
    responder = () => json({ code: -1021, msg: input.apiSecret });
    await expect(readBinanceFunding(input)).rejects.toMatchObject({ code: 'credentials' });
  });
});
