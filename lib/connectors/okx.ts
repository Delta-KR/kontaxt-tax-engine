import 'server-only';
import { createHash, createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { ParsedTransaction } from '@/lib/engine/types';
import { checkRateLimit, getExchangeRequestRateLimit } from '@/lib/rate-limit';
import { bybitDecimal } from './bybit';
import { OKX_MAX_TRADES, OKX_MAX_ORDERS, okxTimeRange, okxKeySchema, okxSecretSchema, okxPassphraseSchema } from './okx-input';

const ORIGIN = 'https://openapi.okx.com';
const MAX_BYTES = 512 * 1024, TOTAL_BYTES = 4 * 1024 * 1024;
const DEADLINE_MS = 40_000, MAX_REQUESTS = 65;
type ReadPath = '/api/v5/account/config' | '/api/v5/public/instruments' | '/api/v5/trade/fills-history' | '/api/v5/trade/order';
type ErrorCode = 'credentials' | 'access_denied' | 'read_only' | 'identity' | 'scope' | 'type' | 'incomplete' | 'rate_limit' | 'timeout' | 'unavailable';
const messages: Record<ErrorCode, string> = {
  credentials: 'OKX API 키·시크릿·암호 문구를 확인하지 못했어요. 키의 IP 허용 설정과 서버 시각도 확인해 주세요.',
  access_denied: 'OKX가 조회 요청을 거절했어요. 다른 조회도 멈추고 IP·서비스 이용 지역의 접근 제한을 확인해 주세요. 기존 내역은 그대로 있어요.',
  read_only: 'OKX의 읽기 전용 키가 필요해요. 거래·출금 권한이 있거나 권한을 확인하지 못하면 가져오지 않아요.',
  identity: 'OKX 계정이나 계정 모드를 확인하지 못했어요. 현물 모드 또는 선물 모드의 일반 계정·서브계정만 지원하며, 기존 내역은 그대로 있어요.',
  scope: 'BTC-USDT와 최근 30일 안의 기록 생성일을 골라 주세요. 한 번에 최대 7일, 종료 후 72시간이 지난 날짜까지 조회해요.',
  type: '지원하지 않는 주문·수수료가 있어요. 일반 현물 cash 주문만 가져오며, 리베이트·차입 주문·전략 주문은 처리하지 않아요. 기존 내역은 그대로 있어요.',
  incomplete: '이 기간의 OKX 체결과 주문을 모두 확인하지 못했어요. 한 번에 200체결·50주문까지 확인하며, 누락·변경·형식 차이가 있으면 기존 내역을 보존해요. 기간을 줄여 다시 조회해 주세요.',
  rate_limit: 'OKX 조회 한도에 도달했어요. 이번 내역은 저장하지 않았어요. 다른 조회도 멈추고 대기 시간이 지난 뒤 다시 시도해 주세요.',
  timeout: 'OKX 응답을 기다리다 조회가 중단됐어요. 기존 내역은 그대로 있어요. 기간을 줄여 다시 조회해 주세요.',
  unavailable: 'OKX 가져오기를 완료하지 못했어요. 기존 내역은 그대로 있어요. 잠시 후 다시 시도해 주세요.',
};
export class OkxImportError extends Error {
  constructor(readonly code: ErrorCode, readonly retryAt?: number) { super(messages[code]); this.name = 'OkxImportError'; }
}
export function signOkx(timestamp: string, requestPath: string, secret: Buffer): string {
  return createHmac('sha256', secret).update(timestamp + 'GET' + requestPath).digest('base64');
}
const decimal = z.string().max(80).regex(/^\d+(?:\.\d+)?$/);
const signedDecimal = z.string().max(80).regex(/^-?\d+(?:\.\d+)?$/);
const id = z.string().max(40).regex(/^[1-9]\d*$/);
const ms = z.string().max(16).regex(/^[1-9]\d*$/).refine((v) => Number.isSafeInteger(Number(v)));
const text = z.string().max(128);
export function okxDecimal(value: string): number {
  try { return bybitDecimal(value); } catch { throw new OkxImportError('incomplete'); }
}
function parts(value: string) {
  if (!decimal.safeParse(value).success) throw new OkxImportError('incomplete');
  const [whole, fraction = ''] = value.split('.');
  return { coefficient: BigInt(whole + fraction), scale: fraction.length };
}
function plain(coefficient: bigint, scale: number): string {
  const digits = coefficient.toString().padStart(scale + 1, '0');
  return scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}`.replace(/\.?0+$/, '') : digits;
}
/** Multiply source decimals before converting into the existing number-based ledger. */
export function okxTotal(size: string, price: string): number {
  const a = parts(size), b = parts(price);
  return okxDecimal(plain(a.coefficient * b.coefficient, a.scale + b.scale));
}
function sumAtMost(values: string[], maximum: string): boolean {
  const terms = values.map(parts), cap = parts(maximum);
  const scale = Math.max(cap.scale, ...terms.map((value) => value.scale));
  return terms.reduce((sum, value) => sum + value.coefficient * 10n ** BigInt(scale - value.scale), 0n)
    <= cap.coefficient * 10n ** BigInt(scale - cap.scale);
}
const fillSchema = z.object({
  instType: z.literal('SPOT'), instId: z.literal('BTC-USDT'), tradeId: id, ordId: id, billId: id,
  subType: z.string().max(8), side: z.enum(['buy', 'sell']), fillSz: decimal, fillPx: decimal,
  fee: signedDecimal, feeCcy: z.enum(['BTC', 'USDT']), fillPnl: signedDecimal,
  fillTime: ms, ts: ms, execType: z.enum(['T', 'M']), tradeQuoteCcy: z.literal('USDT'),
});
type Fill = z.infer<typeof fillSchema>;
const orderSchema = z.object({
  instType: z.literal('SPOT'), instId: z.literal('BTC-USDT'), ordId: id, side: z.enum(['buy', 'sell']),
  tdMode: z.literal('cash'), category: z.literal('normal'), ordType: z.enum(['market', 'limit']),
  state: z.enum(['filled', 'canceled']), accFillSz: decimal, rebate: z.string().max(80),
  tradeQuoteCcy: z.literal('USDT'),
  algoId: text.optional(), algoClOrdId: text.optional(), attachAlgoClOrdId: text.optional(), source: text.optional(),
  attachAlgoOrds: z.array(z.unknown()).max(0).optional(), linkedAlgoOrd: z.object({ algoId: z.literal('') }).optional(),
});
const configSchema = z.object({ uid: id, mainUid: id, perm: z.string().max(128),
  acctLv: z.enum(['1', '2']), type: z.enum(['0', '1']),
});
export interface OkxImportInput {
  apiKey: string; apiSecret: string; passphrase: string; ownerId: string;
  symbol: 'BTC-USDT'; startTime: number; endTime: number;
}
export interface OkxImportOutput {
  transactions: ParsedTransaction[];
  timing: { fillStart: number | null; fillEnd: number | null; outOfRangeFillCount: number };
}
/** Fixed Global endpoints, signed GET only. No credentials or raw API messages are returned. */
export async function importOkxSpotTrades(input: OkxImportInput): Promise<OkxImportOutput> {
  if (!okxKeySchema.safeParse(input.apiKey).success || !okxSecretSchema.safeParse(input.apiSecret).success ||
    !okxPassphraseSchema.safeParse(input.passphrase).success) throw new OkxImportError('credentials');
  if (!z.string().guid().safeParse(input.ownerId).success || !Number.isSafeInteger(input.startTime) || !Number.isSafeInteger(input.endTime)) throw new OkxImportError('scope');
  const date = (time: number) => new Date(time + 9 * 3_600_000).toISOString().slice(0, 10);
  const range = okxTimeRange({ symbol: input.symbol, startDate: date(input.startTime), endDate: date(input.endTime) });
  if (!range || range.startTime !== input.startTime || range.endTime !== input.endTime) throw new OkxImportError('scope');
  const startedAt = Date.now(), secret = Buffer.from(input.apiSecret, 'utf8');
  const operation = AbortSignal.timeout(DEADLINE_MS);
  let requests = 0, bytes = 0, lastRequestAt = 0;
  const expired = () => { if (operation.aborted || Date.now() - startedAt >= DEADLINE_MS) throw new OkxImportError('timeout'); };
  function retryAt(value: string | null): number {
    const now = Date.now();
    if (value && /^\d+(?:\.\d+)?$/.test(value)) return now + Math.min(86_400_000, Math.max(60_000, Number(value) * 1000));
    const parsed = value ? Date.parse(value) : NaN;
    return Number.isFinite(parsed) ? Math.min(now + 86_400_000, Math.max(now + 60_000, parsed)) : now + 60_000;
  }
  async function read(path: ReadPath, params: Record<string, string> = {}): Promise<unknown> {
    if (++requests > MAX_REQUESTS) throw new OkxImportError('incomplete');
    expired();
    try {
      // Below fills-history's 10 requests / 2 seconds, including other requests.
      const wait = lastRequestAt + 210 - Date.now();
      if (wait > 0) await delay(wait, undefined, { signal: operation });
      const rate = await checkRateLimit('exchange:okx:requests', getExchangeRequestRateLimit());
      if (!rate.ok) throw new OkxImportError('rate_limit', Date.now() + 60_000);
      expired();
      const query = new URLSearchParams(params).toString(), requestPath = `${path}${query ? `?${query}` : ''}`;
      const timestamp = new Date().toISOString();
      lastRequestAt = Date.now();
      const response = await fetch(`${ORIGIN}${requestPath}`, {
        method: 'GET', cache: 'no-store', redirect: 'error',
        ...(path === '/api/v5/public/instruments' ? {} : { headers: {
          'OK-ACCESS-KEY': input.apiKey, 'OK-ACCESS-SIGN': signOkx(timestamp, requestPath, secret),
          'OK-ACCESS-TIMESTAMP': timestamp, 'OK-ACCESS-PASSPHRASE': input.passphrase,
        } }), signal: AbortSignal.any([operation, AbortSignal.timeout(8000)]),
      });
      if (response.status === 403) throw new OkxImportError('access_denied');
      if ([418, 429].includes(response.status)) throw new OkxImportError('rate_limit', retryAt(response.headers.get('retry-after')));
      if (!response.ok) throw new OkxImportError(response.status === 401 ? 'credentials' : 'unavailable');
      if (Number(response.headers.get('content-length')) > MAX_BYTES) throw new OkxImportError('incomplete');
      const reader = response.body?.getReader();
      if (!reader) throw new OkxImportError('incomplete');
      let size = 0, body = '';
      const decoder = new TextDecoder('utf-8', { fatal: true });
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.byteLength; bytes += chunk.value.byteLength;
          if (size > MAX_BYTES || bytes > TOTAL_BYTES) throw new OkxImportError('incomplete');
          expired();
          body += decoder.decode(chunk.value, { stream: true });
        }
        body += decoder.decode();
      } catch (error) {
        if (error instanceof OkxImportError || (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))) throw error;
        throw new OkxImportError('incomplete');
      } finally { await reader.cancel().catch(() => undefined); }
      expired();
      let json: unknown;
      try { json = JSON.parse(body); } catch { throw new OkxImportError('incomplete'); }
      const envelope = z.object({ code: z.string().max(8), data: z.unknown().optional() }).safeParse(json);
      if (!envelope.success) throw new OkxImportError('incomplete');
      if (envelope.data.code !== '0') {
        if (['50011', '50013'].includes(envelope.data.code)) throw new OkxImportError('rate_limit', retryAt(response.headers.get('retry-after')));
        if (/^501\d\d$/.test(envelope.data.code)) throw new OkxImportError('credentials');
        throw new OkxImportError('unavailable');
      }
      return envelope.data.data;
    } catch (error) {
      if (error instanceof OkxImportError) throw error;
      if (operation.aborted || (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))) throw new OkxImportError('timeout');
      throw new OkxImportError('unavailable');
    }
  }
  async function identity() {
    const configs = z.array(configSchema).length(1).safeParse(await read('/api/v5/account/config'));
    if (!configs.success) throw new OkxImportError('identity');
    const config = configs.data[0];
    if (config.perm !== 'read_only') throw new OkxImportError('read_only');
    if (config.type === '0' ? config.uid !== config.mainUid : config.uid === config.mainUid) throw new OkxImportError('identity');
    return config;
  }
  const fingerprint = (rows: Fill[]) => JSON.stringify([...rows].sort((a, b) => a.billId.localeCompare(b.billId)));
  async function page(after?: string): Promise<Fill[]> {
    const parsed = z.array(fillSchema).max(100).safeParse(await read('/api/v5/trade/fills-history', {
      instType: 'SPOT', instId: input.symbol, begin: String(input.startTime), end: String(input.endTime), limit: '100', ...(after ? { after } : {}),
    }));
    if (!parsed.success) throw new OkxImportError('incomplete');
    return parsed.data;
  }
  try {
    const initial = await identity();
    const accountId = createHash('sha256').update(`kontaxt:okx:global:${input.ownerId}:${initial.uid}`).digest('hex');
    const instrument = z.array(z.object({ instType: z.literal('SPOT'), instId: z.literal('BTC-USDT'),
      baseCcy: z.literal('BTC'), quoteCcy: z.literal('USDT'), state: z.literal('live'),
    })).length(1).safeParse(await read('/api/v5/public/instruments', { instType: 'SPOT', instId: input.symbol }));
    if (!instrument.success) throw new OkxImportError('scope');
    const all: Fill[] = [], trades = new Set<string>(), bills = new Set<string>(), orders = new Map<string, Fill[]>();
    let after: string | undefined, firstFingerprint: string | undefined, previousBill: bigint | undefined;
    while (true) {
      const current = await page(after);
      if (firstFingerprint === undefined) firstFingerprint = fingerprint(current);
      if (current.length === 0) break;
      for (const fill of current) {
        const bill = BigInt(fill.billId), time = Number(fill.fillTime), generated = Number(fill.ts);
        if (trades.has(fill.tradeId) || bills.has(fill.billId) || (previousBill !== undefined && bill >= previousBill) ||
          generated < input.startTime || generated > input.endTime || time > startedAt ||
          [input.apiKey, input.apiSecret, input.passphrase].some((credential) => JSON.stringify(fill).includes(credential))) throw new OkxImportError('incomplete');
        if (fill.subType !== (fill.side === 'buy' ? '1' : '2') || Number(fill.fillPnl) !== 0 ||
          (Number(fill.fee) > 0)) throw new OkxImportError('type');
        const amount = okxDecimal(fill.fillSz), price = okxDecimal(fill.fillPx), total = okxTotal(fill.fillSz, fill.fillPx);
        okxDecimal(fill.fee.startsWith('-') ? fill.fee.slice(1) : fill.fee);
        if (amount <= 0 || price <= 0 || total <= 0) throw new OkxImportError('incomplete');
        trades.add(fill.tradeId); bills.add(fill.billId); previousBill = bill;
        all.push(fill);
        const orderFills = orders.get(fill.ordId) ?? [];
        if (orderFills.some((other) => other.side !== fill.side)) throw new OkxImportError('incomplete');
        orderFills.push(fill); orders.set(fill.ordId, orderFills);
        if (all.length > OKX_MAX_TRADES || orders.size > OKX_MAX_ORDERS) throw new OkxImportError('incomplete');
      }
      after = current.at(-1)!.billId;
    }
    for (const [orderId, fills] of orders) {
      const parsed = z.array(orderSchema).length(1).safeParse(await read('/api/v5/trade/order', { instId: input.symbol, ordId: orderId }));
      if (!parsed.success) throw new OkxImportError('type');
      const order = parsed.data[0];
      if (order.ordId !== orderId || order.side !== fills[0].side) throw new OkxImportError('incomplete');
      if ([order.algoId, order.algoClOrdId, order.attachAlgoClOrdId, order.source].some((value) => value !== undefined && value !== '')) throw new OkxImportError('type');
      // Maker sells have a distinct fee/rebate currency contract. Missing values
      // never mean zero; only other cases have a documented no-rebate blank.
      const makerSell = fills.some((fill) => fill.side === 'sell' && fill.execType === 'M');
      if (order.rebate === '' ? makerSell : !decimal.safeParse(order.rebate).success || okxDecimal(order.rebate) !== 0) throw new OkxImportError('type');
      if (okxDecimal(order.accFillSz) <= 0 || !sumAtMost(fills.map((fill) => fill.fillSz), order.accFillSz)) throw new OkxImportError('incomplete');
    }
    if (fingerprint(await page()) !== firstFingerprint) throw new OkxImportError('incomplete');
    if (JSON.stringify(await identity()) !== JSON.stringify(initial)) throw new OkxImportError('identity');
    expired();
    const transactions = all.map((fill): ParsedTransaction => ({
      id: createHash('sha256').update(`${accountId}:${input.symbol}:${fill.tradeId}`).digest('hex'),
      source: { kind: 'api', accountId, market: 'BTC/USDT', tradeId: fill.tradeId, orderId: fill.ordId },
      date: new Date(Number(fill.fillTime)), type: fill.side === 'buy' ? 'BUY' : 'SELL', coin: 'BTC',
      amount: okxDecimal(fill.fillSz), pricePerUnit: okxDecimal(fill.fillPx), total: okxTotal(fill.fillSz, fill.fillPx),
      fee: okxDecimal(fill.fee.startsWith('-') ? fill.fee.slice(1) : fill.fee), feeCurrency: fill.feeCcy,
      quoteCurrency: 'USDT', exchange: 'OKX',
    })).sort((a, b) => a.date.getTime() - b.date.getTime() || a.id.localeCompare(b.id));
    const times = transactions.map((tx) => tx.date.getTime());
    return { transactions, timing: {
      fillStart: times.length ? Math.min(...times) : null, fillEnd: times.length ? Math.max(...times) : null,
      outOfRangeFillCount: times.filter((time) => time < input.startTime || time > input.endTime).length,
    } };
  } finally { secret.fill(0); }
}
