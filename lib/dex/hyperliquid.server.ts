import 'server-only';
import { z } from 'zod';
import { HYPERLIQUID_INFO_URL, HYPERLIQUID_MAX_FILLS, HYPERLIQUID_VERSION, hyperliquidRequestSchema, hyperliquidScopeSchema, hyperliquidResultSchema, hyperliquidTokenSchema, hyperliquidFillSchema, hyperliquidBalanceSchema, hyperliquidTimeRange, type HyperliquidResult } from './hyperliquid';

export class HyperliquidReadError extends Error {}
const invalid = () => new HyperliquidReadError('하이퍼리퀴드 응답의 자산·수량·기간을 확인하지 못했어요. 이번 자료는 반영하지 않았어요.');
class ExactNumber { constructor(readonly source: string) {} }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof ExactNumber) throw invalid();
  return value as Record<string, unknown>;
}
function scalar(value: unknown): string { if (value instanceof ExactNumber) return value.source; if (typeof value !== 'string') throw invalid(); return value; }
function integer(value: unknown) { const source = scalar(value); if (!/^\d{1,16}$/.test(source)) throw invalid(); const n = Number(source); if (!Number.isSafeInteger(n)) throw invalid(); return n; }
function array(value: unknown, max: number): unknown[] { if (!Array.isArray(value) || value.length > max) throw invalid(); return value; }
function raw(value: Record<string, unknown>) {
  const paths: string[] = [];
  function walk(v: unknown, path: string, depth: number): unknown {
    if (depth > 12) throw invalid();
    if (v instanceof ExactNumber) { paths.push(path); return v.source; }
    if (Array.isArray(v)) return v.map((entry, i) => walk(entry, `${path}/${i}`, depth + 1));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([key, entry]) => [key, walk(entry, `${path}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, depth + 1)]));
    return v;
  }
  return { rawJson: JSON.stringify(walk(value, '', 0)), jsonNumberPaths: paths };
}
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new HyperliquidReadError('하이퍼리퀴드 조회 시간이 초과됐어요. 잠시 후 다시 조회해 주세요.'));
    if (signal.aborted) { void promise.catch(() => {}); abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    promise.then((v) => { signal.removeEventListener('abort', abort); resolve(v); }, (e) => { signal.removeEventListener('abort', abort); reject(e); });
  });
}
/** Three fixed public info reads. No signing, private key, arbitrary URL or trading endpoint. */
export async function readHyperliquid(rawRequest: unknown, deps: {
  expectedOwnerId: string; fetch?: typeof fetch; now?: () => number; signal?: AbortSignal;
  requestBudget?: () => Promise<{ ok: boolean }>;
}): Promise<HyperliquidResult> {
  const input = hyperliquidRequestSchema.safeParse(rawRequest);
  if (!input.success || input.data.ownerId !== deps.expectedOwnerId) throw new HyperliquidReadError('로그인 계정과 하이퍼리퀴드 공개 주소를 확인해 주세요.');
  const now = deps.now ?? Date.now, request = input.data, range = hyperliquidTimeRange(request, now());
  if (!range) throw new HyperliquidReadError('한국 시간으로 오늘 이전의 날짜를 최대 31일 골라 주세요.');
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 30_000);
  const signal = deps.signal ? AbortSignal.any([controller.signal, deps.signal]) : controller.signal;
  let calls = 0, bytes = 0;
  async function info(type: 'spotMeta' | 'userFillsByTime' | 'spotClearinghouseState') {
    if (++calls > 3 || signal.aborted) throw invalid();
    if (deps.requestBudget && !(await bounded(deps.requestBudget(), signal)).ok) throw new HyperliquidReadError('공개 주소 조회 요청이 많았어요. 1분 뒤 다시 조회해 주세요.');
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
    const body = type === 'spotMeta' ? { type } : type === 'spotClearinghouseState' ? { type, user: request.address } : { type, user: request.address, ...range, aggregateByTime: false };
    const response = await bounded((deps.fetch ?? fetch)(HYPERLIQUID_INFO_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store', credentials: 'omit', redirect: 'error', signal: requestSignal }), requestSignal);
    if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new HyperliquidReadError('하이퍼리퀴드에서 자료를 받지 못했어요. 잠시 후 다시 조회해 주세요.'); }
    const reader = response.body?.getReader(); if (!reader) throw invalid();
    let size = 0, text = ''; const decoder = new TextDecoder('utf-8', { fatal: true });
    try { while (true) {
      const chunk = await bounded(reader.read(), requestSignal); if (chunk.done) break;
      bytes += chunk.value.byteLength; size += chunk.value.byteLength;
      if (size > 2 * 1024 * 1024 || bytes > 6 * 1024 * 1024) throw new HyperliquidReadError('응답이 이번 조회 한도를 넘었어요. 조회 기간을 짧게 골라 주세요.');
      text += decoder.decode(chunk.value, { stream: true });
    } text += decoder.decode(); } finally { void reader.cancel().catch(() => {}); }
    let nodes = 0;
    return JSON.parse(text, (key: string, value: unknown, context?: { source?: string }) => {
      if (++nodes > 150_000 || ['__proto__', 'constructor', 'prototype'].includes(key)) throw invalid();
      if (typeof value !== 'number') return value;
      if (!context?.source || context.source.length > 128) throw invalid();
      return new ExactNumber(context.source);
    }) as unknown;
  }
  try {
    const meta = object(await info('spotMeta'));
    const tokens = new Map<number, z.infer<typeof hyperliquidTokenSchema>>();
    for (const entry of array(meta.tokens, 20_000)) {
      const row = object(entry); const token = hyperliquidTokenSchema.parse({ index: integer(row.index), tokenId: scalar(row.tokenId), name: scalar(row.name), weiDecimals: integer(row.weiDecimals), szDecimals: integer(row.szDecimals) });
      if (tokens.has(token.index)) throw invalid(); tokens.set(token.index, token);
    }
    const pairs = new Map<string, { index: number; base: z.infer<typeof hyperliquidTokenSchema>; quote: z.infer<typeof hyperliquidTokenSchema> }>();
    for (const entry of array(meta.universe, 20_000)) {
      const row = object(entry), ix = integer(row.index), name = scalar(row.name), ids = array(row.tokens, 2);
      if (ids.length !== 2 || (ix === 0 ? name !== 'PURR/USDC' : name !== `@${ix}`)) throw invalid();
      const base = tokens.get(integer(ids[0])), quote = tokens.get(integer(ids[1]));
      if (!base || !quote || base.index === quote.index || pairs.has(name)) throw invalid();
      pairs.set(name, { index: ix, base, quote });
    }
    const source = array(await info('userFillsByTime'), 2000), fillsFetchedAt = new Date(now()).toISOString();
    const records: HyperliquidResult['records'] = [], seen = new Map<string, string>();
    let nonSpotExcluded = 0, outsideRangeExcluded = 0, duplicateRows = 0, displayLimitExcluded = 0;
    for (const entry of source) {
      const row = object(entry), coin = scalar(row.coin), pair = pairs.get(coin);
      if (!pair) { if (coin.startsWith('@') || coin.includes('/')) throw invalid(); nonSpotExcluded++; continue; }
      const timestamp = integer(row.time);
      if (timestamp < range.startTime || timestamp > range.endTime) { outsideRangeExcluded++; continue; }
      const id = scalar(row.tid), sourceId = `hyperliquid:${request.address}:${timestamp}:${coin}:${id}`;
      const fill = hyperliquidFillSchema.parse({
        ...raw(row), sourceId, coin, pairIndex: pair.index, base: pair.base, quote: pair.quote, id, orderId: scalar(row.oid), timestamp,
        transactionHash: scalar(row.hash), side: scalar(row.side) === 'A' ? 'sell' : scalar(row.side) === 'B' ? 'buy' : null,
        price: scalar(row.px), amount: scalar(row.sz), fee: scalar(row.fee), feeToken: scalar(row.feeToken),
        builderFee: row.builderFee === undefined ? null : scalar(row.builderFee), feeIncludesBuilderFee: true, normalization: 'source-fields-unverified',
      });
      if (seen.has(sourceId)) { if (seen.get(sourceId) !== fill.rawJson) throw invalid(); duplicateRows++; continue; }
      seen.set(sourceId, fill.rawJson);
      if (records.length === HYPERLIQUID_MAX_FILLS) { displayLimitExcluded++; continue; }
      records.push(fill);
    }
    const state = object(await info('spotClearinghouseState')), balancesFetchedAt = new Date(now()).toISOString();
    const balanceIds = new Set<number>();
    const balances = array(state.balances, 500).map((entry) => {
      const row = object(entry), token = tokens.get(integer(row.token));
      if (!token || token.name !== scalar(row.coin) || balanceIds.has(token.index)) throw invalid();
      balanceIds.add(token.index);
      return hyperliquidBalanceSchema.parse({ ...raw(row), token, total: scalar(row.total), hold: scalar(row.hold) });
    });
    const result = hyperliquidResultSchema.parse({ schemaVersion: 1, ownerId: request.ownerId, provider: 'hyperliquid', adapterVersion: HYPERLIQUID_VERSION,
      scope: hyperliquidScopeSchema.parse({ address: request.address, startDate: request.startDate, endDate: request.endDate }), requestedRange: range,
      fetchedAt: new Date(now()).toISOString(), fillsFetchedAt, balancesFetchedAt, records, balances, recordsReceived: source.length,
      nonSpotExcluded, outsideRangeExcluded, duplicateRows, displayLimitExcluded, coverage: 'single-page-latest-10000-unverified',
      balancesCoverage: 'provider-reported-non-atomic', ownership: 'not-verified', valuation: null, taxImport: false });
    if (new TextEncoder().encode(JSON.stringify(result)).byteLength > 2 * 1024 * 1024) throw new HyperliquidReadError('조회 결과가 저장 한도를 넘었어요. 기간을 짧게 골라 주세요.');
    return result;
  } catch (error) { throw error instanceof HyperliquidReadError ? error : invalid(); }
  finally { clearTimeout(timer); }
}
