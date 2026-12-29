import Papa from 'papaparse';
import { ALL_SPOT_EXCHANGES, type SpotExchangeId } from './spot-catalog';

export const FILE_SOURCE_SAMPLE_MAX_BYTES = 65_536;
export const FILE_SOURCE_SAMPLE_MAX_ROWS = 256;
const MAX_COLUMNS = 64, MAX_CELL_CHARS = 4096;
export interface FileSourceEvidence {
  kind: 'filename' | 'column' | 'metadata' | 'native-header';
  exchangeId: SpotExchangeId;
  /** A catalog label, not arbitrary uploaded content. */
  matchedAlias?: string;
  field?: string;
  /** One-based CSV record, including metadata records. */
  row?: number;
  /** A source-format hint only; never authority to bypass a native parser. */
  formatId?: string;
}
export interface FileSourceDetection {
  status: 'identified' | 'ambiguous' | 'unknown';
  exchangeId?: SpotExchangeId;
  candidates: SpotExchangeId[];
  evidence: FileSourceEvidence[];
  /** Explicit source fields occurred; their blank/unknown values need review. */
  sourceDeclarations?: true;
  reason: 'single-source' | 'conflicting-sources' | 'no-source-evidence' | 'invalid-source-evidence' | 'sample-limit-exceeded';
}
const normalize = (value: string) => value.trim().toLowerCase();
const sourceFields = new Set(['exchange', 'exchangename', 'exchangeid', 'sourceexchange', 'source', '거래소', '거래소명']);
/** Header spelling variants only. Generic sourceId is a transaction identity,
 * not an exchange name, and source asset/rate/counterparty columns are excluded. */
export function isFileSourceColumn(header: string): boolean {
  return typeof header === 'string' && sourceFields.has(normalize(header).replace(/[\s_-]+/g, ''));
}
const catalogLabels = ALL_SPOT_EXCHANGES.flatMap(exchange =>
  [...new Set([exchange.id, exchange.name, exchange.exportName, ...exchange.aliases])].map(label => ({ id: exchange.id, label, normalized: normalize(label) })));
const exact = new Map<string, { id: SpotExchangeId; label: string }[]>();
for (const entry of catalogLabels) {
  const values = exact.get(entry.normalized) ?? [];
  if (!values.some(value => value.id === entry.id)) values.push({ id: entry.id, label: entry.label });
  exact.set(entry.normalized, values);
}

/** A unique exact catalog label after trim/casefold, never URL or substring matching. */
export function resolveFileSourceValue(value: unknown): SpotExchangeId | undefined {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) return undefined;
  const matches = exact.get(normalize(value));
  return matches?.length === 1 ? matches[0].id : undefined;
}

/** Signatures describe the known source columns, not economic validity. Keep
 * aligned with the registered parsers; parity tests cover every native CSV.
 * Bitfinex deliberately has no tax-ledger parser in the native registry. */
const signatures: readonly { exchangeId: SpotExchangeId; formatId: string; required: readonly string[]; allowed?: readonly string[] }[] = [
  { exchangeId: 'binance', formatId: 'binance-spot', required: ['Time', 'Pair', 'Side', 'Price', 'Executed', 'Amount', 'Fee'] },
  { exchangeId: 'bitget', formatId: 'bitget-spot', required: ['Date', 'Trading pair', 'Base Asset', 'Quote Asset', 'Direction', 'Price', 'Amount', 'Total', 'Fee', 'Fee Coin'] },
  { exchangeId: 'bybit', formatId: 'bybit-spot', required: ['Spot Pairs', 'Order Type', 'Direction', 'feeCoin', 'ExecFeeV2', 'Filled Value', 'Filled Price', 'Filled Quantity', 'Fees', 'Transaction ID', 'Order No.', 'Timestamp (UTC)'] },
  { exchangeId: 'kraken', formatId: 'kraken-trades', required: ['txid', 'ordertxid', 'pair', 'time', 'type', 'ordertype', 'price', 'cost', 'fee', 'vol', 'margin', 'misc', 'ledgers'] },
  { exchangeId: 'bitfinex', formatId: 'bitfinex-trades-source-csv', required: ['#', 'PAIR', 'AMOUNT', 'PRICE', 'FEE', 'FEE CURRENCY', 'DATE', 'ORDER ID'],
    allowed: ['#', 'PAIR', 'AMOUNT', 'PRICE', 'FEE', 'FEE PERC', 'FEE CURRENCY', 'DATE', 'ORDER ID'] },
];
/** Parsed-header identity only. Full-file validators already enforce their own
 * format bounds; sampling limits must not hide an otherwise known signature. */
