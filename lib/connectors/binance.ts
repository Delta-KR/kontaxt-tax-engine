import 'server-only';
import { fetchSourceHttps, HttpsSourceTransportError } from './https-source-transport.server';
import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { FIAT_LIKE_QUOTES, type ParsedTransaction } from '@/lib/engine/types';
import { checkRateLimit, getExchangeRequestRateLimit } from '@/lib/rate-limit';
import { BINANCE_MAX_TRADES, DAY_MS } from './binance-input';
import { assertBinanceReadOnly } from './binance-permissions';

// Official contracts checked 2026-09-08:
// https://developers.binance.com/docs/binance-spot-api-docs/rest-api/account-endpoints
// https://developers.binance.com/docs/wallet/account/api-key-permission
// myTrades requires symbol. Time bounds cannot be combined with fromId.
const ORIGIN = 'https://api.binance.com';
const MAX_REQUESTS = 60;
const DEADLINE_MS = 45_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const PAGE_SIZE = 1000;

export type BinanceImportErrorCode =
  | 'credentials' | 'read_only' | 'restricted' | 'rate_limit'
  | 'timeout' | 'too_large' | 'invalid_response' | 'symbol' | 'unavailable';

const MESSAGES: Record<BinanceImportErrorCode, string> = {
  credentials: '바이낸스 API 키를 확인하지 못했어요. 키·시크릿·IP 허용 설정과 유효기간을 확인해 주세요.',
  read_only: '읽기 전용 키가 필요해요. 읽기 권한만 켜고 거래·이체·출금 권한을 끈 새 키로 시도해 주세요.',
  restricted: '현재 서버에서 바이낸스 API에 접근할 수 없어요. 기존 내역을 보존하고 잠시 후 현물 API로 다시 시도해 주세요.',
  rate_limit: '바이낸스 조회 한도에 도달했어요. 이번 내역은 저장하지 않았어요. 잠시 후 다시 시도해 주세요.',
  timeout: '바이낸스 응답을 기다리다 조회가 중단됐어요. 이번 내역은 저장하지 않았어요. 기간을 줄여 다시 시도해 주세요.',
  too_large: '이 기간의 거래를 한 번에 모두 가져올 수 없어요. 이번 내역은 저장하지 않았어요. 기존 내역을 보존하고 기간을 줄여 현물 API로 다시 시도해 주세요.',
  invalid_response: '바이낸스 응답에서 거래 정보를 확인하지 못했어요. 이번 내역은 저장하지 않았어요. 기존 내역을 보존하고 잠시 후 현물 API로 다시 시도해 주세요.',
  symbol: '바이낸스에서 이 현물 거래쌍을 확인하지 못했어요. BTCUSDT처럼 입력해 주세요. 상장폐지된 거래쌍은 CSV를 원자료로 따로 보관해 주세요. 기존 API 장부에는 CSV를 추가할 수 없어요.',
  unavailable: '바이낸스 조회를 완료하지 못했어요. 이번 내역은 저장하지 않았어요. 잠시 후 다시 시도해 주세요.',
};

/** Contains only a fixed public message; never provider bodies, headers or URLs. */
export class BinanceImportError extends Error {
  constructor(readonly code: BinanceImportErrorCode) {
    super(MESSAGES[code]);
    this.name = 'BinanceImportError';
  }
}

const safeId = z.union([
  z.number().int().nonnegative().safe().transform(String),
  z.string().regex(/^\d{1,20}$/),
]);
const asset = z.string().min(1).max(16).regex(/^[A-Z0-9]+$/);
const decimal = z.string().max(80).regex(/^\d+(\.\d+)?$/)
  .transform(Number).refine((n) => Number.isFinite(n) && n >= 0 && n <= 1e15);
const positive = decimal.refine((n) => n > 0);
const tradeSchema = z.object({
  symbol: z.string().min(2).max(32), id: safeId, orderId: safeId,
  price: positive, qty: positive, quoteQty: positive, commission: decimal,
  commissionAsset: asset, time: z.number().int().nonnegative().safe(),
  isBuyer: z.boolean(),
});

interface ImportInput {
  apiKey: string;
  apiSecret: string;
  ownerId: string;
  symbol: string;
  startTime: number;
  endTime: number;
}

