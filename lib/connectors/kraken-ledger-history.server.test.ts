import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: vi.fn(), getExchangeRequestRateLimit: vi.fn(() => ({})) }));
import { checkRateLimit } from '@/lib/rate-limit';
import { signKraken } from './kraken';
import { readKrakenLedgerRaw, selectKrakenLedgerWallet, parseKrakenLedgerJson, parseKrakenLedgerPage } from './kraken-ledger-history.server';
import { krakenLedgerCsv } from './kraken-ledger-history';

const NOW = Date.parse('2026-09-09T03:00:00Z');
const S = Date.parse('2026-09-08T00:00:00+09:00') / 1000, E = S + 86400;
const request = { asset: 'BTC' as const, startDate: '2026-09-08', endDate: '2026-09-08',
  ownerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', apiKey: 'krakenSyntheticKey123', apiSecret: 'YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4' };
const keyInfo = () => ({ apiKey: request.apiKey, iban: 'AA88 N84G WOAK NMOI', permissions: ['query-ledger'],
  nonce: String(NOW), validUntil: '0', queryFrom: '0', queryTo: '0' });
const wallet = () => ({ accounts: [{ account_id: 'W-SYNTHETIC-MAIN', flags: { user_defined: false, active: true }, status: 'active', type: 'main' }], cursor: { next: null } });
const row = (i: number) => ({ refid: 'T-SAME-PARENT', time: String(S + 1000 - i) + '.123456789012345678',
  type: 'trade', subtype: '', aclass: 'currency', asset: 'XXBT', amount: '-9007199254740993.123456789012345678', fee: '-0.000100', balance: '0.0000' });
function response(result: unknown) {
  return new Response(JSON.stringify({ error: [], result }).replace(/"time":"([\d.]+)"/g, '"time":$1'), { status: 200 });
}
type Context = { path: string; offset: number; ordinal: number; keyRead: number; walletRead: number; ledgerRead: number; result: unknown };
function transport(count = 1, edit?: (ctx: Context) => unknown | Response) {
  let keyRead = 0, walletRead = 0, ledgerRead = 0;
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url)), body = new URLSearchParams(String(init?.body ?? '')), offset = Number(body.get('ofs') ?? 0);
    let result: unknown;
    if (u.pathname.endsWith('GetApiKeyInfo')) { keyRead++; result = keyInfo(); }
    else if (u.pathname.endsWith('ListWalletAccounts')) { walletRead++; result = wallet(); }
    else if (u.pathname.endsWith('Assets')) result = { XXBT: { aclass: 'currency', altname: 'XBT', decimals: 10, display_decimals: 5 } };
    else { ledgerRead++; result = { count, ledger: Object.fromEntries(Array.from({ length: Math.min(50, Math.max(0, count - offset)) }, (_, n) => [`L-${n + offset}`, row(n + offset)])) }; }
    const value = edit ? edit({ path: u.pathname, offset, ordinal: fetcher.mock.calls.length, keyRead, walletRead, ledgerRead, result }) : result;
    return value instanceof Response ? value : response(value);
  });
  vi.stubGlobal('fetch', fetcher); return fetcher;
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW);
  vi.mocked(checkRateLimit).mockResolvedValue({ ok: true, limit: 10, remaining: 9, reset: NOW + 1000 });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('Kraken Ledgers bounded signed reads', () => {
  it.each([0, 1, 50, 51, 100])('accepts %i rows with complete pages and pre/post key and wallet checks', async count => {
    const fetcher = transport(count), result = await readKrakenLedgerRaw(request);
    expect(result.records).toHaveLength(count); expect(result.count).toBe(count);
    expect(fetcher).toHaveBeenCalledTimes(count > 50 ? 8 : 7);
    if (count) {
      expect(result.records[0].raw.amount).toBe('-9007199254740993.123456789012345678');
      expect(result.records[0].raw.time).toBe(`${S + 1000}.123456789012345678`);
      expect(krakenLedgerCsv(result)).toContain('-0.000100');
    }
    const nonce: bigint[] = [];
    for (const [url, init] of fetcher.mock.calls) {
      const u = new URL(String(url)); expect(u.origin).toBe('https://api.kraken.com');
      expect(init).toMatchObject({ redirect: 'error', cache: 'no-store' });
      if (u.pathname.endsWith('Assets')) { expect(init?.method).toBe('GET'); expect(init?.headers).toBeUndefined(); continue; }
      const body = String(init!.body), data = new URLSearchParams(body), n = data.get('nonce')!;
      nonce.push(BigInt(n));
      expect(init!.headers).toMatchObject({ 'API-Sign': signKraken(u.pathname, n, body, Buffer.from(request.apiSecret, 'base64')) });
      if (u.pathname.endsWith('Ledgers')) {
        expect([...u.searchParams]).toEqual([['account_id', 'W-SYNTHETIC-MAIN']]);
        expect(data.get('account_id')).toBeNull(); expect(data.get('start')).toBe(String(S - 1)); expect(data.get('end')).toBe(String(E));
        expect(data.get('asset')).toBe('XXBT'); expect(data.get('type')).toBe('trade'); expect(data.get('without_count')).toBe('false');
        expect(data.get('limit')).toBeNull();
      }
    }
    expect(nonce.every((n, i) => i === 0 || n > nonce[i - 1])).toBe(true);
    const serialized = JSON.stringify(result);
    for (const secret of [request.apiKey, request.apiSecret, keyInfo().iban, 'W-SYNTHETIC-MAIN']) expect(serialized).not.toContain(secret);
  });
  it('refuses 101 before filtering out an end-boundary row', async () => {
    const f = transport(101, c => { if (c.path.endsWith('Ledgers')) (c.result as any).ledger['L-0'].time = String(E); return c.result; });
    await expect(readKrakenLedgerRaw(request)).rejects.toMatchObject({ code: 'incomplete' }); expect(f).toHaveBeenCalledTimes(4);
  });
  it('preserves same-parent rows and accepts only tie-order changes on recheck', async () => {
    transport(2, c => { if (c.path.endsWith('Ledgers')) { const r = c.result as any; r.ledger['L-1'].time = r.ledger['L-0'].time;
      if (c.ledgerRead === 2) r.ledger = Object.fromEntries(Object.entries(r.ledger).reverse()); } return c.result; });
    const result = await readKrakenLedgerRaw(request); expect(result.records).toHaveLength(2); expect(result.records[0].raw.refid).toBe(result.records[1].raw.refid);
  });
  it('counts exact fractional start/end boundary records before filtering', async () => {
    transport(4, c => { if (c.path.endsWith('Ledgers')) { const r = c.result as any; [String(E), `${E - 1}.999999999999999999`, String(S), `${S - 1}.999999999999999999`].forEach((t, i) => r.ledger[`L-${i}`].time = t); } return c.result; });
    const result = await readKrakenLedgerRaw(request); expect(result.count).toBe(4); expect(result.boundaryExcludedCount).toBe(2);
    expect(result.records.map(r => r.ledgerId)).toEqual(['L-1', 'L-2']);
  });
  it.each([
    ['permission', { permissions: ['query-funds'] }, 'read_only'], ['write', { permissions: ['query-ledger', 'modify-trades'] }, 'read_only'],
    ['unknown', { permissions: ['query-ledger', 'future'] }, 'read_only'], ['echo', { apiKey: 'foreignKey' }, 'identity'],
    ['iban', { iban: '' }, 'identity'], ['expired', { validUntil: String(NOW / 1000) }, 'scope'],
    ['start restriction', { queryFrom: String(S) }, 'scope'], ['end restriction', { queryTo: String(E - 1) }, 'scope'],
  ] as const)('refuses %s before history', async (_name, patch, code) => {
    const f = transport(1, c => c.path.endsWith('GetApiKeyInfo') ? { ...(c.result as object), ...patch } : c.result);
    await expect(readKrakenLedgerRaw(request)).rejects.toMatchObject({ code }); expect(f).toHaveBeenCalledTimes(1);
  });
  it.each(['key', 'wallet'])('rejects final %s change', async kind => {
    const f = transport(1, c => {
      if (kind === 'key' && c.keyRead === 2) return { ...(c.result as object), iban: 'AA99 NEWI IBAN KEYY' };
      if (kind === 'wallet' && c.walletRead === 2 && c.path.endsWith('ListWalletAccounts')) { const v = wallet(); v.accounts[0].account_id = 'W-OTHER'; return v; }
      return c.result;
    });
    await expect(readKrakenLedgerRaw(request)).rejects.toMatchObject({ code: 'identity' }); expect(f.mock.calls.length).toBe(kind === 'key' ? 7 : 6);
  });
  it.each(['count', 'short', 'duplicate', 'changed', 'order', 'asset', 'type', 'number-fee', 'secret'])('rejects %s inconsistency', async kind => {
    const f = transport(51, c => {
      if (!c.path.endsWith('Ledgers')) return c.result;
      const r = c.result as any;
      if (kind === 'count' && c.offset === 50) r.count = 50;
      if (kind === 'short' && c.offset === 0) delete r.ledger['L-1'];
      if (kind === 'duplicate' && c.offset === 50) r.ledger = { 'L-0': row(50) };
      if (kind === 'changed' && c.ledgerRead === 3) r.ledger['L-0'].amount = '2';
      if (kind === 'order' && c.offset === 50) r.ledger['L-50'].time = String(S + 2000);
      if (kind === 'asset' && c.offset === 0) r.ledger['L-0'].asset = 'XETH';
      if (kind === 'type' && c.offset === 0) r.ledger['L-0'].type = 'deposit';
      if (kind === 'number-fee' && c.offset === 0) r.ledger['L-0'].fee = 0;
      if (kind === 'secret' && c.offset === 0) r.ledger['L-0'].subtype = 'prefix' + request.apiSecret;
      return r;
    });
    await expect(readKrakenLedgerRaw(request)).rejects.toMatchObject({ code: 'incomplete' }); expect(f.mock.calls.length).toBeLessThanOrEqual(6);
  });
  it.each([418, 429, 403])('stops at HTTP%i and releases the key guard', async status => {
    const f = transport(1, c => c.ordinal === 4 ? new Response('', { status, headers: { 'retry-after': '20' } }) : c.result);
    await expect(readKrakenLedgerRaw(request)).rejects.toMatchObject({ code: status === 403 ? 'unavailable' : 'rate_limit' }); expect(f).toHaveBeenCalledTimes(4);
    transport(); await expect(readKrakenLedgerRaw(request)).resolves.toMatchObject({ count: 1 });
  });
  it.each(['EAPI:Invalid nonce', 'EAPI:Rate limit exceeded', `EService: Throttled: ${NOW / 1000 + 30}`])('stops on %s without retries', async error => {
    const f = transport(1, () => new Response(JSON.stringify({ error: [error] })));
    await expect(readKrakenLedgerRaw(request)).rejects.toMatchObject({ code: error.includes('nonce') ? 'nonce' : 'rate_limit' }); expect(f).toHaveBeenCalledTimes(1);
  });
  it('enforces actual bytes without relying on Content-Length', async () => {
    const f = transport(1, c => c.ordinal === 4 ? new Response(' '.repeat(524289)) : c.result);
    await expect(readKrakenLedgerRaw(request)).rejects.toMatchObject({ code: 'incomplete' }); expect(f).toHaveBeenCalledTimes(4);
  });
  it('caps an enormous valid Throttled timestamp before exposing a UI date or timer', async () => {
    const f = transport(1, () => new Response(JSON.stringify({ error: ['EService: Throttled: 8640000000001'] })));
    await expect(readKrakenLedgerRaw(request)).rejects.toMatchObject({ code: 'rate_limit', retryAt: NOW + 86_400_000 });
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('an expired operation cannot release the replacement key guard in its finally', async () => {
    const normal = transport(); let releaseOld!: () => void, releaseNew!: () => void, calls = 0;
    const oldWait = new Promise<void>(r => { releaseOld = r; }), newWait = new Promise<void>(r => { releaseNew = r; });
    vi.stubGlobal('fetch', vi.fn(async (...args: Parameters<typeof fetch>) => {
      calls++; if (calls === 1) await oldWait; else if (calls === 2) await newWait;
      return normal(...args);
    }));
    const old = readKrakenLedgerRaw(request).catch(e => e);
    await vi.waitFor(() => expect(calls).toBe(1));
    vi.setSystemTime(NOW + 45_001); const current = readKrakenLedgerRaw(request);
    await vi.waitFor(() => expect(calls).toBe(2)); releaseOld(); expect(await old).toMatchObject({ code: 'timeout' });
    await expect(readKrakenLedgerRaw(request)).rejects.toMatchObject({ code: 'busy' });
    releaseNew(); await expect(current).resolves.toMatchObject({ count: 1 });
  });
  it('stops after a deadline-crossing response and releases the lock', async () => {
    const f = transport(1, c => { if (c.ordinal === 4) vi.setSystemTime(NOW + 40001); return c.result; });
    await expect(readKrakenLedgerRaw(request)).rejects.toMatchObject({ code: 'timeout' }); expect(f).toHaveBeenCalledTimes(4);
    vi.setSystemTime(NOW); transport(); await expect(readKrakenLedgerRaw(request)).resolves.toMatchObject({ count: 1 });
  });
  it('rejects another in-process operation for the same key, then permits it after settlement', async () => {
    const normal = transport(); let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (...args: Parameters<typeof fetch>) => { await wait; return normal(...args); }));
    const first = readKrakenLedgerRaw(request);
    await expect(readKrakenLedgerRaw(request)).rejects.toMatchObject({ code: 'busy' });
    release(); await first; transport(); await expect(readKrakenLedgerRaw(request)).resolves.toMatchObject({ count: 1 });
  });
  it('refuses unsupported wallet pagination rather than inventing a cursor parameter', () => {
    for (const cursor of [{}, { next: '' }, { next: 'opaque' }]) expect(() => selectKrakenLedgerWallet({ ...wallet(), cursor })).toThrow();
    expect(() => selectKrakenLedgerWallet({ ...wallet(), accounts: [] })).toThrow();
    expect(() => selectKrakenLedgerWallet({ ...wallet(), accounts: [wallet().accounts[0], { ...wallet().accounts[0], account_id: 'W-TWO' }] })).toThrow();
    expect(selectKrakenLedgerWallet(wallet()).account_id).toBe('W-SYNTHETIC-MAIN');
  });
  it('parses official ledger example unchanged except explicitly synthetic page context', () => {
    const parsed = parseKrakenLedgerJson('{"count":1,"ledger":{"L4UESK-KG3EQ-UFO4T5":{"refid":"TJKLXF-PGMUI-4NTLXU","time":1688464484.1787,"type":"trade","subtype":"","aclass":"currency","asset":"ZGBP","amount":"-24.5000","fee":"0.0490","balance":"459567.9171"}}}');
    // The published GBP example is deliberately outside the initial BTC/USD allowlist.
    expect(() => parseKrakenLedgerPage(parsed, 'a'.repeat(64), 'ZUSD', 1688400000, 1688500000, 0)).toThrow();
    const usd = parseKrakenLedgerJson('{"count":1,"ledger":{"LMKZCZ-Z3GVL-CXKK4H":{"refid":"TBZIP2-F6QOU-TMB6FY","time":1688444262.8888,"type":"trade","subtype":"","aclass":"currency","asset":"ZUSD","amount":"0.9852","fee":"0.0010","balance":"52732.1132"}}}');
    expect(parseKrakenLedgerPage(usd, 'a'.repeat(64), 'ZUSD', 1688400000, 1688500000, 0).records[0].raw.fee).toBe('0.0010');
  });
});
