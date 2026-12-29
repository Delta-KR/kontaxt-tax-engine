import type { SpotExchangeId } from '@/lib/exchanges/spot-catalog';
import { CONFIRMED_CSV_FORMATS } from './mapped-spot-csv.confirmed-formats';
import { KNOWN_CSV_FORMATS } from './mapped-spot-csv.known-formats';
import { readMappedSpotCsvRows, type MappedSpotCsvDelimiter } from './mapped-spot-csv.types';

type RegisteredFormat = { exchangeId: SpotExchangeId; delimiter: MappedSpotCsvDelimiter; headers: readonly string[] };

/** Web upload routing only. Every exchange whose registered header row and delimiter equal the sample's first record,
 * read exactly as the column analyzer and the mapped parser read it (BOM, blank records, trimmed cells, NFC as is).
 * A header the reader refuses, or any partial, reordered or other-delimiter match, recognizes nothing. */
export function recognizeCsvFormatExchanges(
  sample: string, formats: readonly RegisteredFormat[] = [...CONFIRMED_CSV_FORMATS, ...KNOWN_CSV_FORMATS],
): SpotExchangeId[] {
  const found = new Set<SpotExchangeId>();
  for (const delimiter of new Set(formats.map((format) => format.delimiter))) {
    let headers: string[];
    try { headers = readMappedSpotCsvRows(sample, delimiter, true).headers; } catch { continue; }
    for (const format of formats) {
      if (format.delimiter === delimiter && format.headers.length === headers.length && format.headers.every((header, index) => header === headers[index]))
        found.add(format.exchangeId);
    }
  }
  return [...found];
}
