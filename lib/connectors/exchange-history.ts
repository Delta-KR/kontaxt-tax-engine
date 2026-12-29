import { coinoneSpotHistoryRequestSchema, coinoneSpotHistoryResultSchema, coinoneSpotHistoryTimeRange, coinoneSpotHistoryJson, coinoneSpotHistoryCsv, COINONE_SPOT_MAX_DAYS, COINONE_SPOT_MAX_RECORDS } from './coinone-spot-history';
import { extendedDexSpotHistoryRequestSchema, extendedDexSpotHistoryResultSchema, extendedDexSpotHistoryTimeRange, extendedDexSpotHistoryJson, extendedDexSpotHistoryCsv } from './extended-dex-spot-history';
import { revolutxSpotHistoryRequestSchema, revolutxSpotHistoryResultSchema, revolutxSpotHistoryTimeRange, revolutxSpotHistoryJson, revolutxSpotHistoryCsv } from './revolutx-spot-history';
import { bitkubOrderHistoryRequestSchema, bitkubOrderHistoryResultSchema, bitkubOrderHistoryTimeRange, bitkubOrderHistoryJson, bitkubOrderHistoryCsv } from './bitkub-order-history';
import { exmoSpotHistoryRequestSchema, exmoSpotHistoryResultSchema, exmoSpotHistoryTimeRange, exmoSpotHistoryJson, exmoSpotHistoryCsv } from './exmo-spot-history';
import { z } from 'zod';
import { isExcludedSpotExchange } from '@/lib/exchanges/support-policy';
import { spotApiCapability, type SpotCredentialKey } from '@/lib/exchanges/spot-api-capabilities';
import { spotHistoryRequestSchema, spotHistoryResultSchema, spotHistoryTimeRange, spotHistoryJson, spotHistoryCsv, spotHistoryLimits } from './spot-history';
import { isDirectSpotHistoryProvider, directSpotHistoryRequestSchema, directSpotHistoryResultSchema, directSpotHistoryTimeRange, directSpotHistoryJson, directSpotHistoryCsv } from './direct-spot-history.types';
import { KOREAN_SPOT_EXCHANGES, koreanSpotHistoryRequestSchema, koreanSpotHistoryResultSchema, koreanSpotHistoryTimeRange, koreanSpotHistoryJson, koreanSpotHistoryCsv } from './korean-spot-history';
import { isZaifZoomexHistoryProvider, ZAIF_ZOOMEX_HISTORY_CAPABILITIES, zaifZoomexHistoryRequestSchema, zaifZoomexHistoryResultSchema, zaifZoomexHistoryTimeRange, zaifZoomexHistoryJson, zaifZoomexHistoryCsv } from './zaif-zoomex-history';
import { LIMITED_SPOT_PROVIDERS, limitedSpotHistoryRequestSchema, limitedSpotHistoryResultSchema, limitedSpotHistoryTimeRange, limitedSpotHistoryJson, limitedSpotHistoryCsv, type LimitedSpotExchangeId } from './limited-spot-history';
import { isRegionalSpotHistoryProvider, REGIONAL_SPOT_HISTORY_CAPABILITIES, regionalSpotHistoryRequestSchema, regionalSpotHistoryResultSchema, regionalSpotHistoryTimeRange, regionalSpotHistoryJson, regionalSpotHistoryCsv } from './regional-spot-history';
import { BICONOMY_HOTCOIN_PROVIDERS, biconomyHotcoinHistoryRequestSchema, biconomyHotcoinHistoryResultSchema, biconomyHotcoinHistoryTimeRange, biconomyHotcoinHistoryJson, biconomyHotcoinHistoryCsv, type BiconomyHotcoinExchangeId } from './biconomy-hotcoin-history';
import { EXTENDED_SPOT_PROVIDERS, extendedSpotHistoryRequestSchema, extendedSpotHistoryResultSchema, extendedSpotHistoryTimeRange, extendedSpotHistoryJson, extendedSpotHistoryCsv, type ExtendedSpotExchangeId } from './extended-spot-history';

