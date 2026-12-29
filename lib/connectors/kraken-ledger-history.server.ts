import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { checkRateLimit, getExchangeRequestRateLimit } from '@/lib/rate-limit';
import { signKraken } from './kraken';
import {
  KRAKEN_LEDGER_ASSETS, KRAKEN_LEDGER_RAW_FIELDS, compareKrakenLedgerTime,
  krakenLedgerFieldStates, krakenLedgerRawSchema, krakenLedgerRequestSchema,
  krakenLedgerResultSchema, krakenLedgerSourceId, krakenLedgerTimeRange,
  type KrakenLedgerRequest, type KrakenLedgerRecord, type KrakenLedgerResult,
} from './kraken-ledger-history';

const ORIGIN = 'https://api.kraken.com', MAX_BYTES = 512 * 1024, TOTAL_BYTES = 2 * 1024 * 1024;
const DEADLINE_MS = 40_000, REQUEST_MS = 8_000, MAX_REQUESTS = 8;
type ReadPath = '/0/private/GetApiKeyInfo' | '/0/private/ListWalletAccounts' | '/0/private/Ledgers' | '/0/public/Assets';
type ErrorCode = 'credentials' | 'nonce' | 'read_only' | 'identity' | 'wallet' | 'scope' | 'incomplete' | 'rate_limit' | 'timeout' | 'unavailable' | 'busy';
const messages: Record<ErrorCode, string> = {
  credentials: '크라켄 키·시크릿·IP 허용 설정과 유효기간을 확인해 주세요. API용 추가 인증이 필요한 키는 지원하지 않아요.',
  nonce: '크라켄이 요청 순서 번호(nonce)를 거절했어요. 다른 앱의 동시 사용과 키의 nonce 설정을 확인해 주세요. 별도의 읽기 전용 키를 권장하며 자동으로 다시 요청하지 않아요.',
  read_only: 'Data의 Query ledger entries 권한이 있는 읽기 전용 키가 필요해요. 조회 외 권한이나 미확인 권한이 있으면 중단해요.',
  identity: '크라켄 계정이나 키 권한이 달라졌거나 확인되지 않았어요. 이전 결과는 그대로 있어요.',
  wallet: '전체 지갑 목록에서 활성 main 지갑 하나를 확인하지 못했어요. 이 지갑 조건에 맞는 계정만 시험 지원해요.',
  scope: 'BTC·USD 중 하나를 고르고, 오늘을 제외한 최근 31일 중 최대 7일을 골라 주세요. 키의 조회 제한 안에 있는 기간만 조회해요.',
  incomplete: '이 범위의 원자료를 모두 확인하지 못했어요. 경계 행을 포함해 100건까지 조회하며, 누락·변경·형식 차이가 있으면 새 결과를 받지 않아요.',
  rate_limit: '크라켄 조회 한도에 도달했어요. 다른 조회도 멈추고 표시된 대기 시각 이후 직접 다시 조회해 주세요.',
  timeout: '크라켄 조회 시간이 초과됐어요. 이전 결과를 보존했으니 기간을 줄여 다시 조회해 주세요.',
  unavailable: '크라켄 원자료 조회를 완료하지 못했어요. 이전 결과는 그대로 있어요.',
  busy: '같은 키의 원자료 조회가 진행 중이에요. 끝난 뒤 직접 다시 조회해 주세요.',
};
export class KrakenLedgerReadError extends Error {
  constructor(readonly code: ErrorCode, readonly retryAt?: number) {
    super(messages[code]); this.name = 'KrakenLedgerReadError';
    if (retryAt !== undefined) this.retryAt = Number.isSafeInteger(retryAt) && retryAt > Date.now()
      ? Math.min(retryAt, Date.now() + 86_400_000) : Date.now() + 60_000;
  }
}
class JsonNumberToken { constructor(readonly text: string) {} }
/** Node 22 number-source tokens, not rounded JSON.parse numbers. */
export function parseKrakenLedgerJson(body: string): unknown {
  return JSON.parse(body, (_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value !== 'number') return value;
    if (!context?.source || context.source.length > 256) throw new KrakenLedgerReadError('incomplete');
    return new JsonNumberToken(context.source);
  });
}
function integer(value: unknown, max: number) {
  if (!(value instanceof JsonNumberToken) || !/^\d+$/.test(value.text) || BigInt(value.text) > BigInt(max)) throw new KrakenLedgerReadError('incomplete');
  return Number(value.text);
}
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new KrakenLedgerReadError('timeout'));
    if (signal.aborted) { void promise.catch(() => undefined); abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => { signal.removeEventListener('abort', abort); resolve(value); }, error => { signal.removeEventListener('abort', abort); reject(error); });
  });
}
function echoes(value: unknown, credentials: string[]): boolean {
  if (typeof value === 'string') return credentials.some(k => value.includes(k));
  if (Array.isArray(value)) return value.some(v => echoes(v, credentials));
  return !!value && typeof value === 'object' && Object.entries(value).some(([k, v]) => echoes(k, credentials) || echoes(v, credentials));
}
const id = z.string().min(1).max(80).regex(/^[A-Za-z0-9-]+$/);
const unsigned = z.string().max(20).regex(/^\d+$/).refine(v => BigInt(v) <= 18_446_744_073_709_551_615n);
const keySchema = z.object({ apiKey: z.string().max(256), iban: z.string().min(10).max(80).regex(/^[A-Z0-9 ]+$/),
  permissions: z.array(z.string().max(80)).min(1).max(30), nonce: unsigned, validUntil: unsigned, queryFrom: unsigned, queryTo: unsigned,
});
const permissions = new Set(['query-funds', 'query-open-trades', 'query-closed-trades', 'query-ledger']);
const walletSchema = z.object({
  accounts: z.array(z.object({ account_id: id, flags: z.object({ user_defined: z.boolean(), active: z.boolean() }),
    status: z.enum(['active', 'disabled', 'closed', 'unknown']), type: z.enum(['main', 'spot', 'pay', 'prop_paper', 'prop_real', 'unknown']),
  })).max(100), cursor: z.object({ next: z.null() }),
});
export function selectKrakenLedgerWallet(value: unknown) {
  const parsed = walletSchema.safeParse(value);
  if (!parsed.success) throw new KrakenLedgerReadError('wallet');
  const ids = new Set(parsed.data.accounts.map(a => a.account_id));
  const mains = parsed.data.accounts.filter(a => a.type === 'main');
  if (ids.size !== parsed.data.accounts.length || mains.some(a => (a.status === 'active') !== a.flags.active)) throw new KrakenLedgerReadError('wallet');
  const active = mains.filter(a => a.status === 'active' && a.flags.active);
  if (active.length !== 1) throw new KrakenLedgerReadError('wallet');
  return active[0];
}
export function parseKrakenLedgerPage(value: unknown, accountId: string, asset: 'XXBT' | 'ZUSD', start: number, end: number, offset: number) {
  const page = z.object({ count: z.unknown(), ledger: z.record(id, z.record(z.string(), z.unknown())) }).safeParse(value);
  if (!page.success) throw new KrakenLedgerReadError('incomplete');
  const count = integer(page.data.count, 100), entries = Object.entries(page.data.ledger);
  if (entries.length !== Math.min(50, Math.max(0, count - offset))) throw new KrakenLedgerReadError('incomplete');
  const records: KrakenLedgerRecord[] = entries.map(([ledgerId, entry]) => {
    if (!(entry.time instanceof JsonNumberToken)) throw new KrakenLedgerReadError('incomplete');
    const selected: Record<string, unknown> = {};
    for (const k of KRAKEN_LEDGER_RAW_FIELDS) if (Object.prototype.hasOwnProperty.call(entry, k)) selected[k] = entry[k];
    selected.time = entry.time.text;
    const parsed = krakenLedgerRawSchema.safeParse(selected);
    if (!parsed.success || parsed.data.asset !== asset || compareKrakenLedgerTime(parsed.data.time, String(start)) <= 0 ||
      compareKrakenLedgerTime(parsed.data.time, String(end)) > 0) throw new KrakenLedgerReadError('incomplete');
    return { sourceId: krakenLedgerSourceId(accountId, ledgerId), ledgerId, raw: parsed.data,
      jsonNumberFields: ['time'], ...krakenLedgerFieldStates(parsed.data) };
  });
  for (let i = 1; i < records.length; i++) if (compareKrakenLedgerTime(records[i - 1].raw.time, records[i].raw.time) < 0) throw new KrakenLedgerReadError('incomplete');
  const fingerprint = JSON.stringify([...records].sort((a, b) => a.ledgerId.localeCompare(b.ledgerId)));
  return { count, records, fingerprint };
}

