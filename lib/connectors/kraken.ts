import 'server-only';
import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { FIAT_LIKE_QUOTES, type ParsedTransaction } from '@/lib/engine/types';
import { checkRateLimit, getExchangeRequestRateLimit } from '@/lib/rate-limit';
import { KRAKEN_MAX_TRADES, krakenKeySchema, krakenSecretSchema, krakenPair } from './kraken-input';

const ORIGIN = 'https://api.kraken.com';
const MAX_BYTES = 512 * 1024;
const DEADLINE_MS = 40_000;
const PAGE_SIZE = 100;
const MAX_REQUESTS = 8; // Key info + AssetPairs + five pages + first-page recheck.
type ReadPath = '/0/private/GetApiKeyInfo' | '/0/private/TradesHistory' | '/0/public/AssetPairs';
type ErrorCode = 'credentials' | 'nonce' | 'read_only' | 'identity' | 'scope' | 'type' | 'incomplete' | 'rate_limit' | 'timeout' | 'unavailable';
const messages: Record<ErrorCode, string> = {
  credentials: '크라켄 API 키를 확인하지 못했어요. 키·시크릿·IP 허용 설정과 유효기간을 확인해 주세요. API용 추가 인증이 필요한 키는 아직 지원하지 않아요.',
  nonce: '크라켄이 요청 순서 번호(nonce)를 거절했어요. 다른 앱의 동시 사용과 키의 nonce 설정을 확인해 주세요. 별도의 읽기 전용 키를 권장하며, 자동으로 다시 요청하지 않아요.',
  read_only: '닫힌 주문·거래 조회 권한이 있는 읽기 전용 키가 필요해요. 거래·출금 등 조회 외 권한이 있거나 권한을 확인하지 못하면 가져오지 않아요.',
  identity: '크라켄 계정 식별 정보를 확인하지 못했어요. 기존 내역은 그대로 있어요.',
  scope: '이 거래쌍이나 기간을 키의 조회 범위 안에서 확인하지 못했어요. 지원 거래쌍 하나와 최대 31일의 기간을 골라 주세요.',
  type: '마진·포지션·청산 또는 확인하지 않은 거래 유형이 있어요. 이번 가져오기는 마진 없는 현물 매수·매도만 처리하며, 기존 내역은 그대로 있어요.',
  incomplete: '이 기간의 체결을 모두 확인하지 못했어요. 한 번에 500건까지 가져오며, 누락·변경·응답 형식 차이가 있으면 기존 내역을 보존해요. 기간을 줄여 다시 시도해 주세요.',
  rate_limit: '크라켄 조회 한도에 도달했어요. 이번 내역은 저장하지 않았어요. 다른 조회도 멈추고 잠시 후 다시 시도해 주세요.',
  timeout: '크라켄 응답을 기다리다 조회가 중단됐어요. 기존 내역은 그대로 있어요. 기간을 줄여 다시 시도해 주세요.',
  unavailable: '크라켄 가져오기를 완료하지 못했어요. 기존 내역은 그대로 있어요. 잠시 후 다시 시도해 주세요.',
};
export class KrakenImportError extends Error {
  constructor(readonly code: ErrorCode) { super(messages[code]); this.name = 'KrakenImportError'; }
}

/** Public signing-vector helper. This never executes a request. */
export function signKraken(path: string, nonce: string, body: string, secret: Buffer): string {
  const digest = createHash('sha256').update(nonce + body).digest();
  return createHmac('sha512', secret).update(Buffer.concat([Buffer.from(path), digest])).digest('base64');
}
const id = z.string().min(1).max(80).regex(/^[A-Za-z0-9-]+$/);
const unsigned = z.string().max(20).regex(/^\d+$/).refine((value) => BigInt(value) <= 18_446_744_073_709_551_615n);
const decimal = z.string().max(80).regex(/^\d+(?:\.\d+)?$/);
// The existing calculation model uses numbers. Refuse decimals whose significant
// digits would silently change at that boundary; no parseFloat or rounded fees.
export function krakenDecimal(value: string): number {
  if (!decimal.safeParse(value).success) throw new KrakenImportError('incomplete');
  const number = Number(value);
  const normalized = (input: string) => {
    const [whole, fraction = ''] = input.split('.');
    return `${whole.replace(/^0+(?=\d)/, '')}${fraction.replace(/0+$/, '') ? `.${fraction.replace(/0+$/, '')}` : ''}`;
  };
  const [coefficient, exponent = '0'] = String(number).split('e');
  const [whole, fraction = ''] = coefficient.split('.');
  const digits = whole + fraction;
  const point = whole.length + Number(exponent);
  const expanded = point <= 0 ? `0.${'0'.repeat(-point)}${digits}` : point >= digits.length
    ? digits + '0'.repeat(point - digits.length) : `${digits.slice(0, point)}.${digits.slice(point)}`;
  if (!Number.isFinite(number) || number < 0 || number > 1e15 || normalized(value) !== normalized(expanded)) {
    throw new KrakenImportError('incomplete');
  }
  return number;
}