export const exchangeHistoryRequestSchema = z.union([coinoneSpotHistoryRequestSchema, revolutxSpotHistoryRequestSchema, extendedDexSpotHistoryRequestSchema, exmoSpotHistoryRequestSchema, bitkubOrderHistoryRequestSchema, zaifZoomexHistoryRequestSchema, limitedSpotHistoryRequestSchema, regionalSpotHistoryRequestSchema, biconomyHotcoinHistoryRequestSchema, extendedSpotHistoryRequestSchema, koreanSpotHistoryRequestSchema, directSpotHistoryRequestSchema, spotHistoryRequestSchema]);
export const exchangeHistoryResultSchema = z.union([coinoneSpotHistoryResultSchema, revolutxSpotHistoryResultSchema, extendedDexSpotHistoryResultSchema, exmoSpotHistoryResultSchema, bitkubOrderHistoryResultSchema, zaifZoomexHistoryResultSchema, limitedSpotHistoryResultSchema, regionalSpotHistoryResultSchema, biconomyHotcoinHistoryResultSchema, extendedSpotHistoryResultSchema, koreanSpotHistoryResultSchema, directSpotHistoryResultSchema, spotHistoryResultSchema]);
export type ExchangeHistoryRequest = z.infer<typeof exchangeHistoryRequestSchema>;
export type ExchangeHistoryResult = z.infer<typeof exchangeHistoryResultSchema>;
export type ExchangeHistoryActionResult = { ok: true; result: ExchangeHistoryResult; ledgerReceipt?: string } | { ok: false; error: string; retryAt?: number };