// A bounded hash-only guard in this Node process, not a distributed lock or a
// lock shared with the pre-existing Trades importer / other Kraken clients.
const inFlight = new Map<string, { token: symbol; expires: number }>();
export async function readKrakenLedgerRaw(input: KrakenLedgerRequest): Promise<KrakenLedgerResult> {
  if (!krakenLedgerRequestSchema.safeParse(input).success) throw new KrakenLedgerReadError('credentials');
  const range = krakenLedgerTimeRange({ asset: input.asset, startDate: input.startDate, endDate: input.endDate });
  if (!range) throw new KrakenLedgerReadError('scope');
  const keyHash = createHash('sha256').update(input.apiKey).digest('hex'), startedAt = Date.now();
  for (const [k, lock] of inFlight) if (lock.expires <= startedAt) inFlight.delete(k);
  if (inFlight.has(keyHash)) throw new KrakenLedgerReadError('busy', inFlight.get(keyHash)!.expires);
  if (inFlight.size >= 100) throw new KrakenLedgerReadError('busy', startedAt + 45_000);
  const token = Symbol(), secret = Buffer.from(input.apiSecret, 'base64');
  if (secret.length < 16 || secret.toString('base64') !== input.apiSecret) { secret.fill(0); throw new KrakenLedgerReadError('credentials'); }
  inFlight.set(keyHash, { token, expires: startedAt + 45_000 });
  const operation = AbortSignal.timeout(DEADLINE_MS);
  let nonce = BigInt(startedAt), requests = 0, receivedBytes = 0;
  const start = range.startTime / 1000 - 1, end = range.endExclusive / 1000;
  const asset = KRAKEN_LEDGER_ASSETS[input.asset];
  function budget() { if (operation.aborted || Date.now() - startedAt >= DEADLINE_MS) throw new KrakenLedgerReadError('timeout'); }
  async function read(path: ReadPath, params: Record<string, string> = {}, walletId?: string): Promise<unknown> {
    budget(); if (++requests > MAX_REQUESTS) throw new KrakenLedgerReadError('incomplete');
    const signal = AbortSignal.any([operation, AbortSignal.timeout(REQUEST_MS)]);
    try {
      const rate = await bounded(checkRateLimit('exchange:kraken:requests', getExchangeRequestRateLimit()), signal);
      if (!rate.ok) throw new KrakenLedgerReadError('rate_limit', rate.reset || Date.now() + 60_000);
      budget();
      nonce = nonce + 1n > BigInt(Date.now()) ? nonce + 1n : BigInt(Date.now());
      if (nonce > 18_446_744_073_709_551_615n) throw new KrakenLedgerReadError('credentials');
      const isPublic = path === '/0/public/Assets';
      const query = isPublic ? new URLSearchParams(params) : walletId ? new URLSearchParams({ account_id: walletId }) : null;
      const body = new URLSearchParams({ nonce: String(nonce), ...params }).toString();
      const response = await bounded(fetch(`${ORIGIN}${path}${query ? `?${query}` : ''}`, {
        method: isPublic ? 'GET' : 'POST', cache: 'no-store', redirect: 'error', signal,
        ...(isPublic ? {} : { body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'API-Key': input.apiKey,
          'API-Sign': signKraken(path, String(nonce), body, secret) } }),
      }), signal);
      if ([418, 429].includes(response.status)) {
        const h = response.headers.get('retry-after');
        const until = h && /^\d+$/.test(h) ? Date.now() + Math.min(Number(h), 86_400) * 1000 : h ? Date.parse(h) : NaN;
        throw new KrakenLedgerReadError('rate_limit', Number.isFinite(until) && until > Date.now() ? until : Date.now() + 60_000);
      }
      if (!response.ok) throw new KrakenLedgerReadError(response.status === 401 ? 'credentials' : 'unavailable');
      if (Number(response.headers.get('content-length')) > MAX_BYTES) throw new KrakenLedgerReadError('incomplete');
      const reader = response.body?.getReader(); if (!reader) throw new KrakenLedgerReadError('incomplete');
      let size = 0, text = ''; const decoder = new TextDecoder('utf-8', { fatal: true });
      try {
        while (true) {
          const chunk = await bounded(reader.read(), signal); budget();
          if (chunk.done) break;
          size += chunk.value.byteLength; receivedBytes += chunk.value.byteLength;
          if (size > MAX_BYTES || receivedBytes > TOTAL_BYTES) throw new KrakenLedgerReadError('incomplete');
          text += decoder.decode(chunk.value, { stream: true });
        }
        text += decoder.decode();
      } finally { void reader.cancel().catch(() => undefined); }
      const envelope = z.object({ error: z.array(z.string().max(512)).max(20), result: z.unknown().optional() }).safeParse(parseKrakenLedgerJson(text));
      if (!envelope.success) throw new KrakenLedgerReadError('incomplete');
      if (envelope.data.error.length) {
        for (const e of envelope.data.error) {
          if (e === 'EAPI:Invalid nonce') throw new KrakenLedgerReadError('nonce');
          if (e.startsWith('EAPI:Rate limit')) throw new KrakenLedgerReadError('rate_limit', Date.now() + 60_000);
          const throttle = /^EService:\s*Throttled:\s*(\d+)$/.exec(e);
          if (throttle) { const until = Number(throttle[1]) * 1000; throw new KrakenLedgerReadError('rate_limit', Number.isSafeInteger(until) && until > Date.now() ? until : Date.now() + 60_000); }
          if (e.startsWith('EAPI:') || e.startsWith('EGeneral:Permission')) throw new KrakenLedgerReadError('credentials');
        }
        throw new KrakenLedgerReadError('unavailable');
      }
      return envelope.data.result;
    } catch (error) {
      if (error instanceof KrakenLedgerReadError) throw error;
      if (signal.aborted) throw new KrakenLedgerReadError('timeout');
      throw new KrakenLedgerReadError('incomplete');
    }
  }
  async function keyInfo() {
    const parsed = keySchema.safeParse(await read('/0/private/GetApiKeyInfo'));
    if (!parsed.success || parsed.data.apiKey !== input.apiKey) throw new KrakenLedgerReadError('identity');
    const key = parsed.data, iban = key.iban.replace(/ /g, '');
    if (!/^[A-Z0-9]{10,64}$/.test(iban)) throw new KrakenLedgerReadError('identity');
    if (!key.permissions.includes('query-ledger') || key.permissions.some(p => !permissions.has(p)) || new Set(key.permissions).size !== key.permissions.length) throw new KrakenLedgerReadError('read_only');
    if ((BigInt(key.validUntil) !== 0n && BigInt(key.validUntil) * 1000n <= BigInt(Date.now())) ||
      (BigInt(key.queryFrom) !== 0n && BigInt(key.queryFrom) > BigInt(start)) ||
      (BigInt(key.queryTo) !== 0n && BigInt(key.queryTo) < BigInt(end))) throw new KrakenLedgerReadError('scope');
    nonce = BigInt(key.nonce) > nonce ? BigInt(key.nonce) : nonce;
    return { iban, permissions: [...key.permissions].sort(), validUntil: key.validUntil, queryFrom: key.queryFrom, queryTo: key.queryTo };
  }
  try {
    const key = await keyInfo(), wallet = selectKrakenLedgerWallet(await read('/0/private/ListWalletAccounts'));
    const accountId = createHash('sha256').update(JSON.stringify(['kraken-ledger-v1', input.ownerId, key.iban, wallet.account_id])).digest('hex');
    const assets = z.record(z.string(), z.object({ aclass: z.literal('currency'), altname: z.string(), decimals: z.unknown(), display_decimals: z.unknown() })).safeParse(
      await read('/0/public/Assets', { asset: asset.altname, aclass: 'currency' }));
    if (!assets.success || Object.keys(assets.data).length !== 1 || assets.data[asset.internal]?.altname !== asset.altname) throw new KrakenLedgerReadError('scope');
    integer(assets.data[asset.internal].decimals, 256); integer(assets.data[asset.internal].display_decimals, 256);
    const credentials = [input.apiKey, input.apiSecret];
    async function page(offset: number) {
      const value = await read('/0/private/Ledgers', { asset: asset.internal, aclass: 'currency', type: 'trade',
        start: String(start), end: String(end), ofs: String(offset), without_count: 'false' }, wallet.account_id);
      if (echoes(value, credentials)) throw new KrakenLedgerReadError('incomplete');
      return parseKrakenLedgerPage(value, accountId, asset.internal, start, end, offset);
    }
    const first = await page(0), records = [...first.records];
    if (first.count > 50) {
      const second = await page(50);
      if (second.count !== first.count || (records.length && second.records.length &&
        compareKrakenLedgerTime(records.at(-1)!.raw.time, second.records[0].raw.time) < 0)) throw new KrakenLedgerReadError('incomplete');
      records.push(...second.records);
    }
    if (records.length !== first.count || new Set(records.map(r => r.ledgerId)).size !== records.length) throw new KrakenLedgerReadError('incomplete');
    const again = await page(0);
    if (again.count !== first.count || again.fingerprint !== first.fingerprint) throw new KrakenLedgerReadError('incomplete');
    const finalWallet = selectKrakenLedgerWallet(await read('/0/private/ListWalletAccounts'));
    if (JSON.stringify(wallet) !== JSON.stringify(finalWallet) || JSON.stringify(key) !== JSON.stringify(await keyInfo())) throw new KrakenLedgerReadError('identity');
    budget();
    const included = records.filter(r => compareKrakenLedgerTime(r.raw.time, String(range.startTime / 1000)) >= 0 &&
      compareKrakenLedgerTime(r.raw.time, String(range.endExclusive / 1000)) < 0);
    return krakenLedgerResultSchema.parse({ schemaVersion: 1, ownerId: input.ownerId, accountId,
      scope: { asset: input.asset, startDate: input.startDate, endDate: input.endDate }, requestedRange: range,
      requestedAt: new Date(startedAt).toISOString(), fetchedAt: new Date().toISOString(),
      source: 'Kraken main wallet trade ledgers', endpoint: '/0/private/Ledgers', walletType: 'main',
      status: 'complete', coverageBasis: 'provider-pages', count: first.count, boundaryExcludedCount: records.length - included.length,
      pagesRead: Math.max(1, Math.ceil(first.count / 50)), numberEncoding: 'exact-text-with-json-number-fields',
      connectorValidation: 'spec-and-synthetic', records: included,
    });
  } finally {
    secret.fill(0);
    if (inFlight.get(keyHash)?.token === token) inFlight.delete(keyHash);
  }
}