export function nativeFileHeaderEvidence(headers: readonly string[], row = 1): FileSourceEvidence[] {
  return signatures.flatMap((signature) => {
    const columns = signature.exchangeId === 'kraken' ? headers.map(header => header === 'order-type' ? 'ordertype' : header) : headers;
    return signature.required.every(required => columns.filter(column => column === required).length === 1) &&
      (!signature.allowed || columns.every(column => signature.allowed!.includes(column)))
      ? [{ kind: 'native-header' as const, exchangeId: signature.exchangeId, formatId: signature.formatId, row }] : [];
  });
}
function finish(evidence: FileSourceEvidence[], invalid = false, limited = false, declared = false): FileSourceDetection {
  const declaration = declared ? { sourceDeclarations: true as const } : {};
  const candidates = ALL_SPOT_EXCHANGES.filter(exchange => evidence.some(item => item.exchangeId === exchange.id)).map(exchange => exchange.id);
  if (candidates.length > 1) return { status: 'ambiguous', candidates, evidence, ...declaration, reason: 'conflicting-sources' };
  if (limited || invalid) return { status: 'unknown', candidates, evidence, ...declaration, reason: limited ? 'sample-limit-exceeded' : 'invalid-source-evidence' };
  if (candidates.length === 1) return { status: 'identified', exchangeId: candidates[0], candidates, evidence, ...declaration, reason: 'single-source' };
  return { status: 'unknown', candidates, evidence, ...declaration, reason: 'no-source-evidence' };
}
function filenameEvidence(filename: string): FileSourceEvidence[] {
  const stem = normalize(filename.replace(/\.[a-z0-9]{1,8}$/i, ''));
  const spans: { start: number; end: number; id: SpotExchangeId; label: string }[] = [];
  for (const entry of catalogLabels) {
    const escaped = entry.normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[ _-]+/g, '[ _-]+');
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'gu');
    for (const match of stem.matchAll(pattern)) spans.push({ start: match.index!, end: match.index! + match[0].length, id: entry.id, label: entry.label });
  }
  // Regional names contain global names (Binance.US / Binance, Gate EU / Gate).
  // Prefer the whole explicit label at the same position, not the first match.
  const maximal = spans.filter(span => !spans.some(other => other.start <= span.start && other.end >= span.end &&
    (other.start < span.start || other.end > span.end)));
  const seen = new Set<SpotExchangeId>();
  return maximal.filter(span => { if (seen.has(span.id)) return false; seen.add(span.id); return true; })
    .map(span => ({ kind: 'filename', exchangeId: span.id, matchedAlias: span.label }));
}
function addValue(evidence: FileSourceEvidence[], value: string, context: Pick<FileSourceEvidence, 'kind' | 'field' | 'row'>): boolean {
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  const found = exact.get(normalize(value));
  if (!found) return false;
  for (const match of found) evidence.push({ ...context, exchangeId: match.id, matchedAlias: match.label });
  return true;
}
// A metadata line is short ("# Exchange: Kraken"). Longer single cells are data.
const METADATA_LINE_MAX_CHARS = 256;
/** "[#] field (:|=) value" without a regex. The earlier pattern
 * /^\s*#?\s*([^:=]{1,64})\s*[:=]\s*(.*?)\s*$/ backtracked in cubic time on a
 * whitespace run with no separator (402-byte CSV took 11 s on Node 22) and ran
 * before the cell cap, so any upload reached it. */
