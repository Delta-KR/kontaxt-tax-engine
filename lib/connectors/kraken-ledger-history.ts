import { z } from 'zod';
import { krakenKeySchema, krakenSecretSchema } from './kraken-input';

export const KRAKEN_LEDGER_SOURCE_URL = 'https://docs.kraken.com/api-reference/account-data/get-ledgers-info';
export const KRAKEN_LEDGER_ENDPOINT = '/0/private/Ledgers';
export const KRAKEN_LEDGER_MAX_RECORDS = 100;
export const KRAKEN_LEDGER_ASSETS = {
  BTC: { internal: 'XXBT', altname: 'XBT' },
  USD: { internal: 'ZUSD', altname: 'USD' },
} as const;
const DAY = 86_400_000, KST = 9 * 3_600_000;
export const krakenLedgerScopeSchema = z.object({
  asset: z.enum(['BTC', 'USD']), startDate: z.string().date(), endDate: z.string().date(),
}).strict();
export type KrakenLedgerScope = z.infer<typeof krakenLedgerScopeSchema>;
export const krakenLedgerRequestSchema = krakenLedgerScopeSchema.extend({
  ownerId: z.string().guid(), apiKey: krakenKeySchema, apiSecret: krakenSecretSchema,
}).strict();
export type KrakenLedgerRequest = z.infer<typeof krakenLedgerRequestSchema>;
export function krakenLedgerTimeRange(scope: KrakenLedgerScope, now = Date.now()) {
  if (!krakenLedgerScopeSchema.safeParse(scope).success || !Number.isSafeInteger(now)) return null;
  const today = Math.floor((now + KST) / DAY) * DAY - KST;
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const endExclusive = Date.parse(`${scope.endDate}T00:00:00+09:00`) + DAY;
  if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endExclusive) ||
    startTime < today - 31 * DAY || endExclusive > today || endExclusive <= startTime ||
    endExclusive - startTime > 7 * DAY || endExclusive + 120_000 > now) return null;
  return { startTime, endExclusive };
}

const text = z.string().max(256).refine(s => !/[\u0000-\u001f\u007f]/.test(s));
const identifier = z.string().min(1).max(80).regex(/^[A-Za-z0-9-]+$/);
export const krakenLedgerTimeSchema = z.string().max(64).regex(/^\d{1,12}(?:\.\d{1,30})?$/);
export const KRAKEN_LEDGER_OPTIONAL_FIELDS = ['refid', 'subtype', 'amount', 'fee', 'balance'] as const;
export const KRAKEN_LEDGER_RAW_FIELDS = ['time', 'type', 'aclass', 'asset', ...KRAKEN_LEDGER_OPTIONAL_FIELDS] as const;
const fieldName = z.enum(KRAKEN_LEDGER_OPTIONAL_FIELDS);
const fieldList = z.array(fieldName).max(5).refine(v => new Set(v).size === v.length);
export const krakenLedgerRawSchema = z.object({
  time: krakenLedgerTimeSchema, type: z.literal('trade'), aclass: z.literal('currency'),
  asset: z.enum(['XXBT', 'ZUSD']), refid: text.nullable().optional(), subtype: text.nullable().optional(),
  amount: text.nullable().optional(), fee: text.nullable().optional(), balance: text.nullable().optional(),
}).strict();
export type KrakenLedgerRaw = z.infer<typeof krakenLedgerRawSchema>;
export function krakenLedgerFieldStates(raw: KrakenLedgerRaw) {
  return {
    missingFields: KRAKEN_LEDGER_OPTIONAL_FIELDS.filter(k => raw[k] === undefined),
    nullFields: KRAKEN_LEDGER_OPTIONAL_FIELDS.filter(k => raw[k] === null),
    blankFields: KRAKEN_LEDGER_OPTIONAL_FIELDS.filter(k => raw[k] === ''),
    unverifiedFields: (['amount', 'fee', 'balance'] as const).filter(k =>
      typeof raw[k] === 'string' && raw[k] !== '' && !/^[+-]?\d+(?:\.\d+)?$/.test(raw[k]!)),
  };
}
/** Compare decimal Unix seconds without rounding its original number token. */
export function compareKrakenLedgerTime(a: string, b: string): number {
  krakenLedgerTimeSchema.parse(a); krakenLedgerTimeSchema.parse(b);
  const [ai, af = ''] = a.split('.'), [bi, bf = ''] = b.split('.');
  const scale = Math.max(af.length, bf.length);
  const av = BigInt(ai + af.padEnd(scale, '0')), bv = BigInt(bi + bf.padEnd(scale, '0'));
  return av < bv ? -1 : av > bv ? 1 : 0;
}
export function krakenLedgerTimeIso(time: string) {
  krakenLedgerTimeSchema.parse(time);
  const [seconds, fraction = ''] = time.split('.');
  return new Date(Number(BigInt(seconds) * 1000n + BigInt((fraction + '000').slice(0, 3)))).toISOString();
}
export function krakenLedgerSourceId(accountId: string, ledgerId: string) {
  return `kraken-ledger:${accountId}:${ledgerId}`;
}
export const krakenLedgerRecordSchema = z.object({
  sourceId: z.string().max(256), ledgerId: identifier, raw: krakenLedgerRawSchema,
  jsonNumberFields: z.tuple([z.literal('time')]), missingFields: fieldList, nullFields: fieldList,
  blankFields: fieldList, unverifiedFields: fieldList,
}).strict().superRefine((value, ctx) => {
  const states = krakenLedgerFieldStates(value.raw);
  for (const k of ['missingFields', 'nullFields', 'blankFields', 'unverifiedFields'] as const) {
    if (JSON.stringify([...value[k]].sort()) !== JSON.stringify([...states[k]].sort())) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid field-state evidence' });
    }
  }
});
export type KrakenLedgerRecord = z.infer<typeof krakenLedgerRecordSchema>;
export const krakenLedgerResultSchema = z.object({
  schemaVersion: z.literal(1), ownerId: z.string().guid(), accountId: z.string().regex(/^[a-f0-9]{64}$/),
  scope: krakenLedgerScopeSchema,
  requestedRange: z.object({ startTime: z.number().int().safe(), endExclusive: z.number().int().safe() }).strict(),
  requestedAt: z.string().datetime(), fetchedAt: z.string().datetime(),
  source: z.literal('Kraken main wallet trade ledgers'), endpoint: z.literal(KRAKEN_LEDGER_ENDPOINT),
  walletType: z.literal('main'), status: z.literal('complete'), coverageBasis: z.literal('provider-pages'),
  count: z.number().int().min(0).max(100), boundaryExcludedCount: z.number().int().min(0).max(100),
  pagesRead: z.number().int().min(1).max(2),
  numberEncoding: z.literal('exact-text-with-json-number-fields'),
  connectorValidation: z.literal('spec-and-synthetic'), records: z.array(krakenLedgerRecordSchema).max(100),
}).strict().superRefine((value, ctx) => {
  const start = Date.parse(`${value.scope.startDate}T00:00:00+09:00`);
  const end = Date.parse(`${value.scope.endDate}T00:00:00+09:00`) + DAY;
  const invalid = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid raw ledger evidence' });
  if (start !== value.requestedRange.startTime || end !== value.requestedRange.endExclusive ||
    end <= start || end - start > 7 * DAY || Date.parse(value.fetchedAt) < Date.parse(value.requestedAt) ||
    value.count !== value.records.length + value.boundaryExcludedCount ||
    value.pagesRead !== Math.max(1, Math.ceil(value.count / 50))) invalid();
  const ids = new Set<string>();
  for (const record of value.records) {
    if (record.raw.asset !== KRAKEN_LEDGER_ASSETS[value.scope.asset].internal || ids.has(record.ledgerId) ||
      record.sourceId !== krakenLedgerSourceId(value.accountId, record.ledgerId) ||
      compareKrakenLedgerTime(record.raw.time, String(start / 1000)) < 0 ||
      compareKrakenLedgerTime(record.raw.time, String(end / 1000)) >= 0) invalid();
    ids.add(record.ledgerId);
  }
});
export type KrakenLedgerResult = z.infer<typeof krakenLedgerResultSchema>;
export type KrakenLedgerActionResult = { ok: true; result: KrakenLedgerResult } | { ok: false; error: string; retryAt?: number };

