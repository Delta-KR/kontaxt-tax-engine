import listed from './data/spot-exchanges.json';
import nativeSupplemental from './data/native-api-supplemental-20260910.json';
import supplemental from './data/api-spot-supplemental-20260909.json';
import { exchangeLabel as nativeExchangeLabel, type ExchangeId } from './manifest';
import { isExcludedSpotExchange } from './support-policy';

/** Source identity is broader than native parsers. */
export type ListedSpotExchangeId = keyof typeof listed;
export type SpotExchangeId = ListedSpotExchangeId | keyof typeof supplemental.exchanges | keyof typeof nativeSupplemental.exchanges;

export interface SpotExchangeFileSupport {
  /** mapped_csv requires the user to map columns; it is not a native export parser. */
  readonly mode: 'native' | 'mapped_csv';
  readonly format: 'PDF' | 'CSV';
  readonly parserId?: ExchangeId;
  readonly validation: string;
}

export type SpotExchangeApiSupport =
  | {
      readonly status: 'native';
      /** Raw source records do not imply integration into the tax trade collection. */
      readonly output: 'trade_collection' | 'source_records';
      readonly validation: string;
    }
  | {
      readonly status: 'research';
      readonly validation: string;
    };

export interface SpotExchange {
  readonly id: SpotExchangeId;
  readonly membership: 'listed' | 'api-supplemental';
  readonly name: string;
  /** Stable engine label; must fit the existing 32-character exchange field. */
  readonly exportName: string;
  readonly website?: string;
  readonly aliases: readonly string[];
  readonly file: SpotExchangeFileSupport;
  readonly api: SpotExchangeApiSupport;
}

const nativeFileSupport: Partial<Record<SpotExchangeId, SpotExchangeFileSupport>> = {
  upbit: {
    mode: 'native', format: 'PDF', parserId: 'upbit',
    validation: 'Existing Upbit transaction-table PDF parser and parser fixtures; file variants still require source comparison.',
  },
  binance: {
    mode: 'native', format: 'CSV', parserId: 'binance',
    validation: 'Existing Binance spot trade-history CSV parser and parser fixtures; futures exports are excluded.',
  },
  bitget: {
    mode: 'native', format: 'CSV', parserId: 'bitget',
    validation: 'Existing Bitget spot trade-history CSV parser and parser fixtures.',
  },
  bybit: {
    mode: 'native', format: 'CSV', parserId: 'bybit',
    validation: 'Existing Bybit spot trade-history CSV parser and parser fixtures.',
  },
  kraken: {
    mode: 'native', format: 'CSV', parserId: 'kraken',
    validation: 'Official Trades CSV specification and synthetic fixture tests; an actual downloaded export remains unverified.',
  },
};

const nativeApiSupport: Partial<Record<SpotExchangeId, SpotExchangeApiSupport>> = {
  binance: {
    status: 'native', output: 'trade_collection',
    validation: 'Existing manual read-only spot importer and mocked response tests; this catalog adds no live-account evidence.',
  },
  bybit: {
    status: 'native', output: 'trade_collection',
    validation: 'Existing spot importer and synthetic response tests; actual authenticated account reconciliation remains unverified.',
  },
  okx: {
    status: 'native', output: 'trade_collection',
    validation: 'Existing spot importer and synthetic response tests; actual authenticated account reconciliation remains unverified.',
  },
  kraken: {
    status: 'native', output: 'trade_collection',
    validation: 'Existing spot importer and synthetic response tests; actual authenticated account reconciliation remains unverified.',
  },
  bitget: {
    status: 'native', output: 'trade_collection',
    validation: 'UTA native spot fill and market evidence, signed review and ledger import under bounded source contracts; synthetic private responses, actual account reconciliation unverified.',
  },
  kucoin: {
    status: 'native', output: 'trade_collection',
    validation: 'Classic native fill and public symbol evidence, signed review and ledger import for explicit zero-fee/zero-tax executions only; positive fees remain raw-only, actual account reconciliation unverified.',
  },
};

