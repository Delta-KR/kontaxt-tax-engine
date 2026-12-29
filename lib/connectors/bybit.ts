import 'server-only';
import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import type { ParsedTransaction } from '@/lib/engine/types';
import { checkRateLimit, getExchangeRequestRateLimit } from '@/lib/rate-limit';
import { BYBIT_MAX_TRADES, BYBIT_MAX_ORDERS, BYBIT_PAIRS, DAY_MS, bybitTimeRange, bybitKeySchema, bybitSecretSchema } from './bybit-input';

const ORIGIN = 'https://api.bybit.com';
const MAX_BYTES = 512 * 1024;
const TOTAL_BYTES = 4 * 1024 * 1024;
const DEADLINE_MS = 40_000;
const MAX_REQUESTS = 90;
const RECV_WINDOW = '5000';
type ReadPath = '/v5/user/query-api' | '/v5/account/info' | '/v5/market/instruments-info' | '/v5/execution/list' | '/v5/order/history' | '/v5/order/realtime';
type ErrorCode = 'credentials' | 'access_denied' | 'read_only' | 'identity' | 'scope' | 'type' | 'incomplete' | 'rate_limit' | 'timeout' | 'unavailable';
const messages: Record<ErrorCode, string> = {
  access_denied: '바이비트가 조회 요청을 거절했어요. IP·서비스 이용 지역의 접근 제한을 확인해 주세요. 과다 조회로 인한 차단일 수도 있으니 다른 조회도 멈추고 최소 10분 뒤 확인해 주세요. 기존 내역은 그대로 있어요.',
  credentials: '바이비트 API 키를 확인하지 못했어요. 시스템 발급 키·시크릿·IP 허용 설정과 서버 시각을 확인해 주세요. RSA 키는 아직 지원하지 않아요.',
  read_only: '현물 조회 권한이 있는 읽기 전용 키가 필요해요. 읽기 전용 상태를 확인하지 못하면 내역을 가져오지 않아요.',
  identity: '바이비트 계정 정보를 확인하지 못했어요. UTA 2.0 또는 UTA 2.0 Pro의 개인 발급 키를 사용해 주세요. 기존 내역은 그대로 있어요.',
  scope: 'BTCUSDT·ETHUSDT·SOLUSDT·XRPUSDT 중 하나와 최근 7개 완료된 날짜의 기간을 골라 주세요. 오늘 거래는 아직 가져오지 않아요.',
  type: '차입 상태가 불명확하거나 지원하지 않는 거래·수수료가 있어요. 일반 현물 주문의 체결만 가져오며, 추가 수수료·음수 리베이트는 아직 처리하지 않아요. 기존 내역은 그대로 있어요.',
  incomplete: '이 기간의 체결과 주문을 모두 확인하지 못했어요. 한 번에 200체결·50주문까지 확인하며, 누락·변경·응답 형식 차이가 있으면 기존 내역을 보존해요. 기간을 줄여 다시 시도해 주세요.',
  rate_limit: '바이비트 조회 한도에 도달했어요. 이번 내역은 저장하지 않았어요. 다른 조회도 멈추고 10분 이상 지난 뒤 다시 시도해 주세요.',
  timeout: '바이비트 응답을 기다리다 조회가 중단됐어요. 기존 내역은 그대로 있어요. 기간을 줄여 다시 시도해 주세요.',
  unavailable: '바이비트 가져오기를 완료하지 못했어요. 기존 내역은 그대로 있어요. 잠시 후 다시 시도해 주세요.',
};
export class BybitImportError extends Error {
  constructor(readonly code: ErrorCode) { super(messages[code]); this.name = 'BybitImportError'; }
}
export function signBybit(timestamp: string, apiKey: string, query: string, secret: Buffer): string {
  return createHmac('sha256', secret).update(timestamp + apiKey + RECV_WINDOW + query).digest('hex');
}
const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const currency = z.string().min(1).max(16).regex(/^[A-Z0-9]+$/);
const decimal = z.string().max(80).regex(/^\d+(?:\.\d+)?$/);
const ms = z.string().max(16).regex(/^\d+$/).refine((v) => Number.isSafeInteger(Number(v)));
export function bybitDecimal(value: string): number {
  if (!decimal.safeParse(value).success) throw new BybitImportError('incomplete');
  const number = Number(value);
  const normalized = (input: string) => {
    const [whole, fraction = ''] = input.split('.');
    return `${whole.replace(/^0+(?=\d)/, '')}${fraction.replace(/0+$/, '') ? `.${fraction.replace(/0+$/, '')}` : ''}`;
  };
  const [coefficient, exponent = '0'] = String(number).split('e');
  const [whole, fraction = ''] = coefficient.split('.');
  const digits = whole + fraction, point = whole.length + Number(exponent);
  const expanded = point <= 0 ? `0.${'0'.repeat(-point)}${digits}` : point >= digits.length
    ? digits + '0'.repeat(point - digits.length) : `${digits.slice(0, point)}.${digits.slice(point)}`;
  if (!Number.isFinite(number) || number < 0 || number > 1e15 || normalized(value) !== normalized(expanded)) throw new BybitImportError('incomplete');
  return number;
}
const fillSchema = z.object({
  execId: id, orderId: id, symbol: currency, side: z.enum(['Buy', 'Sell']), orderType: z.enum(['Market', 'Limit']),
  execTime: ms, execPrice: decimal, execQty: decimal, execValue: decimal,
  execFee: z.string().max(80), feeCurrency: currency, execType: z.string().max(40),
  extraFees: z.string().max(2048), blockTradeId: z.string().max(128), closedSize: z.string().max(80),
  stopOrderType: z.string().max(40), execFeeV2: z.string().max(80).optional(),
});
type Fill = z.infer<typeof fillSchema>;
const cursorSchema = z.string().max(2048);
const fillsSchema = z.object({ category: z.literal('spot'), list: z.array(fillSchema).max(100), nextPageCursor: cursorSchema });
const orderSchema = z.object({
  orderId: id, symbol: currency, side: z.enum(['Buy', 'Sell']), isLeverage: z.string().max(8),
  orderType: z.enum(['Market', 'Limit']), orderStatus: z.string().max(40),
  blockTradeId: z.string().max(128), stopOrderType: z.string().max(40),
  extraFees: z.string().max(2048).optional(),
});
const keySchema = z.object({ apiKey: z.string().max(256), userID: z.number().int().positive().safe(),
  readOnly: z.number().int(), permissions: z.object({ Spot: z.array(z.string().max(80)).max(10) }),
  uta: z.number().int(), type: z.number().int(), rsaPublicKey: z.string().max(8192),
  isMaster: z.boolean(), parentUid: z.string().max(32).regex(/^\d+$/), isFixApi: z.boolean(),
});
export interface BybitImportInput {
  apiKey: string; apiSecret: string; ownerId: string; symbol: string; startTime: number; endTime: number;
}
/** Signed GET only; key metadata and credentials never leave this request. */
export async function importBybitSpotTrades(input: BybitImportInput): Promise<ParsedTransaction[]> {
  if (!bybitKeySchema.safeParse(input.apiKey).success || !bybitSecretSchema.safeParse(input.apiSecret).success) throw new BybitImportError('credentials');
  if (!z.string().guid().safeParse(input.ownerId).success || !Number.isSafeInteger(input.startTime) || !Number.isSafeInteger(input.endTime)) throw new BybitImportError('scope');
  const date = (t: number) => new Date(t + 9 * 3_600_000).toISOString().slice(0, 10);
  const scope = { symbol: input.symbol, startDate: date(input.startTime), endDate: date(input.endTime) };
  const range = bybitTimeRange(scope);
  const pair = Object.hasOwn(BYBIT_PAIRS, input.symbol) ? BYBIT_PAIRS[input.symbol] : undefined;
  if (!pair || !range || range.startTime !== input.startTime || range.endTime !== input.endTime) throw new BybitImportError('scope');
  const startedAt = Date.now(), secret = Buffer.from(input.apiSecret);
  const operation = AbortSignal.timeout(DEADLINE_MS);
  let requests = 0, bytes = 0;
  async function read(path: ReadPath, params: Record<string, string> = {}): Promise<unknown> {
    if (++requests > MAX_REQUESTS) throw new BybitImportError('incomplete');
    if (Date.now() - startedAt >= DEADLINE_MS) throw new BybitImportError('timeout');
    try {
      const rate = await checkRateLimit('exchange:bybit:requests', getExchangeRequestRateLimit());
      if (!rate.ok) throw new BybitImportError('rate_limit');
      const query = new URLSearchParams(params).toString(), timestamp = String(Date.now());
      const isPublic = path === '/v5/market/instruments-info';
      const response = await fetch(`${ORIGIN}${path}${query ? `?${query}` : ''}`, {
        method: 'GET', cache: 'no-store', redirect: 'error',
        ...(isPublic ? {} : { headers: { 'X-BAPI-API-KEY': input.apiKey, 'X-BAPI-TIMESTAMP': timestamp,
          'X-BAPI-RECV-WINDOW': RECV_WINDOW, 'X-BAPI-SIGN': signBybit(timestamp, input.apiKey, query, secret) } }),
        signal: AbortSignal.any([operation, AbortSignal.timeout(8000)]),
      });
      if (response.status === 403) throw new BybitImportError('access_denied');
      if ([418, 429].includes(response.status)) throw new BybitImportError('rate_limit');
      if (!response.ok) throw new BybitImportError(response.status === 401 ? 'credentials' : 'unavailable');
      if (Number(response.headers.get('content-length')) > MAX_BYTES) throw new BybitImportError('incomplete');
      const reader = response.body?.getReader();
      if (!reader) throw new BybitImportError('incomplete');
      let size = 0, text = '';
      const decoder = new TextDecoder('utf-8', { fatal: true });
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.byteLength; bytes += chunk.value.byteLength;
          if (size > MAX_BYTES || bytes > TOTAL_BYTES) throw new BybitImportError('incomplete');
          if (Date.now() - startedAt >= DEADLINE_MS) throw new BybitImportError('timeout');
          text += decoder.decode(chunk.value, { stream: true });
        }
        text += decoder.decode();
      } finally { await reader.cancel().catch(() => undefined); }
      let json: unknown;
      try { json = JSON.parse(text); } catch { throw new BybitImportError('incomplete'); }
      const envelope = z.object({ retCode: z.number().int(), result: z.unknown().optional() }).safeParse(json);
      if (!envelope.success) throw new BybitImportError('incomplete');
      if (envelope.data.retCode !== 0) {
        if ([10006, 10429].includes(envelope.data.retCode)) throw new BybitImportError('rate_limit');
        if ([10002, 10003, 10004, 10005, 10007, 10010, 33004].includes(envelope.data.retCode)) throw new BybitImportError('credentials');
        throw new BybitImportError('unavailable');
      }
      return envelope.data.result;
    } catch (error) {
      if (error instanceof BybitImportError) throw error;
      if (operation.aborted || (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))) throw new BybitImportError('timeout');
      throw new BybitImportError('unavailable');
    }
  }
  async function keyIdentity() {
    const key = keySchema.safeParse(await read('/v5/user/query-api'));
    if (!key.success || key.data.apiKey !== input.apiKey) throw new BybitImportError('identity');
    if (key.data.readOnly !== 1 || !key.data.permissions.Spot.includes('SpotTrade')) throw new BybitImportError('read_only');
    if (key.data.uta !== 1 || key.data.type !== 1 || key.data.rsaPublicKey !== '' || key.data.isFixApi ||
      (key.data.isMaster ? key.data.parentUid !== '0' : key.data.parentUid === '0')) throw new BybitImportError('identity');
    return `${key.data.userID}:${key.data.isMaster}:${key.data.parentUid}`;
  }
  async function accountMode() {
    const mode = z.object({ unifiedMarginStatus: z.union([z.literal(5), z.literal(6)]) }).safeParse(await read('/v5/account/info'));
    if (!mode.success) throw new BybitImportError('identity');
    return mode.data.unifiedMarginStatus;
  }
  try {
    const identity = await keyIdentity(), mode = await accountMode();
    // The own UID is stable across key rotation; never merge sibling subaccounts by parent UID.
    const accountId = createHash('sha256').update(`kontaxt:bybit:${input.ownerId}:${identity.split(':')[0]}`).digest('hex');
    const market = z.object({ category: z.literal('spot'), list: z.array(z.object({
      symbol: currency, baseCoin: currency, quoteCoin: currency, status: z.literal('Trading'), symbolType: z.string().max(40),
    })).length(1) }).safeParse(await read('/v5/market/instruments-info', { category: 'spot', symbol: input.symbol }));
    if (!market.success || market.data.list[0].symbol !== input.symbol || market.data.list[0].baseCoin !== pair.base || market.data.list[0].quoteCoin !== pair.quote || market.data.list[0].symbolType === 'xstocks') throw new BybitImportError('scope');
    const all = new Map<string, { fill: Fill; fingerprint: string }>();
    const orders = new Map<string, Fill>();
    const firstPages: Array<{ start: number; end: number; fingerprint: string; hasMore: boolean }> = [];
    const fingerprint = (rows: Fill[]) => JSON.stringify([...rows].sort((a, b) => a.execId.localeCompare(b.execId)));
    async function page(start: number, end: number, cursor = '') {
      const parsed = fillsSchema.safeParse(await read('/v5/execution/list', { category: 'spot', symbol: input.symbol,
        startTime: String(start - 1), endTime: String(end), limit: '100', ...(cursor ? { cursor } : {}),
      }));
      if (!parsed.success) throw new BybitImportError('incomplete');
      return parsed.data;
    }
    for (let start = input.startTime; start <= input.endTime; start += DAY_MS) {
      const end = start + DAY_MS;
      const seen = new Set<string>(), cursors = new Set<string>();
      let cursor = '', previousTime = Infinity;
      do {
        const current = await page(start, end, cursor);
        if (!cursor) firstPages.push({ start, end, fingerprint: fingerprint(current.list), hasMore: !!current.nextPageCursor });
        if (current.list.length === 0 && current.nextPageCursor) throw new BybitImportError('incomplete');
        for (const fill of current.list) {
          const time = Number(fill.execTime), raw = JSON.stringify(fill);
          if (seen.has(fill.execId) || time > previousTime || time < start - 1 || time > end || fill.symbol !== input.symbol ||
            [fill.execId, fill.orderId, fill.feeCurrency].some((v) => v === input.apiKey || v === input.apiSecret)) throw new BybitImportError('incomplete');
          if (fill.execType !== 'Trade' || fill.extraFees !== '' || fill.blockTradeId !== '' ||
            !['', '0'].includes(fill.closedSize) || !['', 'UNKNOWN'].includes(fill.stopOrderType) ||
            (fill.execFeeV2 !== undefined && !['', '0'].includes(fill.execFeeV2)) || !decimal.safeParse(fill.execFee).success) throw new BybitImportError('type');
          seen.add(fill.execId); previousTime = time;
          if (all.has(fill.execId) && all.get(fill.execId)!.fingerprint !== raw) throw new BybitImportError('incomplete');
          all.set(fill.execId, { fill, fingerprint: raw });
          const order = orders.get(fill.orderId);
          if (order && (order.symbol !== fill.symbol || order.side !== fill.side || order.orderType !== fill.orderType)) throw new BybitImportError('incomplete');
          orders.set(fill.orderId, fill);
          if (all.size > BYBIT_MAX_TRADES || orders.size > BYBIT_MAX_ORDERS) throw new BybitImportError('incomplete');
        }
        cursor = current.nextPageCursor;
        if (cursor && cursors.has(cursor)) throw new BybitImportError('incomplete');
        if (cursor) cursors.add(cursor);
      } while (cursor);
    }
    for (const fill of orders.values()) {
      let found = false;
      for (const path of ['/v5/order/history', '/v5/order/realtime'] as const) {
        const result = z.object({ category: z.literal('spot'), list: z.array(orderSchema).max(1), nextPageCursor: cursorSchema })
          .safeParse(await read(path, { category: 'spot', orderId: fill.orderId }));
        if (!result.success || result.data.nextPageCursor !== '') throw new BybitImportError('incomplete');
        if (result.data.list.length === 0) continue;
        const order = result.data.list[0];
        if (order.orderId !== fill.orderId || order.symbol !== fill.symbol || order.side !== fill.side || order.orderType !== fill.orderType) throw new BybitImportError('incomplete');
        if (order.isLeverage !== '0' || order.blockTradeId !== '' || !['', 'UNKNOWN'].includes(order.stopOrderType) ||
          (order.extraFees !== undefined && order.extraFees !== '') ||
          !['Filled', 'PartiallyFilled', 'PartiallyFilledCanceled', 'Cancelled'].includes(order.orderStatus)) throw new BybitImportError('type');
        found = true; break;
      }
      if (!found) throw new BybitImportError('incomplete');
    }
    // Recheck each queried day's head after all joins. Same-time reorder is harmless.
    for (const first of firstPages) {
      const current = await page(first.start, first.end);
      if (fingerprint(current.list) !== first.fingerprint || !!current.nextPageCursor !== first.hasMore) throw new BybitImportError('incomplete');
    }
    if (await keyIdentity() !== identity || await accountMode() !== mode) throw new BybitImportError('identity');
    if (Date.now() - startedAt >= DEADLINE_MS) throw new BybitImportError('timeout');
    const transactions: ParsedTransaction[] = [];
    for (const { fill } of all.values()) {
      const time = Number(fill.execTime);
      const amount = bybitDecimal(fill.execQty), pricePerUnit = bybitDecimal(fill.execPrice), total = bybitDecimal(fill.execValue), fee = bybitDecimal(fill.execFee);
      if (amount <= 0 || pricePerUnit <= 0 || total <= 0) throw new BybitImportError('incomplete');
      if (time < input.startTime || time > input.endTime) continue;
      transactions.push({ id: createHash('sha256').update(`${accountId}:${fill.execId}`).digest('hex'),
        source: { kind: 'api', tradeId: fill.execId, orderId: fill.orderId, market: `${pair.base}/${pair.quote}`, accountId },
        date: new Date(time), type: fill.side === 'Buy' ? 'BUY' : 'SELL', coin: pair.base,
        amount, pricePerUnit, total, fee, feeCurrency: fill.feeCurrency, quoteCurrency: pair.quote, exchange: 'Bybit',
      });
    }
    return transactions.sort((a, b) => a.date.getTime() - b.date.getTime() || a.id.localeCompare(b.id));
  } finally { secret.fill(0); }
}
