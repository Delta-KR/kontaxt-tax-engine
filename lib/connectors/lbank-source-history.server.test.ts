import { createHash, createHmac } from 'node:crypto';
import Papa from 'papaparse';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readLbankSourceHistory, type LbankSourceHistoryDependencies } from './lbank-source-history.server';
import { LBANK_SOURCE_LIMITS, lbankSourceHistoryJson, lbankSourceHistoryCsv, lbankSourceHistoryResultSchema, lbankSourceHistoryRequestSchema, lbankSourceHistoryMatchesRequest, lbankSourceHistoryTimeRange } from './lbank-source-history';
import * as transport from './https-source-transport.server';
import * as rates from '@/lib/rate-limit';

const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const NOW = Date.parse('2026-09-29T01:00:00Z'), echo = '1234567890AbCdEfGhIjKlMnOpQrStUvWxYz';
const request = () => ({ ownerId: owner, exchangeSlug: 'lbank' as const, symbol: 'BTC/USDT', startDate: '2026-09-28', endDate: '2026-09-28', credentials: { apiKey: 'synthetic-lbank-api-key', secret: 'synthetic-lbank-secret' }, readOnlyConfirmation: true as const });
const market = (patch: Record<string, unknown> = {}) => ({ symbol: 'btc_usdt', quantityAccuracy: '8', priceAccuracy: '8', minTranQua: '0.0001', minOrderAmount: '1', metadata: { numbers: [1.25] }, ...patch });
const row = (patch: Record<string, unknown> = {}) => ({ id: 'da612956ee81297529d695683559516b20fdeba1', orderId: 'cd58b6a0-7afa-47ae-9bbb-3a212bdab3bb', symbol: 'btc_usdt', time: 1772335196000,
  qty: '0.123456789123456789', quoteQty: '12345.6789123456789', price: '100000.000000000001', commission: '-1.23', isBuyer: true, isMaker: false, ...patch });
const paths = { market: '/v2/accuracy.do', records: '/v2/supplement/transaction_history.do' };
type Options = { rows?: unknown; markets?: unknown; text?: (privateRequest: boolean, init: RequestInit) => string | undefined;
  response?: (url: URL, init: RequestInit, body: Uint8Array) => Response | Promise<Response> };