const compatibilityAliases = { 'gate-io': 'gate' } as const satisfies Record<string, SpotExchangeId>;
// Reuse established Korean labels; add only explicitly known catalog aliases.
const koreanAliases: Partial<Record<SpotExchangeId, string>> = {
  ...nativeExchangeLabel,
  coinone: '코인원',
  bithumb: '빗썸',
  korbit: '코빗',
};
// These current names resolve to the same
// stable source identity (official docs redirect and rename checked 2026-09-22).
const currentNameAliases: Partial<Record<SpotExchangeId, readonly string[]>> = {
  gate: ['Gate.io'],
  htx: ['HTX (후오비)', 'Huobi', 'Huobi Global', '후오비'],
  bittrade: ['BitTrade (일본)', 'Huobi Japan', '후오비 재팬', '후오비 일본', 'フォビジャパン'],
  korbit: ['Digital X', 'DigitalX', '디지털엑스'],
};

/** Keep existing parser/connector labels stable even if an exchange is renamed. */
const engineNames: Partial<Record<SpotExchangeId, string>> = {
  upbit: 'Upbit', binance: 'Binance', bitget: 'Bitget', bybit: 'Bybit', kraken: 'Kraken',
  okx: 'OKX', kucoin: 'KuCoin',
};

const mappedFileSupport: SpotExchangeFileSupport = Object.freeze({
  mode: 'mapped_csv', format: 'CSV',
  validation: 'Manual column mapping only; the exchange-native export format has not been validated.',
});
const researchApiSupport: SpotExchangeApiSupport = Object.freeze({
  status: 'research',
  validation: 'Private trade-history API availability, authentication, pagination, and account reconciliation are not verified.',
});

export const SPOT_EXCHANGES: readonly SpotExchange[] = Object.freeze(
  (Object.keys(listed) as ListedSpotExchangeId[])
    .map((id): SpotExchange => {
      const row = listed[id];
      const koreanAlias = koreanAliases[id];
      return Object.freeze({
        id, membership: 'listed', name: row.name,
        exportName: engineNames[id] ?? row.name,
        aliases: Object.freeze([
          ...Object.entries(compatibilityAliases).filter(([, canonicalId]) => canonicalId === id).map(([alias]) => alias),
          ...(koreanAlias ? [koreanAlias] : []),
          ...(currentNameAliases[id] ?? []),
        ]),
        file: Object.freeze(nativeFileSupport[id] ?? mappedFileSupport),
        api: Object.freeze(nativeApiSupport[id] ?? researchApiSupport),
      });
    }),
);

const supplementalRows = { ...supplemental.exchanges, ...nativeSupplemental.exchanges };
export const SUPPLEMENTAL_SPOT_EXCHANGES: readonly SpotExchange[] = Object.freeze(
  (Object.keys(supplementalRows) as (keyof typeof supplementalRows)[]).map((id): SpotExchange => {
    const row = supplementalRows[id];
    return Object.freeze({ id, membership: 'api-supplemental',  name: row.name, exportName: row.exportName, website: row.website, aliases: Object.freeze(row.aliases),
      file: mappedFileSupport, api: researchApiSupport });
  }),
);
export const ALL_SPOT_EXCHANGES: readonly SpotExchange[] = Object.freeze([...SPOT_EXCHANGES, ...SUPPLEMENTAL_SPOT_EXCHANGES]);
/** Current import/support choices; ALL_SPOT_EXCHANGES retains historical identities. */
export const SUPPORTED_SPOT_EXCHANGES: readonly SpotExchange[] = Object.freeze(
  ALL_SPOT_EXCHANGES.filter(exchange => !isExcludedSpotExchange(exchange.id)),
);
const exchangeById = new Map(ALL_SPOT_EXCHANGES.map((exchange) => [exchange.id, exchange]));

/** Canonical ids only: aliases must not pass a type guard for a different string. */
export function isSpotExchangeId(value: unknown): value is SpotExchangeId {
  return typeof value === 'string' && exchangeById.has(value as SpotExchangeId);
}

/** New imports must use the current support policy, not only a known identity. */
export function isSupportedSpotExchangeId(value: unknown): value is SpotExchangeId {
  return isSpotExchangeId(value) && !isExcludedSpotExchange(value);
}

export function normalizeSpotExchangeId(value: unknown): SpotExchangeId | undefined {
  if (isSpotExchangeId(value)) return value;
  if (typeof value !== 'string' || !Object.hasOwn(compatibilityAliases, value)) return undefined;
  return compatibilityAliases[value as keyof typeof compatibilityAliases];
}

export function getSpotExchange(value: unknown): SpotExchange | undefined {
  const id = normalizeSpotExchangeId(value);
  return id === undefined ? undefined : exchangeById.get(id);
}
