import { createHash, createHmac } from 'node:crypto';
import Papa from 'papaparse';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readBitstampSourceHistory, type BitstampSourceHistoryDependencies } from './bitstamp-source-history.server';
import { bitstampSourceHistoryJson, bitstampSourceHistoryCsv, bitstampSourceHistoryResultSchema, bitstampSourceHistoryRequestSchema, bitstampSourceHistoryMatchesRequest, bitstampSourceHistoryTimeRange } from './bitstamp-source-history';
import * as transport from './https-source-transport.server';
import * as rates from '@/lib/rate-limit';

const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const NOW = Date.parse('2026-09-29T01:00:00Z'), nonce = '12345678-1234-4123-8123-123456789abc';
const request = () => ({ ownerId: owner, exchangeSlug: 'bitstamp' as const, symbol: 'BTC/USD', startDate: '2026-09-28', endDate: '2026-09-28', credentials: { apiKey: 'synthetic-bitstamp-api-key', secret: 'synthetic-bitstamp-secret' }, readOnlyConfirmation: true as const });
const market = (patch: Record<string, unknown> = {}) => ({ name: 'BTC/USD', market_symbol: 'btcusd', base_currency: 'BTC', counter_currency: 'USD', market_type: 'SPOT', base_decimals: 8, counter_decimals: 2, trading: 'Enabled', metadata: { numbers: [1.25] }, ...patch });
const row = (patch: Record<string, unknown> = {}) => ({ id: '9007199254740997', datetime: '2026-09-28 01:02:03.123456', type: '2', btc: '0.123456789123456789', usd: '-12345.6789123456789', btc_usd: '100000.000000000001', fee: '-1.23', order_id: '9007199254740998', self_trade: false, ...patch });
const paths = { market: '/api/v2/markets/', records: '/api/v2/user_transactions/btcusd/' };
const signResponse = (body: Uint8Array, init: RequestInit, contentType = 'application/json') => {
  const h = new Headers(init.headers);
  return createHmac('sha256', request().credentials.secret).update(h.get('x-auth-nonce')! + h.get('x-auth-timestamp')! + contentType).update(body).digest('hex');
};
type Options = { rows?: unknown; markets?: unknown; text?: (privateRequest: boolean) => string | undefined;
  response?: (url: URL, init: RequestInit, body: Uint8Array, headers: Record<string, string>) => Response | Promise<Response> };