function setup(options: Options = {}) {
  const calls: { url: URL; init: RequestInit; headers: Record<string,string>; body: BodyInit | null | undefined }[] = [];
  const fetcher = vi.fn(async (value: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(value));
    if (url.origin !== 'https://api.lbank.info' || !Object.values(paths).includes(url.pathname) || url.search) throw Error('NETWORK_FORBIDDEN');
    calls.push({ url, init: init!, headers: Object.fromEntries(new Headers(init!.headers)), body: init!.body });
    const privateRequest = url.pathname === paths.records;
    const body = Buffer.from(options.text?.(privateRequest, init!) ?? JSON.stringify({ result: true, error_code: 0, data: privateRequest ? options.rows ?? [row()] : options.markets ?? [market()], ts: NOW }));
    return options.response ? options.response(url, init!, body) : new Response(new Uint8Array(body), { headers: { 'Content-Type': 'application/json' } });
  });
  const budget = vi.fn(async () => ({ ok: true }));
  const deps: LbankSourceHistoryDependencies = { authenticatedOwnerId: owner, now: () => NOW, echostr: () => echo, fetch: fetcher, requestBudget: budget };
  return { calls, fetcher, budget, deps };
}
beforeEach(() => {
  vi.spyOn(transport, 'fetchSourceHttps').mockRejectedValue(new Error('REAL_HTTP_FORBIDDEN'));
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('REAL_HTTP_FORBIDDEN')));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('LBank native source contract', () => {
  it('uses exactly two native reads and independently checked upper-MD5 HmacSHA256 with UTC+8 datetime scope', async () => {
    const h = setup(), q = request(), r = await readLbankSourceHistory(q, h.deps);
    expect(h.calls.map(c => c.url.pathname)).toEqual(Object.values(paths));
    expect(h.calls[0].headers).toEqual({ accept: 'application/json' }); expect(h.calls[0].init.method).toBe('GET'); expect(h.calls[0].body).toBeUndefined();
    const c = h.calls[1], p = Object.fromEntries(new URLSearchParams(String(c.body)));
    expect(c.init.method).toBe('POST'); expect(c.url.search).toBe('');
    expect(c.headers).toMatchObject({ timestamp: String(NOW), echostr: echo, signature_method: 'HmacSHA256', 'content-type': 'application/x-www-form-urlencoded' });
    expect(Object.keys(p).sort()).toEqual(['api_key','endTime','limit','sign','startTime','symbol']);
    expect(p).toMatchObject({ api_key: q.credentials.apiKey, symbol: 'btc_usdt', startTime: '2026-09-27%2023%3A00%3A00', endTime: '2026-09-28%2022%3A59%3A59', limit: '100' });
    const canonical = `api_key=${q.credentials.apiKey}&echostr=${echo}&endTime=2026-09-28%2022%3A59%3A59&limit=100&signature_method=HmacSHA256&startTime=2026-09-27%2023%3A00%3A00&symbol=btc_usdt&timestamp=${NOW}`;
    const md5 = createHash('md5').update(canonical).digest('hex').toUpperCase();
    expect(p.sign).toBe(createHmac('sha256', q.credentials.secret).update(md5).digest('hex'));
    expect(h.budget.mock.calls).toEqual([['lbank'],['lbank']]); expect(r.requestsMade).toBe(2);
    expect(r.credentialFingerprint).toBe(createHash('sha256').update(JSON.stringify([owner, 'lbank', q.credentials.apiKey])).digest('hex'));
    expect(r).toMatchObject({ coverage: 'incomplete', sourceUnit: 'execution', permissionVerification: 'not-verified', taxImport: false, providerHasMore: null, timeBasis: 'native-time-semantics-unverified' });
    expect(r.records[0]).toMatchObject({ timestamp: null, side: 'buy', sourceTimeRaw: '1772335196000', amount: row().qty, quoteAmount: row().quoteQty, price: row().price, fee: '-1.23', feeCurrency: null, isMakerRaw: false });
    expect(c.init.headers).toEqual({}); expect(c.init.body).toBeUndefined(); expect(q.credentials.secret).toBe('synthetic-lbank-secret');
    expect(lbankSourceHistoryMatchesRequest(r, q)).toBe(true); expect(fetch).not.toHaveBeenCalled();
  });
  it('uses native HTTPS for production and never chooses RSA for a long secret', async () => {
    const h=setup(); delete h.deps.fetch; vi.mocked(transport.fetchSourceHttps).mockImplementation(h.fetcher);
    const q=request();q.credentials.secret='HmacSyntheticSecret'.repeat(20);
    await readLbankSourceHistory(q,h.deps);
    expect(transport.fetchSourceHttps).toHaveBeenCalledTimes(2);expect(h.calls[1].headers.signature_method).toBe('HmacSHA256');
    const p=Object.fromEntries(new URLSearchParams(String(h.calls[1].body))),sign=p.sign;delete p.sign;
    const auth={...p,startTime:decodeURIComponent(p.startTime),endTime:decodeURIComponent(p.endTime),echostr:echo,timestamp:String(NOW),signature_method:'HmacSHA256'};
    const md5=createHash('md5').update(Object.keys(auth).sort().map(k=>`${k}=${encodeURIComponent(auth[k as keyof typeof auth])}`).join('&')).digest('hex').toUpperCase();
    expect(sign).toBe(createHmac('sha256',q.credentials.secret).update(md5).digest('hex'));
  });
  it('matches the fixed official SDK encoding oracle for date spaces, colons and API-key punctuation',async()=>{
    const q=request();q.credentials.apiKey='synthetic-key+/:?&=!~*()';const h=setup();await readLbankSourceHistory(q,h.deps);
    const p=Object.fromEntries(new URLSearchParams(String(h.calls[1].body)));
    expect(p.api_key).toBe(q.credentials.apiKey);
    const canonical=`api_key=synthetic-key%2B%2F%3A%3F%26%3D!~*()&echostr=${echo}&endTime=2026-09-28%2022%3A59%3A59&limit=100&signature_method=HmacSHA256&startTime=2026-09-27%2023%3A00%3A00&symbol=btc_usdt&timestamp=${NOW}`;
    const signature=createHmac('sha256',q.credentials.secret).update(createHash('md5').update(canonical).digest('hex').toUpperCase()).digest('hex');
    expect(p.sign).toBe(signature);
    const formBased=canonical.replaceAll('%20','+');expect(p.sign).not.toBe(createHmac('sha256',q.credentials.secret).update(createHash('md5').update(formBased).digest('hex').toUpperCase()).digest('hex'));
  });
  // Captured with actual official APIBase + request.js at 2d045eb26cbf14171815e479ab92f1617846832c
  // and its lockfile Axios 1.6.8 Node transformRequest, using a no-network adapter.
  // These complete wire fixtures catch both signature and form-encoding regressions.
  it.each([
    ['synthetic-lbank-api-key', 'symbol=btc_usdt&startTime=2026-09-27%252023%253A00%253A00&endTime=2026-09-28%252022%253A59%253A59&limit=100&api_key=synthetic-lbank-api-key&sign=249150930470f435f042f2869ef14782ef36be3bb1a45157ca88a3fb2eda2fed'],
    ['synthetic-key+/:?&=!~*()', 'symbol=btc_usdt&startTime=2026-09-27%252023%253A00%253A00&endTime=2026-09-28%252022%253A59%253A59&limit=100&api_key=synthetic-key%2B%2F%3A%3F%26%3D%21%7E*%28%29&sign=54172115386e5619cafb51a439d978c92db5b78e80097691757f6887fc67ba31'],
  ])('matches the executed official Node SDK complete wire for %s', async (apiKey, expectedBody) => {
    const q = request(); q.credentials.apiKey = apiKey;
    const h = setup(); h.deps.echostr = () => '0123456789abcdef0123456789abcdef';
    await readLbankSourceHistory(q, h.deps);
    expect(h.calls[1].body).toBe(expectedBody);
    expect(new URLSearchParams(String(h.calls[1].body)).get('api_key')).toBe(apiKey);
  });
  it('uses a fresh 30–40 character alphanumeric echostr for every read', async () => {
    const h=setup();delete h.deps.echostr;
    await readLbankSourceHistory(request(),h.deps);await readLbankSourceHistory(request(),h.deps);
    expect(h.calls[1].headers.echostr).toMatch(/^[A-Za-z0-9]{30,40}$/);expect(h.calls[3].headers.echostr).not.toBe(h.calls[1].headers.echostr);
  });
  it.each(['short','-'.repeat(32),'x'.repeat(41)])('rejects an invalid echostr without private dispatch: %s',async echostr=>{
    const h=setup();h.deps.echostr=()=>echostr;await expect(readLbankSourceHistory(request(),h.deps)).rejects.toMatchObject({code:'input'});expect(h.fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([true,'true'])('accepts the documented result success form %j',async result=>{
    const h=setup({text:p=>JSON.stringify({result,error_code:'0',data:p?[row()]:[market()]})});expect((await readLbankSourceHistory(request(),h.deps)).records).toHaveLength(1);
  });
  it.each([{},[],{result:true,data:[]},{result:false,error_code:0,data:[]},{result:'TRUE',error_code:0,data:[]},{result:true,error_code:10000,data:[]},{result:true,error_code:0,data:{}},{result:true,error_code:0,data:null}])('rejects malformed/error response envelope %j',async envelope=>{
    const h=setup({text:p=>p?JSON.stringify(envelope):undefined});await expect(readLbankSourceHistory(request(),h.deps)).rejects.toMatchObject({code:'invalid'});
  });
  it.each([true,false,null,undefined])('projects side only from the native boolean while retaining missing values: %j',async isBuyer=>{
    const r=await readLbankSourceHistory(request(),setup({rows:[row({isBuyer,isMaker:isBuyer})]}).deps);
    expect(r.records[0]).toMatchObject({isBuyerRaw:isBuyer??null,isMakerRaw:isBuyer??null,side:typeof isBuyer==='boolean'?isBuyer?'buy':'sell':null});
  });
  it.each([undefined,null,'-1.23','0','+1e-3'])('preserves missing/null/signed economics without deriving: %j',async value=>{
    const r=await readLbankSourceHistory(request(),setup({rows:[row({qty:value,quoteQty:value,price:value,commission:value,time:null,orderId:undefined})]}).deps);
    expect(r.records[0]).toMatchObject({amount:value??null,quoteAmount:value??null,price:value??null,fee:value??null,feeCurrency:null,orderId:null,sourceTimeRaw:null,timestamp:null});
    if(value===undefined)expect(r.records[0].missingFields).toEqual(expect.arrayContaining(['qty','quoteQty','price','commission','orderId']));
  });
  it.each([['qty',''],['quoteQty','broken'],['price',true],['commission',{}],['isBuyer','true'],['isMaker',0],['time',{}],['time',[]],['time','not-time'],['time',true],['time','-1'],['orderId',{}]])('rejects malformed supplied known %s=%j',async(field,value)=>{
    await expect(readLbankSourceHistory(request(),setup({rows:[row({[field]:value})]}).deps)).rejects.toMatchObject({code:'invalid'});
  });
  it.each([undefined,null,'0','1772335196000','99999999999999999999'])('retains native time without execution or local range conversion: %j',async time=>{
    const r=await readLbankSourceHistory(request(),setup({rows:[row({time})]}).deps);expect(r.records[0].sourceTimeRaw).toBe(time??null);expect(r.records[0].timestamp).toBeNull();
  });
  it('preserves exact numeric identifiers/decimals and nested source pointers in JSON and CSV',async()=>{
    const id='9'.repeat(256), source=JSON.stringify(row({id,orderId:id,extra:{'a/b~c':['1.234567890123456789e-8']}})).replaceAll(`"${id}"`,id).replace('"100000.000000000001"','100000.000000000001').replace('"1.234567890123456789e-8"','1.234567890123456789e-8');
    const r=await readLbankSourceHistory(request(),setup({text:p=>p?`{"result":true,"error_code":0,"data":[${source}]}`:undefined}).deps),record=r.records[0];
    expect(record.tradeId).toBe(id);expect(record.orderId).toBe(id);expect(record.price).toBe('100000.000000000001');expect(record.jsonNumberPaths).toEqual(expect.arrayContaining(['/id','/orderId','/time','/price','/extra/a~1b~0c/0']));
    expect(r.market.jsonNumberPaths).toContain('/metadata/numbers/0');expect(JSON.parse(lbankSourceHistoryJson(r))).toEqual(r);
    const csv=Papa.parse<string[]>(lbankSourceHistoryCsv(r)).data,header=csv.findIndex(x=>x[0]==='source_id');expect(csv[header+1][14]).toBe(record.rawJson);expect(csv[header+1][1]).toBe(`'${id}`);
  });
  it.each([0,1,99,100])('preserves the complete page of %i records without any completion claim',async count=>{
    const r=await readLbankSourceHistory(request(),setup({rows:Array.from({length:count},(_,i)=>row({id:String(i)}))}).deps);expect(r.recordsReceived).toBe(count);expect(r.records).toHaveLength(count);expect(r.pageLimitReached).toBe(count===100);expect(r.providerHasMore).toBeNull();expect(r.coverage).toBe('incomplete');
  });
  it('rejects 101 native rows before any truncation',async()=>{await expect(readLbankSourceHistory(request(),setup({rows:Array.from({length:101},(_,i)=>row({id:String(i)}))}).deps)).rejects.toMatchObject({code:'size'});});
  it.each([null,[],{symbol:'btc_usdt'},row({id:''}),row({symbol:'eth_usdt'}),row({symbol:'BTC_USDT'})])('rejects malformed identity or another market: %j',async value=>{
    await expect(readLbankSourceHistory(request(),setup({rows:[value]}).deps)).rejects.toMatchObject({code:'invalid'});
  });
  it('rejects repeated native IDs even with conflicting economics',async()=>{await expect(readLbankSourceHistory(request(),setup({rows:[row(),row({commission:'99'})]}).deps)).rejects.toMatchObject({code:'invalid'});});
  it.each(['id','commission','error_code'])('rejects duplicate JSON key %s',async key=>{
    const h=setup({text:p=>p?`{"result":true,"error_code":0,${key==='error_code'?'"error_code":0,':''}"data":[${JSON.stringify(row()).replace(/}$/,key==='error_code'?'}':`,"${key}":"99"}`)}]}`:undefined});
    await expect(readLbankSourceHistory(request(),h.deps)).rejects.toMatchObject({code:'invalid'});
  });
  it.each([[],[market(),market()],[market({symbol:'eth_usdt'})],[null],[market({symbol:'BTC_USDT'})]].map(markets=>[markets]))('rejects absent, ambiguous or malformed public native pair: %j',async markets=>{
    const h=setup({markets});await expect(readLbankSourceHistory(request(),h.deps)).rejects.toMatchObject({code:'invalid'});expect(h.calls).toHaveLength(1);
  });
  it('keeps leveraged/unknown product metadata as raw proof rather than claiming ordinary spot',async()=>{
    const q=request();q.symbol='BTC3L/USDT';const r=await readLbankSourceHistory(q,setup({markets:[market({symbol:'btc3l_usdt',product_type:'leveraged'})],rows:[row({symbol:'btc3l_usdt'})]}).deps);
    expect(JSON.parse(r.market.rawJson).product_type).toBe('leveraged');expect(r.taxImport).toBe(false);expect(r.economicValidation).toBe('unverified');
  });
  it.each(['key','secret','sign','upper-sign','mixed-sign','sign-key'])('rejects echoed sensitive value %s including generated signature',async kind=>{
    const h=setup({text:(p,init)=>{if(!p)return undefined;const sign=new URLSearchParams(String(init.body)).get('sign')!;const value=kind==='key'?request().credentials.apiKey:kind==='secret'?request().credentials.secret:kind==='upper-sign'?sign.toUpperCase():kind==='mixed-sign'?sign.split('').map((c,i)=>i%2?c.toUpperCase():c).join(''):sign;return JSON.stringify({result:true,error_code:0,data:[row(kind==='sign-key'?{[sign]:1}:{extra:{memo:value}})]});}});
    await expect(readLbankSourceHistory(request(),h.deps)).rejects.toMatchObject({code:'invalid'});
  });
  it.each(['api_key','secret','sign','signature','authorization','refresh_token','__proto__','constructor','prototype'])('rejects unsafe native key %s',async key=>{
    const h=setup({text:p=>p?`{"result":true,"error_code":0,"data":[${JSON.stringify(row()).slice(0,-1)},"${key}":"synthetic"}]}`:undefined});await expect(readLbankSourceHistory(request(),h.deps)).rejects.toMatchObject({code:'invalid'});
  });
  it('validates owner, consent and exact request shape before any HTTP',async()=>{
    const h=setup();for(const q of [{...request(),ownerId:other},{...request(),readOnlyConfirmation:false},{...request(),fromId:'x'}, {...request(),signature_method:'RSA'}, {...request(),startDate:'2026-02-30'}])await expect(readLbankSourceHistory(q,h.deps)).rejects.toMatchObject({code:q.ownerId===other?'owner':'input'});expect(h.fetcher).not.toHaveBeenCalled();
  });
  it.each([{startDate:'2026-09-26'},{startDate:'2026-09-29',endDate:'2026-09-29'},{startDate:'2026-09-29'},{startDate:'2008-01-01',endDate:'2008-01-01'},{startDate:'2026-02-30'}])('rejects invalid, future or >2-day range %j before HTTP',async patch=>{
    const h=setup();await expect(readLbankSourceHistory({...request(),...patch},h.deps)).rejects.toMatchObject({code:'input'});expect(h.fetcher).not.toHaveBeenCalled();
  });
  it('sends exactly two KST days in UTC+8 across a calendar/month boundary without a retention claim',async()=>{
    const q={...request(),startDate:'2024-02-29',endDate:'2024-03-01'};const h=setup(),r=await readLbankSourceHistory(q,h.deps);
    expect(r.scope).toMatchObject({startTime:'2024-02-28 23:00:00',endTime:'2024-03-01 22:59:59'});expect(r.retention).toBe('not-established');
    expect(()=>lbankSourceHistoryTimeRange({...q,startDate:'2023-02-29'},NOW)).toThrow();
  });
  it('fails closed on each private/public provider budget and never schedules a third call',async()=>{
    for(const failAt of [0,1]){const h=setup();let i=0;h.deps.requestBudget=async()=>({ok:i++!==failAt});await expect(readLbankSourceHistory(request(),h.deps)).rejects.toMatchObject({code:'rate'});expect(h.fetcher).toHaveBeenCalledTimes(failAt);}
  });
  it('uses the shared LBank limiter if no provider budget seam is supplied',async()=>{
    const h=setup();delete h.deps.requestBudget;const limiter={} as ReturnType<typeof rates.getExchangeRequestRateLimit>;vi.spyOn(rates,'getExchangeRequestRateLimit').mockReturnValue(limiter);const limit=vi.spyOn(rates,'checkRateLimit').mockResolvedValue({ok:true,remaining:1,reset:0,limit:1});await readLbankSourceHistory(request(),h.deps);expect(limit.mock.calls).toEqual([['exchange:lbank',limiter],['exchange:lbank',limiter]]);
  });
  it.each([[401,'credentials'],[403,'credentials'],[429,'rate'],[500,'unavailable'],[302,'unavailable']])('sanitizes HTTP %i as %s',async(status,code)=>{
    const h=setup({response:(_url,_init,body)=>new Response(new Uint8Array(body),{status:Number(status)})});await expect(readLbankSourceHistory(request(),h.deps)).rejects.toMatchObject({code});
  });
  it('rejects redirected or differently attributed responses',async()=>{
    for(const patch of [{redirected:true},{url:'https://other.test/v2/accuracy.do'}]){const h=setup({response:(_url,_init,body)=>{const r=new Response(new Uint8Array(body));for(const [k,v]of Object.entries(patch))Object.defineProperty(r,k,{value:v});return r;}});await expect(readLbankSourceHistory(request(),h.deps)).rejects.toMatchObject({code:'unavailable'});}
  });
  it('bounds declared and streamed response size, rejects invalid UTF-8',async()=>{
    for(const variant of ['declared','streamed','utf8']){const h=setup({response:()=>variant==='declared'?new Response('[]',{headers:{'content-length':String(LBANK_SOURCE_LIMITS.maxResponseBytes+1)}}):new Response(variant==='streamed'?new Uint8Array(LBANK_SOURCE_LIMITS.maxResponseBytes+1):new Uint8Array([0xff]))});await expect(readLbankSourceHistory(request(),h.deps)).rejects.toMatchObject({code:variant==='utf8'?'invalid':'size'});}
  });
  it('rejects overlarge/deep raw rows instead of partially exporting them',async()=>{
    const h=setup({rows:[row({extra:'x'.repeat(16385)})]});await expect(readLbankSourceHistory(request(),h.deps)).rejects.toMatchObject({code:'size'});
    let nested:unknown='leaf';for(let i=0;i<18;i++)nested={nested};await expect(readLbankSourceHistory(request(),setup({rows:[row({nested})]}).deps)).rejects.toMatchObject({code:'invalid'});
  });
  it('cancels before dispatch and cancels an active source body',async()=>{
    const early=new AbortController();early.abort();const h=setup();h.deps.signal=early.signal;await expect(readLbankSourceHistory(request(),h.deps)).rejects.toMatchObject({code:'aborted'});expect(h.fetcher).not.toHaveBeenCalled();
    const active=new AbortController(),cancel=vi.fn();const s=setup({response:()=>new Response(new ReadableStream({start(c){c.enqueue(new Uint8Array([91]));queueMicrotask(()=>active.abort());},cancel}))});s.deps.signal=active.signal;await expect(readLbankSourceHistory(request(),s.deps)).rejects.toMatchObject({code:'aborted'});expect(cancel).toHaveBeenCalled();
  });
  it('honors the whole-operation timeout, cancels late responses and cleans signed request credentials',async()=>{
    vi.useFakeTimers();let resolve!:(r:Response)=>void;const h=setup({response:(url,_init,body)=>url.pathname===paths.market?new Response(new Uint8Array(body)):new Promise<Response>(done=>{resolve=done;})});const pending=readLbankSourceHistory(request(),h.deps);const check=expect(pending).rejects.toMatchObject({code:'timeout'});await vi.advanceTimersByTimeAsync(30_000);await check;
    expect(h.calls[1].init.headers).toEqual({});expect(h.calls[1].init.body).toBeUndefined();const cancel=vi.fn();resolve(new Response(new ReadableStream({cancel})));await Promise.resolve();await Promise.resolve();expect(cancel).toHaveBeenCalled();expect(vi.getTimerCount()).toBe(0);
  });
  it('sanitizes transport errors and rejects clock changes before signing',async()=>{
    const h=setup();h.deps.fetch=async()=>{throw Error('signed URL synthetic-secret')};const e=await readLbankSourceHistory(request(),h.deps).catch(e=>e);expect(e.code).toBe('unavailable');expect(e.message).not.toMatch(/synthetic-secret|signed URL/);expect(e.cause).toBeUndefined();
    const c=setup();let n=0;c.deps.now=()=>n++===0?NOW:NOW-1;await expect(readLbankSourceHistory(request(),c.deps)).rejects.toMatchObject({code:'timeout'});expect(c.fetcher).not.toHaveBeenCalled();
  });
  it.each(['owner','symbol','range','pair','price','side','time','unit','pointer','number-pointer','missing','duplicate'])('blocks %s export/projection tampering',async kind=>{
    const r=await readLbankSourceHistory(request(),setup().deps);
    if(kind==='owner')r.ownerId=other;
    if(kind==='symbol')r.scope.symbol='ETH/USDT';
    if(kind==='range')r.scope.endTime='2026-09-28 00:00:00';
    if(kind==='pair')r.market.symbol='eth_usdt';
    if(kind==='price')r.records[0].price='1';
    if(kind==='side')r.records[0].side='sell';
    if(kind==='time')Object.assign(r.records[0],{timestamp:NOW});
    if(kind==='unit')Object.assign(r.records[0],{feeCurrency:'BTC'});
    if(kind==='pointer')r.records[0].sourcePointer='/data/99';
    if(kind==='number-pointer')r.records[0].jsonNumberPaths.push('/symbol');
    if(kind==='missing')r.records[0].missingFields.push('price');
    if(kind==='duplicate'){r.records.push(structuredClone(r.records[0]));r.recordsReceived=2;}
    if(kind==='owner'){expect(lbankSourceHistoryMatchesRequest(r,request())).toBe(false);return;}
    expect(lbankSourceHistoryResultSchema.safeParse(r).success).toBe(false);expect(()=>lbankSourceHistoryJson(r)).toThrow();expect(()=>lbankSourceHistoryCsv(r)).toThrow();
  });
  it('rejects credentials echoed in request scope without network',async()=>{
    const q=request();q.credentials.apiKey=q.ownerId;expect(lbankSourceHistoryRequestSchema.safeParse(q).success).toBe(false);const h=setup();await expect(readLbankSourceHistory(q,h.deps)).rejects.toMatchObject({code:'input'});expect(h.fetcher).not.toHaveBeenCalled();
  });
});