export type ExchangeHistoryCredentialKey = SpotCredentialKey | 'apiPrivateKeyPem';
export function exchangeHistoryCapability(id: string): { kind: 'coinone' | 'direct' | 'ccxt' | 'korean' | 'extended' | 'native' | 'regional' | 'limited' | 'zaif-zoomex' | 'exmo' | 'bitkub-orders' | 'revolutx' | 'extended-dex'; maxRecords?: number; sourceUnit?: 'matched-order'; credentials: readonly ExchangeHistoryCredentialKey[]; maxDays: number; allowCurrentDay?: boolean; requiresAccessConfirmation?: boolean; accessNotice?: string; historyDays?: number | null; historyMonths?: number; secretFormat?: 'api-ec-pem' | 'api-ed25519-pem' } | null {
  if (isExcludedSpotExchange(id)) return null;
  if (id === 'coinone') return { kind: 'coinone', credentials: ['apiKey', 'secret'], maxDays: COINONE_SPOT_MAX_DAYS, maxRecords: COINONE_SPOT_MAX_RECORDS };
  if (id === 'revolutx') return { kind: 'revolutx', credentials: ['apiKey', 'apiPrivateKeyPem'], maxDays: 30, secretFormat: 'api-ed25519-pem' };
  if (id === 'extended') return { kind: 'extended-dex', credentials: ['apiKey'], maxDays: 31 };
  if (id === 'exmo') return { kind: 'exmo', credentials: ['apiKey', 'secret'], maxDays: 31 };
  if (id === 'bitkub') return { kind: 'bitkub-orders', credentials: ['apiKey', 'secret'], maxDays: 31, maxRecords: 60, historyDays: 90, sourceUnit: 'matched-order' };
  if (isZaifZoomexHistoryProvider(id)) { const p = ZAIF_ZOOMEX_HISTORY_CAPABILITIES[id]; return { kind: 'zaif-zoomex', credentials: p.credentials, maxDays: p.maxDays, accessNotice: p.constraints }; }
  if (Object.hasOwn(LIMITED_SPOT_PROVIDERS, id)) { const p = LIMITED_SPOT_PROVIDERS[id as LimitedSpotExchangeId]; return { kind: 'limited', credentials: p.credentials, maxDays: p.maxDays, allowCurrentDay: p.allowCurrentDay }; }
  if (isRegionalSpotHistoryProvider(id)) { const p = REGIONAL_SPOT_HISTORY_CAPABILITIES[id]; return { kind: 'regional', credentials: p.requiresPassword ? ['apiKey', 'secret', 'password'] : ['apiKey', 'secret'], maxDays: p.maxDays, requiresAccessConfirmation: p.requiresAccessConfirmation, accessNotice: p.accessNotice, historyDays: p.historyDays }; }
  if (Object.hasOwn(BICONOMY_HOTCOIN_PROVIDERS, id)) { const provider = BICONOMY_HOTCOIN_PROVIDERS[id as BiconomyHotcoinExchangeId]; return { kind: 'native', credentials: provider.credentials, maxDays: provider.maxDays }; }
  if (Object.hasOwn(EXTENDED_SPOT_PROVIDERS, id)) return { kind: 'extended', credentials: EXTENDED_SPOT_PROVIDERS[id as ExtendedSpotExchangeId].credentials, maxDays: 31 };
  if ((KOREAN_SPOT_EXCHANGES as readonly string[]).includes(id)) return { kind: 'korean', credentials: ['apiKey', 'secret'], maxDays: 7 };
  if (isDirectSpotHistoryProvider(id)) return { kind: 'direct', credentials: ['apiKey', 'secret'], maxDays: 31 };
  const capability = spotApiCapability(id);
  return capability.status === 'experimental' ? { kind: 'ccxt', credentials: capability.credentials, ...spotHistoryLimits(id), secretFormat: capability.secretFormat } : null;
}
export function exchangeHistoryTimeRange(input: ExchangeHistoryRequest, now = Date.now()) {
  const coinone = coinoneSpotHistoryRequestSchema.safeParse(input);
  if (coinone.success) return coinoneSpotHistoryTimeRange(coinone.data, now);
  const revolutx = revolutxSpotHistoryRequestSchema.safeParse(input);
  if (revolutx.success) return revolutxSpotHistoryTimeRange(revolutx.data, now);
  const extendedDex = extendedDexSpotHistoryRequestSchema.safeParse(input);
  if (extendedDex.success) return extendedDexSpotHistoryTimeRange(extendedDex.data, now);
  const exmo = exmoSpotHistoryRequestSchema.safeParse(input);
  if (exmo.success) return exmoSpotHistoryTimeRange(exmo.data, now);
  const bitkub = bitkubOrderHistoryRequestSchema.safeParse(input);
  if (bitkub.success) return bitkubOrderHistoryTimeRange(bitkub.data, now);
  const zaifZoomex = zaifZoomexHistoryRequestSchema.safeParse(input);
  if (zaifZoomex.success) return zaifZoomexHistoryTimeRange(zaifZoomex.data, now);
  const limited = limitedSpotHistoryRequestSchema.safeParse(input);
  if (limited.success) return limitedSpotHistoryTimeRange(limited.data, now);
  const regional = regionalSpotHistoryRequestSchema.safeParse(input);
  if (regional.success) return regionalSpotHistoryTimeRange(regional.data, now);
  const native = biconomyHotcoinHistoryRequestSchema.safeParse(input);
  if (native.success) return biconomyHotcoinHistoryTimeRange(native.data, now);
  const extended = extendedSpotHistoryRequestSchema.safeParse(input);
  if (extended.success) return extendedSpotHistoryTimeRange(extended.data, now);
  const korean = koreanSpotHistoryRequestSchema.safeParse(input);
  if (korean.success) return koreanSpotHistoryTimeRange(korean.data, now);
  const direct = directSpotHistoryRequestSchema.safeParse(input);
  return direct.success ? directSpotHistoryTimeRange(direct.data, now) : spotHistoryTimeRange(input, now);
}
export function exchangeHistoryJson(result: ExchangeHistoryResult) {
  const coinone = coinoneSpotHistoryResultSchema.safeParse(result);
  if (coinone.success) return coinoneSpotHistoryJson(coinone.data);
  const revolutx = revolutxSpotHistoryResultSchema.safeParse(result);
  if (revolutx.success) return revolutxSpotHistoryJson(revolutx.data);
  const extendedDex = extendedDexSpotHistoryResultSchema.safeParse(result);
  if (extendedDex.success) return extendedDexSpotHistoryJson(extendedDex.data);
  const exmo = exmoSpotHistoryResultSchema.safeParse(result);
  if (exmo.success) return exmoSpotHistoryJson(exmo.data);
  const bitkub = bitkubOrderHistoryResultSchema.safeParse(result);
  if (bitkub.success) return bitkubOrderHistoryJson(bitkub.data);
  const zaifZoomex = zaifZoomexHistoryResultSchema.safeParse(result);
  if (zaifZoomex.success) return zaifZoomexHistoryJson(zaifZoomex.data);
  const limited = limitedSpotHistoryResultSchema.safeParse(result);
  if (limited.success) return limitedSpotHistoryJson(limited.data);
  const regional = regionalSpotHistoryResultSchema.safeParse(result);
  if (regional.success) return regionalSpotHistoryJson(regional.data);
  const native = biconomyHotcoinHistoryResultSchema.safeParse(result);
  if (native.success) return biconomyHotcoinHistoryJson(native.data);
  const extended = extendedSpotHistoryResultSchema.safeParse(result);
  if (extended.success) return extendedSpotHistoryJson(extended.data);
  const korean = koreanSpotHistoryResultSchema.safeParse(result);
  if (korean.success) return koreanSpotHistoryJson(korean.data);
  const direct = directSpotHistoryResultSchema.safeParse(result);
  return direct.success ? directSpotHistoryJson(direct.data) : spotHistoryJson(spotHistoryResultSchema.parse(result));
}
export function exchangeHistoryCsv(result: ExchangeHistoryResult) {
  const coinone = coinoneSpotHistoryResultSchema.safeParse(result);
  if (coinone.success) return coinoneSpotHistoryCsv(coinone.data);
  const revolutx = revolutxSpotHistoryResultSchema.safeParse(result);
  if (revolutx.success) return revolutxSpotHistoryCsv(revolutx.data);
  const extendedDex = extendedDexSpotHistoryResultSchema.safeParse(result);
  if (extendedDex.success) return extendedDexSpotHistoryCsv(extendedDex.data);
  const exmo = exmoSpotHistoryResultSchema.safeParse(result);
  if (exmo.success) return exmoSpotHistoryCsv(exmo.data);
  const bitkub = bitkubOrderHistoryResultSchema.safeParse(result);
  if (bitkub.success) return bitkubOrderHistoryCsv(bitkub.data);
  const zaifZoomex = zaifZoomexHistoryResultSchema.safeParse(result);
  if (zaifZoomex.success) return zaifZoomexHistoryCsv(zaifZoomex.data);
  const limited = limitedSpotHistoryResultSchema.safeParse(result);
  if (limited.success) return limitedSpotHistoryCsv(limited.data);
  const regional = regionalSpotHistoryResultSchema.safeParse(result);
  if (regional.success) return regionalSpotHistoryCsv(regional.data);
  const native = biconomyHotcoinHistoryResultSchema.safeParse(result);
  if (native.success) return biconomyHotcoinHistoryCsv(native.data);
  const extended = extendedSpotHistoryResultSchema.safeParse(result);
  if (extended.success) return extendedSpotHistoryCsv(extended.data);
  const korean = koreanSpotHistoryResultSchema.safeParse(result);
  if (korean.success) return koreanSpotHistoryCsv(korean.data);
  const direct = directSpotHistoryResultSchema.safeParse(result);
  return direct.success ? directSpotHistoryCsv(direct.data) : spotHistoryCsv(spotHistoryResultSchema.parse(result));
}

export function exchangeHistoryMatchesRequest(result: ExchangeHistoryResult, request: ExchangeHistoryRequest): boolean {
  return result.ownerId === request.ownerId && result.exchangeSlug === request.exchangeSlug && result.scope.exchangeSlug === request.exchangeSlug &&
    result.scope.symbol === request.symbol && result.scope.startDate === request.startDate && result.scope.endDate === request.endDate &&
    (request.exchangeSlug !== 'extended' || ('nativeMarket' in request && 'nativeMarket' in result.scope && result.scope.nativeMarket === request.nativeMarket)) &&
    (request.exchangeSlug !== 'korbit' || ('accountSeq' in result.scope ? result.scope.accountSeq : undefined) === ('accountSeq' in request ? request.accountSeq ?? '1' : '1')) &&
    (request.exchangeSlug !== 'coinbase-exchange' ||
      ('coinbaseExchangeEvidence' in result ? result.coinbaseExchangeEvidence?.request.after : undefined) ===
      ('coinbaseAfter' in request ? request.coinbaseAfter : undefined)) &&
    (request.exchangeSlug !== 'htx' ||
      ('htxEvidence' in result ? result.htxEvidence?.request.from : undefined) ===
      ('htxFrom' in request ? request.htxFrom : undefined));
}