function protectedText(value: string) {
  return !!value && (/^\s*[=+@'-]/.test(value) || /^\s*[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?\s*$/i.test(value));
}
function cell(value: unknown) {
  const raw = value === null || value === undefined ? '' : String(value);
  return `"${(protectedText(raw) ? "'" + raw : raw).replace(/"/g, '""')}"`;
}
export function krakenLedgerJson(result: KrakenLedgerResult) {
  return JSON.stringify(krakenLedgerResultSchema.parse(result), null, 2);
}
export function krakenLedgerCsv(result: KrakenLedgerResult) {
  const data = krakenLedgerResultSchema.parse(result);
  const metadata: [string, unknown][] = [
    ['format', 'Selected Kraken ledger evidence; not the original HTTP body or tax import'],
    ['source', data.source], ['asset', data.scope.asset], ['startDate', data.scope.startDate], ['endDate', data.scope.endDate],
    ['accountScopeId', data.accountId], ['fetchedAt', data.fetchedAt], ['countIncludingBoundary', data.count],
    ['boundaryExcludedCount', data.boundaryExcludedCount], ['coverageBasis', 'provider-pages; indexing completeness is not verified'],
    ['connectorValidation', 'spec-and-synthetic; real account reconciliation not performed'],
    ['restoration', 'protectedFields marks one added apostrophe; missingFields/nullFields/blankFields distinguish absent/null/empty. JSON preserves these states. time is exact source number text; jsonNumberFields marks its original type.'],
  ];
  const lines = [['metadata', 'value', 'protectedFields'].map(cell).join(',')];
  for (const [key, value] of metadata) {
    const text = String(value);
    lines.push([cell(key), text ? `"'${text.replace(/"/g, '""')}"` : '""', cell(text ? 'value' : '')].join(','));
  }
  const columns = ['sourceId', 'ledgerId', ...KRAKEN_LEDGER_RAW_FIELDS] as const;
  lines.push('', [...columns, 'jsonNumberFields', 'missingFields', 'nullFields', 'blankFields', 'unverifiedFields', 'protectedFields'].map(cell).join(','));
  for (const record of data.records) {
    const values = [record.sourceId, record.ledgerId, ...KRAKEN_LEDGER_RAW_FIELDS.map(k => record.raw[k])];
    // Every nonempty selected source field is exported as protected text,
    // including unverified scientific notation and an original apostrophe.
    const rawCells = values.map(v => v === null || v === undefined || v === '' ? '""' : `"'${String(v).replace(/"/g, '""')}"`);
    lines.push([...rawCells, ...[record.jsonNumberFields.join('|'), record.missingFields.join('|'), record.nullFields.join('|'),
      record.blankFields.join('|'), record.unverifiedFields.join('|'), columns.filter((_, i) => values[i] !== null && values[i] !== undefined && values[i] !== '').join('|')].map(cell)].join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}