const tradeSchema = z.object({
  ordertxid: id, postxid: z.string().max(80), pair: z.string().max(32),
  time: z.number().finite().nonnegative(), type: z.enum(['buy', 'sell']),
  ordertype: z.string().max(40), price: decimal, cost: decimal, fee: decimal, vol: decimal,
  margin: decimal, misc: z.string().max(80), leverage: z.string().max(40).optional(),
  trade_id: z.number().int().nonnegative().safe(), maker: z.boolean(), aclass: z.literal('forex').optional(),
  tradeordertype: z.string().max(40).optional(),
  posstatus: z.unknown().optional(), cprice: z.unknown().optional(), ccost: z.unknown().optional(),
  cfee: z.unknown().optional(), cvol: z.unknown().optional(), cmargin: z.unknown().optional(),
  net: z.unknown().optional(), trades: z.unknown().optional(),
});
const spotOrderTypes = ['market', 'limit', 'stop-loss', 'take-profit', 'stop-loss-limit', 'take-profit-limit', 'trailing-stop', 'trailing-stop-limit'];
const pageSchema = z.object({ count: z.number().int().nonnegative().safe(), trades: z.record(id, tradeSchema) });
const allowedPermissions = new Set(['query-funds', 'query-open-trades', 'query-closed-trades', 'query-ledger']);

