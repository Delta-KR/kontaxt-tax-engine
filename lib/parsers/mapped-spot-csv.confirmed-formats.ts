// 거래소가 직접 확인해 준 CSV 양식을 적는 자리. 데이터와 타입만 두고 실행 시점 import 는 쓰지 않는다.
import type { SpotExchangeId } from '@/lib/exchanges/spot-catalog';
import type { MappedSpotCsvConfig, MappedSpotCsvDelimiter } from './mapped-spot-csv.types';

type Column = keyof MappedSpotCsvConfig['columns'];
export type ConfirmedCsvPresetField = 'timestampFormat' | 'timezone' | 'sideValues' | 'pair' | 'feeFormat' | 'amountFormat' | `columns.${Column}`;
/** Fills only what a file leaves blank. Never constants, accountLabel, exchangeId or delimiter. */
export interface ConfirmedCsvPreset {
  columns?: Partial<MappedSpotCsvConfig['columns']>;
  timestampFormat?: MappedSpotCsvConfig['timestampFormat'];
  timezone?: MappedSpotCsvConfig['timezone'];
  sideValues?: MappedSpotCsvConfig['sideValues'];
  pair?: MappedSpotCsvConfig['pair'];
  feeFormat?: MappedSpotCsvConfig['feeFormat'];
  amountFormat?: MappedSpotCsvConfig['amountFormat'];
}
/** 'spec-statement' is written text from the exchange; 'sample-observation' is read off its sample file. */
export interface ConfirmedCsvBasis { kind: 'spec-statement' | 'sample-observation'; note: string }
export interface ConfirmedCsvFormat {
  /** Lowercase, never reused. Rows would carry confirmedFormatKey(), which must match FORMAT_ID_PATTERN. */
  id: string;
  version: number;
  exchangeId: SpotExchangeId;
  delimiter: MappedSpotCsvDelimiter;
  /** The exact trimmed NFC header row in file order. Matching needs the same columns, order and spelling. */
  headers: readonly string[];
  preset: ConfirmedCsvPreset;
  /** One entry per preset field and column. SPEC_STATEMENT_FIELDS need 'spec-statement'. */
  basis: Partial<Record<ConfirmedCsvPresetField, ConfirmedCsvBasis>>;
  evidence: {
    /** 'official-spec' is the exchange's written field description. Its header row must be quoted there verbatim. */
    kind: 'official-sample' | 'official-spec';
    /** Neutral until the exchange agrees to be named as the provider, e.g. '거래소 제공 거래내역 샘플 CSV'. */
    title: string;
    /** A public https URL or an opaque ID for an original kept elsewhere. */
    reference: string;
    receivedAt: string;
    /** Of the original as delivered. */
    sha256?: string;
    /** True only after the exchange agreed to be named as the provider of this evidence. */
    providerNamed?: boolean;
  };
  /** YYYY-MM-DD. Shown to users; there is no automatic expiry. */
  confirmedAt: string;
}

/** Timezone, side meaning, pair order and gross amount need written official text. */
export const SPEC_STATEMENT_FIELDS: readonly ConfirmedCsvPresetField[] = ['timezone', 'sideValues', 'pair', 'columns.total'];
/** The one grammar for a stamped format id, `${id}@${version}`. Kept short because rows would carry it. */
export const FORMAT_ID_PATTERN = /^[a-z0-9]+(?:[.-][a-z0-9]+)*@[1-9]\d{0,3}$/;
export const MAX_FORMAT_ID_LENGTH = 32;
export const confirmedFormatKey = (format: Pick<ConfirmedCsvFormat, 'id' | 'version'>) => `${format.id}@${format.version}`;

/** Empty here: add an entry only for material the exchange allowed you to publish. */
export const CONFIRMED_CSV_FORMATS: readonly ConfirmedCsvFormat[] = Object.freeze([] as ConfirmedCsvFormat[]);

/** Same exchange, same delimiter, same ordered header row. */
export const sameCsvFormatKey = (format: { exchangeId: string; delimiter: string; headers: readonly string[] }, exchangeId: string, headers: readonly string[], delimiter: string) =>
  format.exchangeId === exchangeId && format.delimiter === delimiter
    && format.headers.length === headers.length && format.headers.every((header, index) => header === headers[index]);

/** The single entry with the same exchange, delimiter and ordered header row; never a partial or cross-exchange match. */
export function findConfirmedCsvFormat(
  exchangeId: string, headers: readonly string[], delimiter: string, formats: readonly ConfirmedCsvFormat[] = CONFIRMED_CSV_FORMATS,
): ConfirmedCsvFormat | undefined {
  const matches = formats.filter((format) => sameCsvFormatKey(format, exchangeId, headers, delimiter));
  return matches.length === 1 ? matches[0] : undefined;
}