export function splitMetadataLine(cell: string): { field: string; value: string } | undefined {
  if (cell.length > METADATA_LINE_MAX_CHARS) return;
  let text = cell.trim();
  if (text.startsWith('#')) text = text.slice(1).trimStart();
  if (/[\r\n]/.test(text)) return;
  const colon = text.indexOf(':'), equals = text.indexOf('=');
  const at = colon < 0 ? equals : equals < 0 ? colon : Math.min(colon, equals);
  if (at <= 0) return;
  const field = text.slice(0, at).trim();
  if (!field || field.length > 64) return;
  return { field, value: text.slice(at + 1).trim() };
}
function metadata(cells: string[]): { field: string; value: string } | undefined {
  if (cells.length === 1) {
    const line = splitMetadataLine(cells[0]);
    return line && isFileSourceColumn(line.field) ? line : undefined;
  }
  if (cells.length !== 2) return;
  const field = cells[0].replace(/^\s*#\s*/, '').trim();
  if (!isFileSourceColumn(field)) return;
  // "Exchange,Time" is a data header. "Exchange,Kraken" is explicit metadata.
  if (!/^\s*#/.test(cells[0]) && !exact.has(normalize(cells[1]))) return;
  return { field, value: cells[1] };
}

/** Client-safe, bounded source classification only. All sampled source-column
 * values must agree. Coin symbols, arbitrary cells, counterparty VASPs, domains
 * and URLs never establish the originating exchange. No API or file IO occurs. */
export function detectFileSource({ filename, sample }: { filename: string; sample: string }): FileSourceDetection {
  if (typeof filename !== 'string' || typeof sample !== 'string' || filename.length > 255 ||
      /[\\/\u0000-\u001f\u007f]/.test(filename)) return finish([], true);
  const evidence = filenameEvidence(filename);
  if (sample.length > FILE_SOURCE_SAMPLE_MAX_BYTES || new TextEncoder().encode(sample).byteLength > FILE_SOURCE_SAMPLE_MAX_BYTES)
    return finish(evidence, false, true);
  if (!sample.trim()) return finish(evidence);
  // PDF and binary inputs require their actual parser, not text sniffing.
  if (/^%PDF-|^PK\u0003\u0004/.test(sample) || /\u0000/.test(sample)) return finish(evidence);
  const input = sample.replace(/^\uFEFF/, '');
  const parsed = [',', ';', '\t'].map(delimiter => ({ delimiter, ...Papa.parse<string[]>(input, {
    delimiter, header: false, dynamicTyping: false, skipEmptyLines: 'greedy', preview: FILE_SOURCE_SAMPLE_MAX_ROWS + 1,
  }) }));
  // A delimiter inside a quoted cell is not a column boundary. Prefer the parse
  // with a source header and consistent records; ties retain delimiter order.
  const score = (candidate: typeof parsed[number]) => {
    let header = 0;
    while (header < candidate.data.length && metadata(candidate.data[header])) header++;
    const columns = candidate.data[header] ?? [];
    const sourceColumn = columns.some(column => isFileSourceColumn(column));
    const knownHeader = signatures.some(signature => signature.required.every(required => columns.includes(required)));
    const uniform = candidate.data.slice(header + 1).every(row => row.length === columns.length);
    return (sourceColumn ? 10_000 : 0) + (knownHeader ? 5000 : 0) + (uniform ? 1000 : 0) + columns.length - candidate.errors.length;
  };
  const selected = parsed.sort((a, b) => score(b) - score(a))[0];
  const rows = selected.data;
  if (rows.length > FILE_SOURCE_SAMPLE_MAX_ROWS || rows.some(row => row.length > MAX_COLUMNS || row.some(cell => cell.length > MAX_CELL_CHARS)))
    return finish(evidence, false, true);
  if (selected.errors.length || rows.some(row => row.some(cell => /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(cell)))) return finish(evidence, true);
  let index = 0, invalid = false;
  while (index < rows.length) {
    const entry = metadata(rows[index]);
    if (!entry) break;
    if (!addValue(evidence, entry.value, { kind: 'metadata', field: entry.field, row: index + 1 })) invalid = true;
    index++;
  }
  if (index === rows.length) return finish(evidence, invalid, false, index > 0);
  const headers = rows[index].map(cell => cell.trim()), normalizedHeaders = headers.map(normalize);
  if (headers.some(header => !header || header.length > 128) || new Set(normalizedHeaders).size !== headers.length) invalid = true;
  evidence.push(...nativeFileHeaderEvidence(headers, index + 1));
  const sourceColumns = normalizedHeaders.flatMap((header, column) => isFileSourceColumn(header) ? [column] : []);
  for (const column of sourceColumns) {
    if (rows.length === index + 1) invalid = true;
    for (let row = index + 1; row < rows.length; row++) {
      if (rows[row].length !== headers.length || !addValue(evidence, rows[row][column] ?? '', {
        kind: 'column', field: headers[column], row: row + 1,
      })) invalid = true;
    }
  }
  return finish(evidence, invalid, false, index > 0 || sourceColumns.length > 0);
}

/** Read source hints from a bounded prefix, never claim whole-file coverage.
 * The last partial record is excluded, including quoted multiline cells. Native
 * parsing and any mapped import must still validate the entire original File. */
export async function readFileSourceSample(file: File): Promise<string> {
  if (!/\.(?:csv|tsv|txt)$/i.test(file.name)) return '';
  const bytes = new Uint8Array(await file.slice(0, FILE_SOURCE_SAMPLE_MAX_BYTES).arrayBuffer());
  const completeBytes = file.size <= FILE_SOURCE_SAMPLE_MAX_BYTES;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const text = decoder.decode(bytes, { stream: !completeBytes });
  let quoted = false, records = 0, lastComplete = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      if (quoted && text[index + 1] === '"') { index++; continue; }
      quoted = !quoted;
    } else if (!quoted && (char === '\n' || char === '\r')) {
      if (char === '\r' && text[index + 1] === '\n') index++;
      lastComplete = index + 1;
      if (++records === FILE_SOURCE_SAMPLE_MAX_ROWS) return text.slice(0, lastComplete);
    }
  }
  return completeBytes ? text : text.slice(0, lastComplete);
}