export interface KrakenImportInput {
  apiKey: string; apiSecret: string; ownerId: string; symbol: string; startTime: number; endTime: number;
}
/** Fixed, read-only methods only. Credentials and raw account IIBAN never leave this request. */
export async function importKrakenSpotTrades(input: KrakenImportInput): Promise<ParsedTransaction[]> {
  if (!krakenKeySchema.safeParse(input.apiKey).success || !krakenSecretSchema.safeParse(input.apiSecret).success) throw new KrakenImportError('credentials');
  const secret = Buffer.from(input.apiSecret, 'base64');
  if (secret.length < 16 || secret.toString('base64') !== input.apiSecret) { secret.fill(0); throw new KrakenImportError('credentials'); }
  const pair = krakenPair(input.symbol);
  if (!pair || !Number.isSafeInteger(input.startTime) || !Number.isSafeInteger(input.endTime) || input.startTime > input.endTime || input.endTime - input.startTime >= 31 * 86_400_000) {
    secret.fill(0); throw new KrakenImportError('scope');
  }
  const startedAt = Date.now();
  const operation = AbortSignal.timeout(DEADLINE_MS);
  let requests = 0;
  let nonce = BigInt(startedAt);
  async function read(path: ReadPath, params: Record<string, string> = {}): Promise<unknown> {
    if (++requests > MAX_REQUESTS) throw new KrakenImportError('incomplete');
    if (Date.now() - startedAt >= DEADLINE_MS) throw new KrakenImportError('timeout');
    try {
      const rate = await checkRateLimit('exchange:kraken:requests', getExchangeRequestRateLimit());
      if (!rate.ok) throw new KrakenImportError('rate_limit');
      const isPublic = path === '/0/public/AssetPairs';
      nonce = nonce + 1n > BigInt(Date.now()) ? nonce + 1n : BigInt(Date.now());
      if (nonce > 18_446_744_073_709_551_615n) throw new KrakenImportError('credentials');
      const body = new URLSearchParams({ nonce: String(nonce), ...params }).toString();
      const response = await fetch(`${ORIGIN}${path}${isPublic ? `?${new URLSearchParams(params)}` : ''}`, {
        method: isPublic ? 'GET' : 'POST', cache: 'no-store', redirect: 'error',
        ...(isPublic ? {} : { body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'API-Key': input.apiKey, 'API-Sign': signKraken(path, String(nonce), body, secret) } }),
        signal: AbortSignal.any([operation, AbortSignal.timeout(8000)]),
      });
      if ([418, 429].includes(response.status)) throw new KrakenImportError('rate_limit');
      if (!response.ok) throw new KrakenImportError(response.status === 401 ? 'credentials' : 'unavailable');
      if (Number(response.headers.get('content-length')) > MAX_BYTES) throw new KrakenImportError('incomplete');
      const reader = response.body?.getReader();
      if (!reader) throw new KrakenImportError('incomplete');
      let size = 0, bodyText = '';
      const decoder = new TextDecoder('utf-8', { fatal: true });
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > MAX_BYTES) throw new KrakenImportError('incomplete');
          bodyText += decoder.decode(chunk.value, { stream: true });
        }
        bodyText += decoder.decode();
      } finally { await reader.cancel().catch(() => undefined); }
      let json: unknown;
      try { json = JSON.parse(bodyText); } catch { throw new KrakenImportError('incomplete'); }
      const envelope = z.object({ error: z.array(z.string().max(512)).max(20), result: z.unknown().optional() }).safeParse(json);
      if (!envelope.success) throw new KrakenImportError('incomplete');
      if (envelope.data.error.length) {
        const errors = envelope.data.error;
        if (errors.includes('EAPI:Invalid nonce')) throw new KrakenImportError('nonce');
        if (errors.some((e) => e.startsWith('EAPI:Rate limit') || /^EService:\s*Throttled:/.test(e))) throw new KrakenImportError('rate_limit');
        if (errors.some((e) => e.startsWith('EAPI:') || e.startsWith('EGeneral:Permission'))) throw new KrakenImportError('credentials');
        if (errors.some((e) => e.startsWith('EQuery:'))) throw new KrakenImportError('scope');
        throw new KrakenImportError('unavailable');
      }
      return envelope.data.result;
    } catch (error) {
      if (error instanceof KrakenImportError) throw error;
      if (operation.aborted || (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))) throw new KrakenImportError('timeout');
      throw new KrakenImportError('unavailable');
    }
  }
  try {
    const key = z.object({ apiKey: z.string().max(256), iban: z.string().min(10).max(80).regex(/^[A-Z0-9 ]+$/),
      permissions: z.array(z.string().max(80)).min(1).max(30), nonce: unsigned,
      validUntil: unsigned, queryFrom: unsigned, queryTo: unsigned,
    }).safeParse(await read('/0/private/GetApiKeyInfo'));
    if (!key.success || key.data.apiKey !== input.apiKey || !/^[A-Z0-9]{10,64}$/.test(key.data.iban.replace(/ /g, ''))) throw new KrakenImportError('identity');
    if (!key.data.permissions.includes('query-closed-trades') || key.data.permissions.some((value) => !allowedPermissions.has(value))) throw new KrakenImportError('read_only');
    nonce = BigInt(key.data.nonce) > nonce ? BigInt(key.data.nonce) : nonce;
    // Expand to integer seconds for Kraken's exclusive start/inclusive end;
    // preserve/count all boundary records, then filter to the precise app range.
    const start = Math.floor(input.startTime / 1000) - 1;
    const end = Math.ceil(input.endTime / 1000);
    if ((BigInt(key.data.validUntil) !== 0n && BigInt(key.data.validUntil) * 1000n <= BigInt(Date.now())) ||
      (BigInt(key.data.queryFrom) !== 0n && BigInt(key.data.queryFrom) > BigInt(start)) ||
      (BigInt(key.data.queryTo) !== 0n && BigInt(key.data.queryTo) < BigInt(end))) throw new KrakenImportError('scope');
    const accountId = createHash('sha256').update(`kontaxt:kraken:${input.ownerId}:${key.data.iban.replace(/ /g, '')}`).digest('hex');
    const market = z.record(z.string(), z.object({ altname: z.string(), base: z.string(), quote: z.string(),
      aclass_base: z.literal('currency'), aclass_quote: z.literal('currency'),
    })).safeParse(await read('/0/public/AssetPairs', { pair: pair.altname, aclass_base: 'currency', assetVersion: '1' }));
    const marketRows = market.success ? Object.values(market.data) : [];
    if (marketRows.length !== 1 || marketRows[0].altname !== pair.altname || marketRows[0].base !== pair.base || marketRows[0].quote !== pair.quote) throw new KrakenImportError('scope');

    const transactions: ParsedTransaction[] = [];
    const seen = new Set<string>();
    const seenNumericIds = new Set<number>();
    let total: number | undefined, previousTime = Infinity, firstFingerprint = '';
    async function page(offset: number) {
      const parsed = pageSchema.safeParse(await read('/0/private/TradesHistory', {
        pair: pair!.altname, aclass: 'forex', type: 'no position', consolidate_taker: 'false',
        without_count: 'false', start: String(start), end: String(end), ofs: String(offset), limit: String(PAGE_SIZE),
      }));
      if (!parsed.success) throw new KrakenImportError('incomplete');
      const rows = Object.entries(parsed.data.trades);
      if (parsed.data.count > KRAKEN_MAX_TRADES || rows.length > PAGE_SIZE ||
        rows.length !== Math.min(PAGE_SIZE, Math.max(0, parsed.data.count - offset))) throw new KrakenImportError('incomplete');
      return { count: parsed.data.count, rows, fingerprint: JSON.stringify(rows) };
    }
    do {
      const current = await page(seen.size);
      if (total === undefined) { total = current.count; firstFingerprint = current.fingerprint; }
      if (current.count !== total) throw new KrakenImportError('incomplete');
      for (const [tradeId, tx] of current.rows) {
        if (seen.has(tradeId) || seenNumericIds.has(tx.trade_id) || [tradeId, tx.ordertxid].some((value) => value === input.apiKey || value === input.apiSecret) || tx.time > previousTime || tx.time <= start || tx.time > end ||
          ![pair.id, pair.altname, pair.wsname, `${pair.base}/${pair.quote}`].includes(tx.pair)) throw new KrakenImportError('incomplete');
        if (krakenDecimal(tx.margin) !== 0 || (tx.leverage !== undefined && tx.leverage !== '0') ||
          !spotOrderTypes.includes(tx.ordertype) || (tx.tradeordertype !== undefined && !spotOrderTypes.includes(tx.tradeordertype)) ||
          !['', 'initiated'].includes(tx.misc) || ['posstatus', 'cprice', 'ccost', 'cfee', 'cvol', 'cmargin', 'net', 'trades'].some((field) => tx[field as keyof typeof tx] !== undefined)) throw new KrakenImportError('type');
        seen.add(tradeId); seenNumericIds.add(tx.trade_id); previousTime = tx.time;
        const amount = krakenDecimal(tx.vol), pricePerUnit = krakenDecimal(tx.price), totalCost = krakenDecimal(tx.cost), fee = krakenDecimal(tx.fee);
        if (amount <= 0 || pricePerUnit <= 0 || totalCost <= 0) throw new KrakenImportError('incomplete');
        const rawTime = tx.time * 1000;
        if (rawTime < input.startTime || rawTime > input.endTime) continue;
        const time = Math.floor(rawTime);
        transactions.push({
          id: createHash('sha256').update(`${accountId}:${tradeId}`).digest('hex'),
          source: { kind: 'api', tradeId, orderId: tx.ordertxid, market: `${pair.base}/${pair.quote}`, accountId },
          date: new Date(time), type: tx.type === 'buy' ? 'BUY' : 'SELL', coin: pair.base,
          amount, pricePerUnit, total: totalCost, fee, feeCurrency: pair.quote,
          quoteCurrency: pair.quote, exchange: 'Kraken', ...(!FIAT_LIKE_QUOTES.includes(pair.quote) && { isSwap: true }),
        });
      }
    } while (seen.size < total);
    const last = await page(0);
    if (last.count !== total || last.fingerprint !== firstFingerprint) throw new KrakenImportError('incomplete');
    return transactions.sort((a, b) => a.date.getTime() - b.date.getTime() || a.id.localeCompare(b.id));
  } finally { secret.fill(0); }
}
