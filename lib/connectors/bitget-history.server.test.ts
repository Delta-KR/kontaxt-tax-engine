import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: vi.fn(), getExchangeRequestRateLimit: vi.fn(() => ({ label: 'request' })),
  getBitgetHistoryRateLimit: vi.fn(() => ({ label: 'uid' })) }));
import { checkRateLimit } from '@/lib/rate-limit';
import { readBitgetHistoryRaw } from './bitget-history.server';

// Synthetic official-contract fixtures only. No production keys or accounts.
// https://www.bitget.com/docs/catalog/account/account-settings
// https://www.bitget.com/docs/catalog/trading/order-management
const input = { ownerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', apiKey: 'bg_syntheticKey123456', apiSecret: 'syntheticSecret123456',
  passphrase: 'syntheticPass123', startDate: '2026-09-01', endDate: '2026-09-01', startTime: 1788188400000, endTime: 1788274799999 };
const info = { userId: '123456', parentId: '', permType: 'read-only', permissions: ['uta_mgt', 'uta_trade'],
  ips: 'private-ip', inviterId: 'private-inviter' };
const settings = { uid: '123456', accountMode: 'unified', accountLevel: 'basic' };
const fill = (id = '900') => ({ execId: id, orderId: '1200', category: 'SPOT', symbol: 'BTCUSDT', side: 'buy',
  execQty: '0.000000000000000001', execValue: '9007199254740993.123456789012345678',
  feeDetail: [{ feeCoin: 'BGB', fee: '-0.001' }, { feeCoin: 'USDT', fee: '0' }], createdTime: '1788188400000' });