function setup(options: Options = {}) {
  const calls: { url: URL; init: RequestInit; headers: Record<string,string>; body: BodyInit | null | undefined }[] = [];
  const fetcher = vi.fn(async (value: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(value));
    if (url.origin !== 'https://www.bitstamp.net' || !Object.values(paths).includes(url.pathname)) throw Error('NETWORK_FORBIDDEN');
    calls.push({ url, init: init!, headers: Object.fromEntries(new Headers(init!.headers)), body: init!.body });
    const privateRequest = url.pathname === paths.records;
    const body = Buffer.from(options.text?.(privateRequest) ?? JSON.stringify(privateRequest ? options.rows ?? [row()] : options.markets ?? [market()]));
    const headers: Record<string,string> = { 'content-type': 'application/json' };
    if (privateRequest) headers['x-server-auth-signature'] = signResponse(body, init!);
    return options.response ? options.response(url, init!, body, headers) : new Response(body, { headers });
  });
  const budget = vi.fn(async () => ({ ok: true }));
  const deps: BitstampSourceHistoryDependencies = { authenticatedOwnerId: owner, now: () => NOW, nonce: () => nonce, fetch: fetcher, requestBudget: budget };
  return { calls, fetcher, budget, deps };
}
beforeEach(() => {
  vi.spyOn(transport, 'fetchSourceHttps').mockRejectedValue(new Error('REAL_HTTP_FORBIDDEN'));
  vi.spyOn(transport, 'fetchBitstampSourceHttps').mockRejectedValue(new Error('REAL_HTTP_FORBIDDEN'));
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('REAL_HTTP_FORBIDDEN')));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('Bitstamp native transaction source contract', () => {
  it('binds native SPOT identity, exact two requests and independently verified HMAC to explicit date bounds', async () => {
    const h = setup(), q = request(), r = await readBitstampSourceHistory(q, h.deps);
    expect(h.calls.map(c => c.url.pathname)).toEqual(Object.values(paths));
    expect(h.calls[0].headers).toEqual({ accept: 'application/json' }); expect(h.calls[0].init.method).toBe('GET'); expect(h.calls[0].body).toBeUndefined();
    const c = h.calls[1]; expect(c.init.method).toBe('POST'); expect(c.url.search).toBe('');
    expect(Object.fromEntries(new URLSearchParams(String(c.body)))).toEqual({ offset: '0', limit: '100', sort: 'desc', since_timestamp: String(Date.parse('2026-09-27T15:00:00Z') / 1000), until_timestamp: String(Date.parse('2026-09-28T15:00:00Z') / 1000 - 1) });
    expect(c.headers['x-auth-signature']).toBe(createHmac('sha256', q.credentials.secret).update(`BITSTAMP ${q.credentials.apiKey}POSTwww.bitstamp.net${paths.records}application/x-www-form-urlencoded${nonce}${NOW}v2${c.body}`).digest('hex'));
    expect(c.headers).toMatchObject({ 'x-auth': `BITSTAMP ${q.credentials.apiKey}`, 'x-auth-nonce': nonce, 'x-auth-timestamp': String(NOW), 'x-auth-version': 'v2', 'accept-encoding': 'identity' });
    expect(h.budget.mock.calls).toEqual([['bitstamp'], ['bitstamp']]); expect(r.requestsMade).toBe(2);
    expect(r.credentialFingerprint).toBe(createHash('sha256').update(JSON.stringify([owner, 'bitstamp', q.credentials.apiKey])).digest('hex'));
    expect(r).toMatchObject({ coverage: 'incomplete', sourceUnit: 'transaction', permissionVerification: 'not-verified', taxImport: false, providerHasMore: null, timeBasis: 'source-timezone-unverified' });
    expect(r.records[0]).toMatchObject({ timestamp: null, side: null, transactionId: row().id, sourceTimeRaw: row().datetime, baseAmount: row().btc, quoteAmount: row().usd, price: row().btc_usd, fee: '-1.23', feeCurrency: null, selfTradeRaw: false });
    expect(c.init.headers).toEqual({}); expect(c.init.body).toBeUndefined(); expect(q.credentials.secret).toBe('synthetic-bitstamp-secret');
    expect(bitstampSourceHistoryMatchesRequest(r, q)).toBe(true);
  });
  it('uses production transports and requires the raw verifier callback before accepting the private response', async () => {
    const h = setup(); delete h.deps.fetch;
    vi.mocked(transport.fetchSourceHttps).mockImplementation((url, init) => h.fetcher(url, init));
    vi.mocked(transport.fetchBitstampSourceHttps).mockImplementation(async (url, init, options) => {
      const response = await h.fetcher(url, init), bytes = new Uint8Array(await response.arrayBuffer());
      options.verifyResponse(Array.from(response.headers).flat(), bytes); return new Response(new Uint8Array(bytes), { headers: response.headers });
    });
    expect((await readBitstampSourceHistory(request(), h.deps)).records).toHaveLength(1);
    vi.mocked(transport.fetchBitstampSourceHttps).mockImplementation((url, init) => h.fetcher(url, init));
    await expect(readBitstampSourceHistory(request(), h.deps)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each(['content-type', 'x-server-auth-signature'])('rejects duplicate raw response %s headers even when values agree', async name => {
    const h = setup(); delete h.deps.fetch;
    vi.mocked(transport.fetchSourceHttps).mockImplementation((url, init) => h.fetcher(url, init));
    vi.mocked(transport.fetchBitstampSourceHttps).mockImplementation(async (url, init, options) => {
      const response = await h.fetcher(url, init), bytes = new Uint8Array(await response.arrayBuffer());
      options.verifyResponse([...Array.from(response.headers).flat(), name, response.headers.get(name)!], bytes);
      return new Response(bytes, {headers: response.headers});
    });
    await expect(readBitstampSourceHistory(request(), h.deps)).rejects.toMatchObject({code:'invalid'});
  });
  it('uses a fresh random lowercase UUID nonce for each read by default', async () => {
    const h = setup(); delete h.deps.nonce;
    await readBitstampSourceHistory(request(), h.deps); await readBitstampSourceHistory(request(), h.deps);
    const a = h.calls[1].headers['x-auth-nonce'], b = h.calls[3].headers['x-auth-nonce'];
    expect(a).toMatch(/^[a-f0-9-]{36}$/); expect(b).not.toBe(a);
  });
  it.each(['0', '1', '2', '14', '25', '999', null, undefined, 2])('retains every transaction type without filtering or classifying: %j', async type => {
    const r = await readBitstampSourceHistory(request(), setup({ rows: [row({ type })] }).deps);
    expect(r.records).toHaveLength(1); expect(r.records[0].typeRaw).toBe(type === undefined || type === null ? null : String(type)); expect(r.records[0].side).toBeNull();
  });
  it.each(['2009-01-01 00:00:00', '2026-08-01 01:02:03.1', '2026-12-31 23:59:59.999999'])('preserves source datetime outside request without timezone or range inference: %s', async datetime => {
    const r = await readBitstampSourceHistory(request(), setup({ rows: [row({ datetime })] }).deps); expect(r.records[0].sourceTimeRaw).toBe(datetime); expect(r.records[0].timestamp).toBeNull();
  });
  it('preserves exact native 256-digit number IDs, decimals, nested pointers and self trade boolean', async () => {
    const id = '9'.repeat(256), body = JSON.stringify([row({ id, nested: { 'a/b~c': ['1.234567890123456789e-8'] }, self_trade: true })]).replace(`"${id}"`, id).replace('"0.123456789123456789"', '0.123456789123456789').replace('"1.234567890123456789e-8"', '1.234567890123456789e-8');
    const r = await readBitstampSourceHistory(request(), setup({ text: p => p ? body : undefined }).deps), record = r.records[0];
    expect(record.transactionId).toBe(id); expect(record.baseAmount).toBe('0.123456789123456789'); expect(record.selfTradeRaw).toBe(true);
    expect(record.jsonNumberPaths).toEqual(expect.arrayContaining(['/id', '/btc', '/nested/a~1b~0c/0']));
    expect(r.market.jsonNumberPaths).toContain('/metadata/numbers/0');
    expect(JSON.parse(bitstampSourceHistoryJson(r))).toEqual(r);
    const csv = Papa.parse<string[]>(bitstampSourceHistoryCsv(r)).data;
    const header = csv.findIndex(x => x[0] === 'source_id'); expect(csv[header + 1][13]).toBe(record.rawJson); expect(JSON.parse(csv.find(x => x[0] === 'market')![1])).toEqual(r.market);
  });
  it.each([undefined, null, '-1.23', '0', '+1e-3'])('preserves absent/unknown/signed economics without deriving: %j', async value => {
    const r = await readBitstampSourceHistory(request(), setup({ rows: [row({ btc: value, usd: value, btc_usd: value, fee: value, order_id: undefined, self_trade: null })] }).deps);
    const expected = typeof value === 'string' && !['', 'broken'].includes(value) ? value : null;
    expect(r.records[0]).toMatchObject({ baseAmount: expected, quoteAmount: expected, price: expected, fee: expected, feeCurrency: null, orderId: null, selfTradeRaw: null });
    if (value === undefined) expect(r.records[0].missingFields).toEqual(expect.arrayContaining(['btc','usd','btc_usd','fee']));
  });
  it.each([['btc', ''], ['usd', 'broken'], ['btc_usd', true], ['fee', {}], ['type', {}], ['self_trade', 'true'], ['self_trade', 0]])('rejects malformed known fields in the full page: %s=%j', async (field,value) => {
    const rows = [row(), row({ id: '2', datetime: '2026-01-01 00:00:00', [field]: value })];
    await expect(readBitstampSourceHistory(request(), setup({ rows }).deps)).rejects.toMatchObject({code:'invalid'});
  });
  it.each([0, 1, 100])('never claims completeness for %s native rows', async length => {
    const r = await readBitstampSourceHistory(request(), setup({ rows: Array.from({ length }, (_, i) => row({ id: String(i) })) }).deps);
    expect(r.records).toHaveLength(length); expect(r.coverage).toBe('incomplete'); expect(r.providerHasMore).toBeNull(); expect(r.pageLimitReached).toBe(length === 100);
  });
  it.each([{ trading: 'Disabled', instant_and_market_orders: 'Disabled' }, { max_leverage: '10.0', asset_class: 'COMMODITIES' }])('does not reject historic spot records because of current capability metadata: %j', async patch => {
    expect((await readBitstampSourceHistory(request(), setup({ markets: [market(patch)] }).deps)).records).toHaveLength(1);
  });
  it.each([{}, { items: [row()] }, null, [row(), row()], Array.from({ length: 101 }, (_, i) => row({ id: String(i) })), [null], [42]])('rejects malformed or duplicated whole pages: %j', async rows => {
    const h = setup({ text: p => p ? JSON.stringify(rows) : undefined }); await expect(readBitstampSourceHistory(request(), h.deps)).rejects.toMatchObject({ code: expect.stringMatching(/invalid|size/) });
  });
  it.each(['01', '-1', '1.5', '1e3', '', '9'.repeat(257), null, true])('rejects malformed native ID %j', async id => {
    await expect(readBitstampSourceHistory(request(), setup({ rows: [row({ id })] }).deps)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each(['2026-02-30 00:00:00', '2026-09-28T01:02:03Z', '2026-09-28 24:00:00', '2026-09-28 01:60:00', '2026-09-28 01:00:60', '2026-09-28 01:00:00.1234567', null, 1780000000000])('rejects malformed source time without treating it as an epoch: %j', async datetime => {
    await expect(readBitstampSourceHistory(request(), setup({ rows: [row({ datetime })] }).deps)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each([[market(), market()], [market({ market_type: 'PERPETUAL' })], [market({ base_currency: 'ETH' })], [market({ name: 'ETH/USD' })], [market({ market_symbol: '../balance' })], { market: market() }])('rejects ambiguous native market proof: %j', async markets => {
    const h = setup({ markets }); await expect(readBitstampSourceHistory(request(), h.deps)).rejects.toMatchObject({ code: 'invalid' }); expect(h.calls).toHaveLength(1);
  });
  it.each([true, false])('rejects duplicate JSON keys before public/private parsing: %s', async privateRequest => {
    const h = setup({ text: p => p === privateRequest ? (p ? JSON.stringify([row()]).replace('"type":"2"','"type":"2","type":"1"') : JSON.stringify([market()]).replace('"market_type":"SPOT"','"market_type":"SPOT","market_type":"SPOT"')) : undefined });
    await expect(readBitstampSourceHistory(request(), h.deps)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each(['missing', 'invalid', 'body', 'type', 'encoding'])('rejects response authentication damage: %s', async mode => {
    const h = setup({ response: (url, _init, bytes, headers) => {
      if (url.pathname === paths.records) {
        if (mode === 'missing') delete headers['x-server-auth-signature'];
        if (mode === 'invalid') headers['x-server-auth-signature'] = 'a'.repeat(64);
        if (mode === 'body') bytes = Buffer.from('[]');
        if (mode === 'type') headers['content-type'] = 'application/json; charset=utf-8';
        if (mode === 'encoding') headers['content-encoding'] = 'gzip';
      }
      return new Response(new Uint8Array(bytes), { headers });
    }});
    await expect(readBitstampSourceHistory(request(), h.deps)).rejects.toMatchObject({ code: 'invalid' });
  });
  it('verifies exact response content-type and bytes including whitespace, Unicode and uppercase signature', async () => {
    const h = setup({ text: p => p ? ` \n${JSON.stringify([row({ label: '한글' })])}\n` : undefined, response: (url, init, bytes, headers) => {
      if (url.pathname === paths.records) { headers['content-type'] = 'application/json; charset=UTF-8'; headers['x-server-auth-signature'] = signResponse(bytes, init, headers['content-type']).toUpperCase(); }
      return new Response(new Uint8Array(bytes), { headers });
    }}); expect((await readBitstampSourceHistory(request(), h.deps)).records).toHaveLength(1);
  });
  it.each(['apiKey', 'secret', 'requestSignature', 'mixedSignature', 'sensitiveField'])('never exports reflected credentials: %s', async mode => {
    const h = setup({ response: (url, init, bytes, headers) => {
      if (url.pathname === paths.records) {
        let value = mode === 'apiKey' ? request().credentials.apiKey : mode === 'secret' ? request().credentials.secret : new Headers(init.headers).get('x-auth-signature');
        if (mode === 'mixedSignature') value = value!.split('').map((x,i)=>i%2?x.toUpperCase():x.toLowerCase()).join('');
        bytes = Buffer.from(JSON.stringify([row(mode === 'sensitiveField' ? { nested: { 'X-Server-Auth-Signature': 'any' } } : { note: value })])); headers['x-server-auth-signature'] = signResponse(bytes, init);
      }
      return new Response(new Uint8Array(bytes), { headers });
    }}); await expect(readBitstampSourceHistory(request(), h.deps)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each([401,403,429,500])('does not retry HTTP %s', async status => {
    const h = setup({ response: (_url,_init,bytes,headers) => new Response(new Uint8Array(bytes),{status,headers}) });
    await expect(readBitstampSourceHistory(request(), h.deps)).rejects.toMatchObject({ code: status === 429 ? 'rate' : status < 500 ? 'credentials' : 'unavailable' }); expect(h.calls).toHaveLength(1);
  });
  it.each([0,1])('stops before HTTP on budget denial at call %s', async index => {
    const h = setup(); h.budget.mockImplementation(async () => ({ ok: h.budget.mock.calls.length <= index }));
    await expect(readBitstampSourceHistory(request(), h.deps)).rejects.toMatchObject({ code:'rate' }); expect(h.calls).toHaveLength(index);
  });
  it('uses the production provider budget for both requests', async () => {
    const h = setup(); delete h.deps.requestBudget; const limiter = {} as ReturnType<typeof rates.getExchangeRequestRateLimit>; vi.spyOn(rates,'getExchangeRequestRateLimit').mockReturnValue(limiter);
    const limit = vi.spyOn(rates,'checkRateLimit').mockResolvedValue({ok:true,limit:100,remaining:98,reset:NOW});
    await readBitstampSourceHistory(request(),h.deps); expect(limit.mock.calls).toEqual([['exchange:bitstamp',limiter],['exchange:bitstamp',limiter]]);
  });
  it.each([{ownerId:other},{readOnlyConfirmation:false},{symbol:'BTC/USD:USD'},{startDate:'2026-09-29'},{startDate:'2026-08-29'},{startDate:'2026-09-30'},{endDate:'2026-02-30'}])('rejects request before any network: %j', async patch => {
    const h=setup(); await expect(readBitstampSourceHistory({...request(),...patch},h.deps)).rejects.toBeDefined(); expect(h.fetcher).not.toHaveBeenCalled();
  });
  it('rechecks rolling retention after budget waiting and signs with the actual send timestamp',async()=>{
    const h=setup(); let current=Date.parse('2026-09-29T14:59:59.999Z'); h.deps.now=()=>current;
    h.budget.mockImplementation(async()=>{ if(h.budget.mock.calls.length===2)current+=2; return {ok:true}; });
    await expect(readBitstampSourceHistory({...request(),startDate:'2026-08-31'},h.deps)).rejects.toMatchObject({code:'input'}); expect(h.calls).toHaveLength(1);
    expect(()=>bitstampSourceHistoryTimeRange({...request(),startDate:'2026-08-31'},current)).toThrow();
  });
  it.each(['declared','stream','row','result'])('bounds %s bytes', async mode=>{
    const h=setup(mode==='row'?{rows:[row({padding:'가'.repeat(16_000),more:'가'.repeat(16_000)})]}:mode==='result'?{rows:Array.from({length:100},(_,i)=>row({id:String(i),padding:'x'.repeat(16_000),more:'x'.repeat(5_000)}))}:{response:(_u,_i,b,headers)=>new Response(mode==='stream'?'x'.repeat(3*1024*1024+1):new Uint8Array(b),{headers:{...headers,...(mode==='declared'?{'content-length':String(3*1024*1024+1)}:{})}})});
    await expect(readBitstampSourceHistory(request(),h.deps)).rejects.toMatchObject({code:'size'});
  });
  it('aborts immediately and cancels a late response without followup private HTTP', async()=>{
    const h=setup(), controller=new AbortController(); h.deps.signal=controller.signal; controller.abort(); await expect(readBitstampSourceHistory(request(),h.deps)).rejects.toMatchObject({code:'aborted'}); expect(h.calls).toHaveLength(0);
    const h2=setup(), c2=new AbortController(), cancel=vi.fn(); h2.deps.signal=c2.signal;
    let finish!:(r:Response)=>void; h2.fetcher.mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
    const pending=readBitstampSourceHistory(request(),h2.deps); const rejection=expect(pending).rejects.toMatchObject({code:'aborted'}); await Promise.resolve(); await Promise.resolve(); c2.abort(); await rejection;
    finish(new Response(new ReadableStream({cancel}))); await Promise.resolve(); await Promise.resolve(); expect(cancel).toHaveBeenCalledOnce();
  });
  it('ends the overall deadline while budget is pending and never sends afterward', async()=>{
    vi.useFakeTimers(); const h=setup(); let finish!:(x:{ok:boolean})=>void; h.budget.mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
    const pending=readBitstampSourceHistory(request(),h.deps), rejection=expect(pending).rejects.toMatchObject({code:'timeout'});
    await vi.advanceTimersByTimeAsync(30_001); await rejection; finish({ok:true}); await Promise.resolve(); expect(h.fetcher).not.toHaveBeenCalled();
  });
  it.each(['projection','source','market','scope','ids','time','type','selfTrade','numberPath'])('rejects export tampering: %s',async mode=>{
    const r=await readBitstampSourceHistory(request(),setup().deps);
    if(mode==='projection')r.records[0].fee='2'; if(mode==='source')r.records[0].rawJson=r.records[0].rawJson.replace('0.123456789123456789','0.2');
    if(mode==='market')r.market.quote='EUR'; if(mode==='scope')r.scope.sinceTimestamp++; if(mode==='ids')r.records.push(r.records[0]); if(mode==='time')r.records[0].timestamp=NOW as unknown as null;
    if(mode==='type')r.records[0].typeRaw='1'; if(mode==='selfTrade')r.records[0].selfTradeRaw=true; if(mode==='numberPath')r.market.jsonNumberPaths=['/not-present'];
    expect(bitstampSourceHistoryResultSchema.safeParse(r).success).toBe(false); expect(()=>bitstampSourceHistoryJson(r)).toThrow(); expect(()=>bitstampSourceHistoryCsv(r)).toThrow();
  });
});