/** One request-scoped import. No persistent credentials, jobs, or partial results. */
export async function importBinanceSpotTrades(input: ImportInput): Promise<ParsedTransaction[]> {
  const startedAt = Date.now();
  const operationSignal = AbortSignal.timeout(DEADLINE_MS);
  let requestCount = 0;

  async function get(path: '/sapi/v1/account/apiRestrictions' | '/api/v3/account' |
    '/api/v3/exchangeInfo' | '/api/v3/myTrades', params: Record<string, string>, signed = true): Promise<unknown> {
    if (++requestCount > MAX_REQUESTS) throw new BinanceImportError('too_large');
    if (Date.now() - startedAt >= DEADLINE_MS) throw new BinanceImportError('timeout');
    try {
      const limit = await checkRateLimit('exchange:binance:requests', getExchangeRequestRateLimit());
      if (!limit.ok) throw new BinanceImportError('rate_limit');
      const query = new URLSearchParams(params);
      if (signed) {
        query.set('recvWindow', '5000');
        query.set('timestamp', String(Date.now()));
        query.set('signature', createHmac('sha256', input.apiSecret).update(query.toString()).digest('hex'));
      }
      const response = await (signed ? fetchSourceHttps : fetch)(`${ORIGIN}${path}?${query.toString()}`, {
        method: 'GET', cache: 'no-store', redirect: 'error',
        headers: signed ? { 'X-MBX-APIKEY': input.apiKey } : undefined,
        signal: AbortSignal.any([operationSignal, AbortSignal.timeout(8000)]),
      });
      if (response.status === 418 || response.status === 429) throw new BinanceImportError('rate_limit');
      if (response.status === 451 || response.status === 403) throw new BinanceImportError('restricted');
      if (response.status >= 500) throw new BinanceImportError('unavailable');
      if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
        throw new BinanceImportError('too_large');
      }
      const reader = response.body?.getReader();
      if (!reader) throw new BinanceImportError('invalid_response');
      let bytes = 0;
      const decoder = new TextDecoder();
      let body = '';
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > MAX_RESPONSE_BYTES) throw new BinanceImportError('too_large');
          body += decoder.decode(chunk.value, { stream: true });
        }
        body += decoder.decode();
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      let data: unknown;
      try { data = JSON.parse(body); } catch { throw new BinanceImportError('invalid_response'); }
      const error = z.object({ code: z.number() }).safeParse(data);
      if (!response.ok || (error.success && error.data.code < 0)) {
        const code = error.success ? error.data.code : 0;
        if (code === -1121) throw new BinanceImportError('symbol');
        if (code === -1003 || code === -1015) throw new BinanceImportError('rate_limit');
        if ([-1021, -1022, -2014, -2015].includes(code) || response.status === 401) {
          throw new BinanceImportError('credentials');
        }
        throw new BinanceImportError('unavailable');
      }
      // Keep margin beneath the shared IP minute weight. No retries after throttling.
      const used = Number(response.headers.get('x-mbx-used-weight-1m'));
      if (used >= 5000) throw new BinanceImportError('rate_limit');
      return data;
    } catch (error) {
      if (error instanceof BinanceImportError) throw error;
      if (error instanceof HttpsSourceTransportError) throw new BinanceImportError(
        error.code === 'size' ? 'too_large' : error.code === 'timeout' ? 'timeout' : 'unavailable',
      );
      if (operationSignal.aborted || (error instanceof Error &&
        ['AbortError', 'TimeoutError'].includes(error.name))) throw new BinanceImportError('timeout');
      throw new BinanceImportError('unavailable');
    }
  }

  if (!assertBinanceReadOnly(await get('/sapi/v1/account/apiRestrictions', {}))) throw new BinanceImportError('read_only');
  // canTrade/canWithdraw describe the ACCOUNT, not permissions of this API key.
  const account = z.object({ uid: safeId }).safeParse(await get('/api/v3/account', { omitZeroBalances: 'true' }));
  if (!account.success) throw new BinanceImportError('invalid_response');
  const accountId = createHash('sha256').update(`kontaxt:binance:${input.ownerId}:${account.data.uid}`).digest('hex');
  const market = z.object({ symbols: z.array(z.object({
    symbol: z.string(), baseAsset: asset, quoteAsset: asset,
  })).max(1) }).safeParse(await get('/api/v3/exchangeInfo', { symbol: input.symbol }, false));
  const pair = market.success ? market.data.symbols[0] : undefined;
  if (!pair || pair.symbol !== input.symbol) throw new BinanceImportError('symbol');

  const transactions: ParsedTransaction[] = [];
  const seen = new Set<string>();
  async function collect(startTime: number, endTime: number): Promise<void> {
    const page = z.array(tradeSchema).max(PAGE_SIZE).safeParse(await get('/api/v3/myTrades', {
      symbol: input.symbol, startTime: String(startTime), endTime: String(endTime), limit: String(PAGE_SIZE),
    }));
    if (!page.success || page.data.some((tx) => tx.symbol !== input.symbol ||
      tx.time < startTime || tx.time > endTime)) throw new BinanceImportError('invalid_response');
    // A full time page is not proof of completeness. Split disjoint millisecond
    // ranges instead of skipping equal-time fills or mixing fromId with dates.
    if (page.data.length === PAGE_SIZE) {
      if (startTime === endTime) throw new BinanceImportError('too_large');
      const midpoint = startTime + Math.floor((endTime - startTime) / 2);
      await collect(startTime, midpoint);
      await collect(midpoint + 1, endTime);
      return;
    }
    if (transactions.length + page.data.length > BINANCE_MAX_TRADES) throw new BinanceImportError('too_large');
    for (const tx of page.data) {
      const nativeId = `${input.symbol}:${tx.id}`;
      if (seen.has(nativeId)) throw new BinanceImportError('invalid_response');
      seen.add(nativeId);
      transactions.push({
        id: createHash('sha256').update(`${accountId}:${nativeId}`).digest('hex'),
        source: { kind: 'api', tradeId: tx.id, orderId: tx.orderId,
          market: `${pair!.baseAsset}/${pair!.quoteAsset}`, accountId },
        date: new Date(tx.time), type: tx.isBuyer ? 'BUY' : 'SELL',
        coin: pair!.baseAsset, amount: tx.qty, pricePerUnit: tx.price,
        total: tx.quoteQty, fee: tx.commission, feeCurrency: tx.commissionAsset,
        exchange: 'Binance', quoteCurrency: pair!.quoteAsset,
        ...(!FIAT_LIKE_QUOTES.includes(pair!.quoteAsset) && { isSwap: true }),
      });
    }
  }
  for (let start = input.startTime; start <= input.endTime; start += DAY_MS) {
    await collect(start, Math.min(input.endTime, start + DAY_MS - 1));
  }
  return transactions.sort((a, b) => a.date.getTime() - b.date.getTime() || a.id.localeCompare(b.id));
}