const response = (data: unknown, init?: ResponseInit) => new Response(JSON.stringify({ code: '00000', data }), init);
let calls: { url: URL; init: RequestInit }[];
let respond: (url: URL) => Response | Promise<Response>;
function normal(url: URL) {
  if (url.pathname.endsWith('/info')) return response(info);
  if (url.pathname.endsWith('/settings')) return response(settings);
  if (url.pathname.endsWith('/instruments')) return response([{ symbol: 'BTCUSDT', category: 'SPOT', baseCoin: 'BTC', quoteCoin: 'USDT', symbolType: 'crypto', isReality: 'no' }]);
  return response({ list: url.searchParams.has('cursor') ? [] : [fill()], cursor: '900' });
}
beforeEach(() => {
  vi.clearAllMocks(); vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-09-09T00:00:00Z'));
  calls = []; respond = normal;
  vi.mocked(checkRateLimit).mockResolvedValue({ ok: true, limit: 2, remaining: 1, reset: 0 });
  vi.stubGlobal('fetch', vi.fn(async (raw: string, init: RequestInit) => {
    const url = new URL(raw); calls.push({ url, init }); return respond(url);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('Bitget UTA read-only transport and immutable account boundary', () => {
  it('signs only fixed-host GETs with exact sorted query and passphrase headers, then rechecks account', async () => {
    const result = await readBitgetHistoryRaw(input);
    expect(calls.map(({ url }) => url.pathname)).toEqual(['/api/v3/account/info', '/api/v3/account/settings',
      '/api/v3/trade/fills', '/api/v3/trade/fills', '/api/v3/market/instruments', '/api/v3/account/info', '/api/v3/account/settings']);
    for (const { url, init } of calls) {
      expect(url.origin).toBe('https://api.bitget.com');
      expect(init).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store' });
      expect(init.body).toBeUndefined();
      const headers = init.headers as Record<string, string>;
      if (url.pathname.endsWith('/instruments')) {
        expect(headers).not.toHaveProperty('ACCESS-PASSPHRASE');
        expect(headers).not.toHaveProperty('ACCESS-KEY'); expect(headers).not.toHaveProperty('ACCESS-SIGN');
        expect(Object.fromEntries(url.searchParams)).toEqual({ category: 'SPOT' }); continue;
      }
      expect(headers['ACCESS-PASSPHRASE']).toBe(input.passphrase);
      expect(headers['ACCESS-SIGN']).toBe(createHmac('sha256', input.apiSecret)
        .update(`${headers['ACCESS-TIMESTAMP']}GET${url.pathname}${url.search}`).digest('base64'));
      expect(url.toString()).not.toMatch(/synthetic|signature|secret|passphrase/i);
    }
    const first = calls[2].url.searchParams;
    expect(Object.fromEntries(first)).toEqual({ category: 'SPOT', endTime: String(input.endTime), limit: '100', startTime: String(input.startTime) });
    expect(calls[3].url.searchParams.get('cursor')).toBe('900');
    expect(result).toMatchObject({ status: 'pages-returned', coverageBasis: 'unverified', stopReason: 'empty-page', pagesRead: 2 });
    expect(JSON.stringify(result)).not.toMatch(/private-ip|private-inviter|syntheticPass|syntheticSecret|bg_syntheticKey|"123456"/);
  });
  it.each([{ permType: 'read-and-write' }, { permissions: ['uta_mgt', 'uta_trade', 'withdraw'] },
    { permissions: ['uta_mgt', 'uta_mgt'] }, { permissions: ['uta_trade'] }, { permissions: ['uta_mgt', 'unknown'] }])('refuses unsafe key %j before trade reads', async (patch) => {
    respond = () => response({ ...info, ...patch });
    await expect(readBitgetHistoryRaw(input)).rejects.toMatchObject({ code: 'permission' }); expect(calls).toHaveLength(1);
  });
  it.each(['hybrid', 'upgrading', 'switching', 'unknown'])('refuses unsupported account mode %s', async (mode) => {
    respond = (url) => url.pathname.endsWith('/settings') ? response({ ...settings, accountMode: mode }) : normal(url);
    await expect(readBitgetHistoryRaw(input)).rejects.toMatchObject({ code: 'mode' }); expect(calls).toHaveLength(2);
  });
  it.each(['uid', 'parentId', 'level', 'permission'])('discards all records when final account %s changes', async (change) => {
    respond = (url) => {
      if (calls.length >= 5 && url.pathname.endsWith('/info')) return response({ ...info,
        ...(change === 'uid' ? { userId: '999' } : change === 'parentId' ? { parentId: '999' } : change === 'permission' ? { permType: 'read-and-write' } : {}) });
      if (calls.length >= 6 && url.pathname.endsWith('/settings')) return response({ ...settings, accountLevel: change === 'level' ? 'advanced' : 'basic' });
      return normal(url);
    };
    await expect(readBitgetHistoryRaw(input)).rejects.toBeInstanceOf(Error);
  });
  it('checks UID agreement between account endpoints before records', async () => {
    respond = (url) => url.pathname.endsWith('/settings') ? response({ ...settings, uid: '999' }) : normal(url);
    await expect(readBitgetHistoryRaw(input)).rejects.toMatchObject({ code: 'account' }); expect(calls).toHaveLength(2);
  });
  it('isolates owner IDs and retains identity across key rotation; limits the same UID across owners', async () => {
    const a = await readBitgetHistoryRaw(input);
    const b = await readBitgetHistoryRaw({ ...input, apiKey: 'anotherKey123456789', apiSecret: 'anotherSecret123456789' });
    const c = await readBitgetHistoryRaw({ ...input, ownerId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' });
    expect(a.accountId).toBe(b.accountId); expect(a.accountId).not.toBe(c.accountId);
    const uidCalls = vi.mocked(checkRateLimit).mock.calls.filter(([, limiter]) => (limiter as unknown as { label: string }).label === 'uid');
    expect(uidCalls).toHaveLength(3); expect(new Set(uidCalls.map(([key]) => key)).size).toBe(1);
    expect(uidCalls[0][0]).not.toContain('123456');
  });
  it('returns empty source pages without interpreting them as complete indexed history', async () => {
    respond = (url) => url.pathname.endsWith('/fills') ? response({ list: [], cursor: '800' }) : normal(url);
    expect(await readBitgetHistoryRaw(input)).toMatchObject({ records: [], coverageBasis: 'unverified', pagesRead: 1 });
  });
  it.each([undefined, null, '', 999, 'https://example.com'])('returns partial for unverified cursor %s, without forwarding it', async (cursor) => {
    respond = (url) => url.pathname.endsWith('/fills') ? response({ list: [fill()], cursor }) : normal(url);
    expect(await readBitgetHistoryRaw(input)).toMatchObject({ status: 'partial', stopReason: 'cursor-unverified', pagesRead: 1 });
    expect(calls.filter(({ url }) => url.pathname.endsWith('/fills'))).toHaveLength(1);
  });
  it('keeps a short page open until another page, deduplicates exact IDs and stops repeated cursor as partial', async () => {
    respond = (url) => url.pathname.endsWith('/fills') ? response({ list: [fill()], cursor: '900' }) : normal(url);
    const result = await readBitgetHistoryRaw(input);
    expect(result).toMatchObject({ status: 'partial', stopReason: 'cursor-repeated', pagesRead: 2 }); expect(result.records).toHaveLength(1);
  });
  it('rejects conflicting duplicate IDs across pages and within one page', async () => {
    for (const samePage of [false, true]) {
      respond = (url) => url.pathname.endsWith('/fills') ? response({ list: samePage ? [fill(), { ...fill(), execQty: '2' }]
        : [{ ...fill(), execQty: url.searchParams.has('cursor') ? '2' : '1' }], cursor: '900' }) : normal(url);
      await expect(readBitgetHistoryRaw(input)).rejects.toMatchObject({ code: 'conflict' });
    }
  });
  it('returns all 1000 rows as partial and still reserves final identity checks', async () => {
    let n = 0;
    respond = (url) => url.pathname.endsWith('/fills') ? response({ list: Array.from({ length: 100 }, (_, i) => fill(String(2000 - n * 100 - i))), cursor: String(2000 - (++n) * 100) }) : normal(url);
    const result = await readBitgetHistoryRaw(input);
    expect(result).toMatchObject({ status: 'partial', stopReason: 'limit-reached', pagesRead: 10 });
    expect(result.records).toHaveLength(1000); expect(calls).toHaveLength(15);
  });
  it('stops increasing cursors, without inventing a replacement from execId', async () => {
    respond = (url) => url.pathname.endsWith('/fills') ? response({ list: [fill(url.searchParams.has('cursor') ? '899' : '900')], cursor: url.searchParams.has('cursor') ? '901' : '900' }) : normal(url);
    expect(await readBitgetHistoryRaw(input)).toMatchObject({ status: 'partial', stopReason: 'cursor-unverified', pagesRead: 2 });
  });
  it.each([429, 418])('stops HTTP %i without retries and preserves safe Retry-After', async (status) => {
    respond = () => response(null, { status, headers: { 'retry-after': '120' } });
    await expect(readBitgetHistoryRaw(input)).rejects.toMatchObject({ code: 'limit', retryAt: Date.now() + 120000 }); expect(calls).toHaveLength(1);
  });
  it.each([403, 451, 401, 500, 302])('does not change hosts or retry HTTP %i', async (status) => {
    respond = () => response(null, { status, headers: { location: 'http://127.0.0.1/private' } });
    await expect(readBitgetHistoryRaw(input)).rejects.toBeInstanceOf(Error); expect(calls).toHaveLength(1);
  });
  it.each([['x-mbx-used-remain-limit', '0', 'limit'], ['x-mbx-used-remain-limit', 'bad', 'invalid'],
    ['content-length', '2097153', 'size']])('enforces provider/body limit %s %s', async (name, value, code) => {
    respond = () => response(info, { headers: { [name]: value } });
    await expect(readBitgetHistoryRaw(input)).rejects.toMatchObject({ code });
  });
  it('bounds streamed responses even without a content length', async () => {
    respond = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(2097153)); controller.close(); } }));
    await expect(readBitgetHistoryRaw(input)).rejects.toMatchObject({ code: 'size' });
  });
  it.each([input.apiKey, input.apiSecret, input.passphrase])('rejects credentials echoed inside selected source fields', async (secret) => {
    respond = (url) => url.pathname.endsWith('/fills') ? response({ list: [{ ...fill(), symbol: secret }], cursor: null }) : normal(url);
    await expect(readBitgetHistoryRaw(input)).rejects.toMatchObject({ code: 'invalid' });
  });
  it('does not log or reflect errors, provider messages or ignored credential fields', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    respond = () => new Response(JSON.stringify({ code: '40009', msg: input.passphrase }));
    await expect(readBitgetHistoryRaw(input)).rejects.not.toHaveProperty('message', input.passphrase);
    respond = () => { throw new Error(input.apiSecret); };
    await expect(readBitgetHistoryRaw(input)).rejects.not.toHaveProperty('message', input.apiSecret);
    expect(log).not.toHaveBeenCalled();
  });
  it('refuses request/UID budgets and exact-range tampering before further reads', async () => {
    await expect(readBitgetHistoryRaw({ ...input, endTime: input.endTime - 1 })).rejects.toMatchObject({ code: 'invalid' }); expect(calls).toHaveLength(0);
    vi.mocked(checkRateLimit).mockImplementation(async (_, limiter) => ({ ok: (limiter as unknown as { label: string }).label !== 'uid', limit: 2, remaining: 0, reset: 100 }));
    await expect(readBitgetHistoryRaw(input)).rejects.toMatchObject({ code: 'limit' }); expect(calls).toHaveLength(2);
  });
  it('enforces the eight-second request and forty-second whole-operation deadline', async () => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => { const controller = new AbortController(); setTimeout(() => controller.abort(), ms); return controller.signal; });
    respond = () => new Promise(() => undefined);
    const first = readBitgetHistoryRaw(input).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(8001); expect(await first).toMatchObject({ code: 'timeout' });
    calls = [];
    respond = (url) => new Promise((resolve) => setTimeout(() => resolve(normal(url)), 7000));
    const second = readBitgetHistoryRaw(input).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(40001); expect(await second).toMatchObject({ code: 'timeout' });
  });
});
