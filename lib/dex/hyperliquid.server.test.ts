import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { readHyperliquid } from './hyperliquid.server';
import { HYPERLIQUID_INFO_URL, hyperliquidCsv, hyperliquidJson, hyperliquidTimeRange } from './hyperliquid';
const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const now = () => Date.parse('2026-09-09T14:00:00Z');
const request = { ownerId, address: `0x${'a'.repeat(40)}`, startDate: '2026-09-08', endDate: '2026-09-08' };
const token = (index: number, name: string) => ({ index, name, tokenId: `0x${String(index).padStart(32, '0')}`, weiDecimals: 8, szDecimals: 2 });
const metadata = () => ({ tokens: [token(0, 'USDC'), token(1, 'PURR'), token(2, 'UBTC')], universe: [{ name: 'PURR/USDC', index: 0, tokens: [1, 0] }, { name: '@1', index: 1, tokens: [2, 0] }] });
const fill = (extra = {}) => ({ coin: '@1', px: '10.123456789123456789', sz: '0.123456789123456789', side: 'B', time: Date.parse('2026-09-08T01:00:00Z'), fee: '0.001', feeToken: 'USDC', builderFee: '0.0001', tid: '900719925474099312345', oid: '900719925474099398765', hash: `0x${'a'.repeat(64)}`, ...extra });
function setup({ fills = [fill()], meta = metadata(), balance = { balances: [{ coin: 'USDC', token: 0, total: '123456789.123456789', hold: '0.1', entryNtl: '42' }] }, rawFills }: { fills?: unknown; meta?: unknown; balance?: unknown; rawFills?: string } = {}) {
  const fetcher = vi.fn<typeof fetch>(async (url, options) => {
    expect(String(url)).toBe(HYPERLIQUID_INFO_URL);
    expect(options).toMatchObject({ method: 'POST', cache: 'no-store', redirect: 'error', credentials: 'omit' });
    expect(Object.keys(options?.headers ?? {})).toEqual(['Content-Type']);
    const body = JSON.parse(String(options?.body));
    if (body.type !== 'spotMeta') expect(body.user).toBe(request.address);
    if (body.type === 'userFillsByTime') expect(body).toEqual({ type: 'userFillsByTime', user: request.address, ...hyperliquidTimeRange(request, now()), aggregateByTime: false });
    return new Response(body.type === 'userFillsByTime' && rawFills ? rawFills : JSON.stringify(body.type === 'spotMeta' ? meta : body.type === 'userFillsByTime' ? fills : balance));
  });
  return { fetcher, deps: { expectedOwnerId: ownerId, fetch: fetcher, now, requestBudget: vi.fn(async () => ({ ok: true })) } };
}
afterEach(() => vi.useRealTimers());
describe('Hyperliquid public spot account reader', () => {
  it('uses metadata identities, exact source amounts and fee including builder fee', async () => {
    const { deps, fetcher } = setup(); const r = await readHyperliquid(request, deps);
    expect(fetcher).toHaveBeenCalledTimes(3); expect(deps.requestBudget).toHaveBeenCalledTimes(3);
    expect(r.records[0]).toMatchObject({ amount: '0.123456789123456789', id: '900719925474099312345', fee: '0.001', builderFee: '0.0001', feeIncludesBuilderFee: true, base: token(2, 'UBTC'), quote: token(0, 'USDC') });
    expect(r.balances[0]).toMatchObject({ total: '123456789.123456789', hold: '0.1' });
    expect(r).toMatchObject({ taxImport: false, valuation: null, ownership: 'not-verified', coverage: 'single-page-latest-10000-unverified' });
    expect(hyperliquidJson(r)).toContain('900719925474099312345'); expect(hyperliquidCsv(r)).toContain('fee_including_builder');
    expect(hyperliquidCsv(r)).toContain("'123456789.123456789");
  });
  it('preserves unquoted large numeric IDs and their source paths', async () => {
    const rawFills = JSON.stringify([fill()]).replace('"900719925474099312345"', '900719925474099312345');
    const r = await readHyperliquid(request, setup({ rawFills }).deps);
    expect(r.records[0].id).toBe('900719925474099312345'); expect(r.records[0].jsonNumberPaths).toContain('/tid');
    expect(JSON.parse(r.records[0].rawJson).tid).toBe('900719925474099312345');
  });
  it('excludes perpetual/HIP3 and out-of-range fills without inventing a quiet account', async () => {
    const r = await readHyperliquid(request, setup({ fills: [fill(), fill({ coin: 'BTC' }), fill({ coin: 'xyz:XYZ100' }), fill({ time: 1 })] }).deps);
    expect(r).toMatchObject({ recordsReceived: 4, nonSpotExcluded: 2, outsideRangeExcluded: 1 }); expect(r.records).toHaveLength(1);
  });
  it('namespaces a tid by account/time/pair and deduplicates identical source rows', async () => {
    const r = await readHyperliquid(request, setup({ fills: [fill(), fill(), fill({ coin: 'PURR/USDC' })] }).deps);
    expect(r.duplicateRows).toBe(1); expect(new Set(r.records.map((f) => f.sourceId)).size).toBe(2);
  });
  it('fails on conflicting source rows with the same identity', async () => {
    await expect(readHyperliquid(request, setup({ fills: [fill(), fill({ px: '11' })] }).deps)).rejects.toThrow();
  });
  it.each([{ coin: '@9999' }, { coin: 'UBTC/USDC' }, { side: 'X' }, { sz: '-1' }, { feeToken: '' }, { tid: 'unsafe-id' }, { time: 9007199254740992 }])('rejects unresolved spot identities and invalid source fields %j', async (extra) => {
    await expect(readHyperliquid(request, setup({ fills: [fill(extra)] }).deps)).rejects.toThrow();
  });
  it('labels and counts display truncation', async () => {
    const r = await readHyperliquid(request, setup({ fills: Array.from({ length: 501 }, (_, n) => fill({ tid: String(n) })) }).deps);
    expect(r.records).toHaveLength(500); expect(r.displayLimitExcluded).toBe(1); expect(r.coverage).toContain('unverified');
  });
  it('keeps an empty response explicitly incomplete', async () => {
    const r = await readHyperliquid(request, setup({ fills: [], balance: { balances: [] } }).deps);
    expect(r.recordsReceived).toBe(0); expect(r.balances).toEqual([]); expect(r.coverage).toContain('unverified');
  });
  it.each([{ address: 'https://example.com' }, { ownerId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }, { privateKey: 'do-not-accept' }, { startDate: '2026-08-01' }, { endDate: '2026-09-09' }])('rejects invalid scope before a network call %j', async (extra) => {
    const { deps, fetcher } = setup(); await expect(readHyperliquid({ ...request, ...extra }, deps)).rejects.toThrow(); expect(fetcher).not.toHaveBeenCalled();
  });
  it('rejects missing/duplicate balance token identities', async () => {
    await expect(readHyperliquid(request, setup({ balance: { balances: [{ coin: 'BTC', token: 2, total: '1', hold: '0' }] } }).deps)).rejects.toThrow();
    const meta = metadata(); meta.tokens.push(token(2, 'UBTC'));
    await expect(readHyperliquid(request, setup({ meta }).deps)).rejects.toThrow();
  });
  it('rejects budget denial, upstream errors and oversized bodies', async () => {
    const { deps, fetcher } = setup(); deps.requestBudget.mockResolvedValue({ ok: false });
    await expect(readHyperliquid(request, deps)).rejects.toThrow(); expect(fetcher).not.toHaveBeenCalled();
    for (const response of [new Response('upstream-private-detail', { status: 429 }), new Response(' '.repeat(2 * 1024 * 1024 + 1))]) {
      await expect(readHyperliquid(request, { ...deps, requestBudget: undefined, fetch: vi.fn(async () => response) })).rejects.not.toThrow('upstream-private-detail');
    }
  });
  it('aborts even a mocked transport that ignores its signal', async () => {
    vi.useFakeTimers(); const stalled = readHyperliquid(request, { expectedOwnerId: ownerId, now, fetch: vi.fn(() => new Promise<Response>(() => {})) });
    // An explicit external abort is deterministic under Node's native AbortSignal.timeout implementation.
    const controller = new AbortController(); const bounded = readHyperliquid(request, { expectedOwnerId: ownerId, now, signal: controller.signal, fetch: vi.fn(() => new Promise<Response>(() => {})) });
    const check = expect(bounded).rejects.toThrow(); controller.abort(); await check;
    const checkGlobal = expect(stalled).rejects.toThrow(); await vi.advanceTimersByTimeAsync(30_001); await checkGlobal;
  });
});
