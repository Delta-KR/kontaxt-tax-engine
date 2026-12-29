import { createHash, randomUUID } from 'node:crypto';
import { isCryptoQuote, type ParsedTransaction } from '@/lib/engine/types';
import { isFileSourceColumn } from '@/lib/exchanges/file-source-detection';
import { assertCellLength, assertValidTradeNumbers, ParseError } from './parser.interface';
import { fileSourceFactory } from './transaction-source';
import { assertFileSourceIdentity, assertSourceColumnValues } from './csv-source-identity';
import { mappedSpotCsvConfigSchema, readMappedSpotCsvRows, readWallClock, wallClockIso, type MappedSpotCsvConfig } from './mapped-spot-csv.types';
import { MOVEMENT_DECIMAL, type AssetMovementRecord } from '@/lib/movements/types';

interface Decimal { value: number; coefficient: bigint; scale: number }

/** Movement amounts and fees keep the file's text. They never reach the engine, so no float conversion. */
function exactDecimalText(raw: string, message: string, { positive }: { positive: boolean }): string {
  const text = raw.trim();
  assertCellLength(text);
  if (!MOVEMENT_DECIMAL.test(text) || (positive && !/[1-9]/.test(text))) throw new ParseError(message);
  return text;
}

function decimal(raw: string, field: string): Decimal {
  const text = raw.trim();
  assertCellLength(text);
  // The existing engine uses numbers. Bound input to 15 significant digits, 18
  // fractional places and MAX_SAFE_INTEGER instead of silently losing large IDs/amounts.
  const parts = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!parts) throw new ParseError(`${field}은 부호·쉼표·지수 표기 없는 숫자로 지정해 주세요.`);
  const fraction = parts[2] ?? '';
  const significant = `${parts[1]}${fraction}`.replace(/^0+/, '').replace(/0+$/, '');
  const value = Number(text);
  if (fraction.length > 18 || significant.length > 15 || !Number.isFinite(value) || value > Number.MAX_SAFE_INTEGER) {
    throw new ParseError(`${field}의 크기나 소수 자릿수가 지원 범위를 넘어요. 원본 수치를 반올림하지 말고 다른 가져오기 방법을 확인해 주세요.`);
  }
  return { value, coefficient: BigInt(`${parts[1]}${fraction}`), scale: fraction.length };
}

function offsetMinutes(timezone: string): number {
  if (timezone === 'UTC' || timezone === 'Z') return 0;
  if (timezone === 'KST') return 540;
  const sign = timezone[0] === '-' ? -1 : 1;
  return sign * (Number(timezone.slice(1, 3)) * 60 + Number(timezone.slice(4, 6)));
}

function timestamp(raw: string, config: MappedSpotCsvConfig): Date {
  const text = raw.trim();
  assertCellLength(text);
  if (config.timestampFormat === 'epoch_ms' || config.timestampFormat === 'epoch_s') {
    if (!/^\d{1,13}$/.test(text)) throw new ParseError('유닉스 시간은 선택한 단위의 정수여야 해요.');
    const millis = Number(text) * (config.timestampFormat === 'epoch_s' ? 1000 : 1);
    const date = new Date(millis);
    if (!Number.isSafeInteger(millis) || !Number.isFinite(date.getTime()) || date.getUTCFullYear() < 2009 || date.getUTCFullYear() > 9999) {
      throw new ParseError('거래일 범위가 올바르지 않아요. 날짜 열과 초·밀리초 단위를 확인해 주세요.');
    }
    return date;
  }
  const clock = readWallClock(text, config.timestampFormat);
  if (!clock) throw new ParseError('거래일 값과 지정한 날짜 형식이 달라요. 날짜 열·형식·시간대를 확인해 주세요.');
  const { zone } = clock;
  if (zone && (/^[+-]14:(?!00)/.test(zone) || offsetMinutes(zone) !== offsetMinutes(config.timezone))) {
    throw new ParseError('거래일에 적힌 시간대와 지정한 시간대가 달라요. CSV의 시간대를 확인해 주세요.');
  }
  const normalized = wallClockIso(clock);
  const local = new Date(normalized);
  // The round trip refuses 31/4 and 29/2 outside leap years, so a month-first file read as day first stops at its first impossible date.
  if (!Number.isFinite(local.getTime()) || local.toISOString() !== normalized || Number(clock.year) < 2009) {
    throw new ParseError('거래일에 존재하지 않는 날짜나 시간이 있어요. 날짜 열·형식·시간대를 확인해 주세요.');
  }
  const date = new Date(local.getTime() - offsetMinutes(config.timezone) * 60_000);
  if (date.getUTCFullYear() < 2009 || date.getUTCFullYear() > 9999) {
    throw new ParseError('거래일 범위가 올바르지 않아요. 원본 날짜와 시간대를 확인해 주세요.');
  }
  return date;
}

/** Total must agree to half its final displayed decimal place AND 0.000001%.
 * BigInt compares the original decimal quantities without floating point drift.
 * When an export rounds price more coarsely, map total alone to derive its average price.
 */
function assertTotalConsistent(amount: Decimal, price: Decimal, total: Decimal): void {
  const productScale = amount.scale + price.scale;
  const scale = Math.max(productScale, total.scale);
  const product = amount.coefficient * price.coefficient * 10n ** BigInt(scale - productScale);
  const expected = total.coefficient * 10n ** BigInt(scale - total.scale);
  const diff = product > expected ? product - expected : expected - product;
  if (diff * 2n > 10n ** BigInt(scale - total.scale) || diff * 100_000_000n > expected) {
    throw new ParseError('수량 × 단가와 거래금액이 맞지 않아요. 수수료를 제외한 체결 금액인지 확인하거나 거래금액 열만 지정해 주세요.');
  }
}

function sourceId(raw: string): string | undefined {
  if (raw === '') return undefined;
  if (raw.length > 256 || raw.trim() !== raw || /[\u0000-\u001f\u007f]/.test(raw) || /^(?:-|n\/a|null|none|undefined)$/i.test(raw)) {
    throw new ParseError('거래 식별자가 비정상적이거나 임시값이에요. 식별자 열을 해제하거나 원본 파일을 확인해 주세요.');
  }
  return raw;
}

function currencyCode(raw: string): string {
  const value = raw.trim();
  if (!/^[A-Za-z0-9]{1,16}$/.test(value)) throw new ParseError('자산·결제·수수료 통화 코드가 없거나 형식이 달라요. 각 통화 열이나 고정값을 확인해 주세요.');
  return value.toUpperCase();
}

function splitMappedPair(raw: string, pair: NonNullable<MappedSpotCsvConfig['pair']>): [string, string] {
  const value = raw.trim();
  assertCellLength(value);
  if (pair.mode === 'separated') {
    const parts = value.split(pair.separator);
    if (parts.length !== 2) throw new ParseError('거래쌍에 지정한 구분 문자가 하나 있어야 해요. 거래쌍 열·구분 문자·통화 순서를 확인해 주세요.');
    const [first, second] = parts.map(currencyCode);
    return pair.order === 'base-quote' ? [first, second] : [second, first];
  }
  // A declared quote is an exact prefix/suffix, never a guess based on known tokens.
  const joined = value.toUpperCase(), quote = currencyCode(pair.quote);
  const atEnd = pair.order === 'base-quote';
  if (!/^[A-Za-z0-9]{2,32}$/.test(value) || joined.length <= quote.length || !(atEnd ? joined.endsWith(quote) : joined.startsWith(quote))) {
    throw new ParseError('붙여 쓴 거래쌍과 지정한 결제 통화가 맞지 않아요. 거래쌍 열·통화 순서·결제 통화를 확인해 주세요.');
  }
  return [currencyCode(atEnd ? joined.slice(0, -quote.length) : joined.slice(quote.length)), quote];
}

function feeWithCurrency(raw: string): { fee: Decimal; currency: string } {
  const text = raw.trim();
  assertCellLength(text);
  const match = /^(\d+(?:\.\d+)?) +([A-Za-z0-9]{1,16})$/.exec(text);
  if (!match) throw new ParseError('수수료는 0.01 USDT처럼 양수 또는 0과 통화 코드가 공백으로 나뉘어 있어야 해요. 수수료 열·표기 방식을 확인해 주세요.');
  return { fee: decimal(match[1], '수수료'), currency: currencyCode(match[2]) };
}

/** '0.5 BTC' in the amount column. The unit only confirms the base from the pair or base column, never replaces it. */
function amountWithCurrency(raw: string, coin: string): Decimal {
  const text = raw.trim();
  assertCellLength(text);
  const match = /^(\d+(?:\.\d+)?) +([A-Za-z0-9]{1,16})$/.exec(text);
  if (!match) throw new ParseError('수량은 0.5 BTC처럼 숫자와 통화 코드가 공백으로 나뉘어 있어야 해요. 수량 열·표기 방식을 확인해 주세요.');
  if (currencyCode(match[2]) !== coin) throw new ParseError('수량에 적힌 통화가 거래 자산과 달라요. 수량 열과 거래쌍 순서를 확인해 주세요.');
  return decimal(match[1], '수량');
}

/** A movement fee's currency comes from the file only: its fee-currency column or the fee cell itself.
 * Typed constants describe trades and would label a coin withdrawal fee as KRW. Empty means absent, not zero. */
function movementFee(raw: string, embedded: boolean, currencyCell: string): Pick<AssetMovementRecord, 'fee' | 'feeCurrency'> {
  const text = raw.trim();
  if (text === '') return { fee: null, feeCurrency: null };
  const match = embedded ? /^(\d+(?:\.\d+)?) +([A-Za-z0-9]{1,16})$/.exec(text) : null;
  const fee = exactDecimalText(match?.[1] ?? text, '입출금 수수료는 0.0005처럼 부호·쉼표·지수 표기 없는 숫자여야 해요. 수수료 열과 표기 방식을 확인해 주세요.', { positive: false });
  const currency = match?.[2] ?? currencyCell.trim();
  if (currency === '') {
    if (/[1-9]/.test(fee)) throw new ParseError('입출금 수수료가 있으면 수수료 통화 열이나 통화가 붙은 수수료 표기가 있어야 해요. 수수료 통화 열을 확인해 주세요.');
    return { fee, feeCurrency: null };
  }
  if (!/^[A-Za-z0-9]{1,16}$/.test(currency)) throw new ParseError('입출금 수수료 통화 코드의 형식이 달라요. 수수료 통화 열을 확인해 주세요.');
  return { fee, feeCurrency: currency.toUpperCase() };
}

/** Explicitly mapped spot executions only. No file, account label or credential is persisted. */
export function parseMappedSpotCsv(
  text: string, input: MappedSpotCsvConfig & { exchangeName: string },
  options: { sourceFilename?: string } = {},
): ParsedTransaction[] {
  return parseMappedSpotCsvWithMovements(text, input, options).trades;
}

/** Rows a row filter left out, counted by their trimmed value in the filter column. Most frequent first.
 * `sided` counts those whose side cell equals a mapped buy, sell, deposit or withdrawal value: they may be trades. */
export interface MappedSpotCsvExcludedValue { value: string; count: number; sided: number }

/** Trades plus the rows whose side exactly equals a mapped deposit or withdrawal value. Movement rows
 * are records only: they never become ParsedTransaction, so the ledger and calculation stay unchanged.
 * With a row filter, rows outside it are only counted in `excluded`; they keep no row and change no identity. */
export function parseMappedSpotCsvWithMovements(
  text: string, input: MappedSpotCsvConfig & { exchangeName: string },
  options: { sourceFilename?: string } = {},
): { trades: ParsedTransaction[]; movements: AssetMovementRecord[]; excluded: MappedSpotCsvExcludedValue[] } {
  const { exchangeName, ...untrustedConfig } = input;
  const parsedConfig = mappedSpotCsvConfigSchema.safeParse(untrustedConfig);
  if (!parsedConfig.success || typeof exchangeName !== 'string' || !exchangeName.trim() || exchangeName.length > 32) {
    throw new ParseError('CSV 매핑 설정이 올바르지 않아요. 거래소·계정 구분·열·시간대를 다시 확인해 주세요.');
  }
  const config = parsedConfig.data;
  const { headers, rows } = readMappedSpotCsvRows(text, config.delimiter);
  assertFileSourceIdentity(headers, config.exchangeId, options.sourceFilename);
  const indices = new Map(headers.map((header, index) => [header, index]));
  for (const column of [...Object.values(config.columns), config.pair?.column, config.rowFilter?.column]) {
    if (column !== undefined && !indices.has(column)) throw new ParseError('지정한 열이 CSV에 없어요. 파일의 열 이름과 매핑 설정을 확인해 주세요.');
  }
  if (!rows.length) throw new ParseError('CSV에 체결 내역이 없어요. 거래 기간과 내보내기 항목을 확인해 주세요.');
  const sourceColumns = headers.flatMap((header, index) => isFileSourceColumn(header) ? [index] : []);
  const source = fileSourceFactory(text);
  // Movement rows carry the same whole-file fingerprint as trade rows.
  const documentId = source(0, '').documentId!;
  const accountId = `mapped:${createHash('sha256').update(JSON.stringify([config.exchangeId, config.accountLabel])).digest('hex')}`;
  const { deposit, withdrawal } = config.movementValues ?? {};
  const trades: ParsedTransaction[] = [], movements: AssetMovementRecord[] = [];
  const filter = config.rowFilter && { index: indices.get(config.rowFilter.column)!, value: config.rowFilter.value };
  const excluded = new Map<string, { count: number; sided: number }>();
  const sides = new Set([config.sideValues.buy, config.sideValues.sell, deposit, withdrawal].filter((value) => value !== undefined));
  const sideIndex = indices.get(config.columns.side)!;
  for (const { cells, row } of rows) {
    try {
      // Validate every row and every explicit source column, including fields
      // outside the user's economic mapping and rows beyond the preview sample.
      // Rows outside the filter too: the source identity covers the whole file.
      assertSourceColumnValues(cells, sourceColumns, config.exchangeId);
      if (filter && cells[filter.index].trim() !== filter.value) {
        const value = cells[filter.index].trim(), tally = excluded.get(value) ?? { count: 0, sided: 0 };
        excluded.set(value, { count: tally.count + 1, sided: tally.sided + (sides.has(cells[sideIndex].trim()) ? 1 : 0) });
        continue;
      }
      const cell = (field: keyof MappedSpotCsvConfig['columns']): string => {
        const column = config.columns[field];
        return column === undefined ? '' : cells[indices.get(column)!];
      };
      const currency = (field: 'base' | 'quote' | 'feeCurrency'): string => {
        return currencyCode(config.constants?.[field] ?? cell(field));
      };
      const sourceIds = () => {
        const tradeId = config.columns.tradeId ? sourceId(cell('tradeId')) : undefined;
        const orderId = config.columns.orderId ? sourceId(cell('orderId')) : undefined;
        return { ...(tradeId && { tradeId }), ...(orderId && { orderId }) };
      };
      const rawSide = cell('side').trim();
      const kind = rawSide === deposit ? 'deposit' : rawSide === withdrawal ? 'withdrawal' : undefined;
      if (kind) {
        // Quote, price and total are not read. The schema requires a base column, never a pair or constant.
        const date = timestamp(cell('timestamp'), config).toISOString();
        const asset = cell('base').trim();
        if (!/^[A-Za-z0-9]{1,16}$/.test(asset)) throw new ParseError('입출금 자산 코드가 없거나 형식이 달라요. 거래 자산 열을 확인해 주세요.');
        const amount = exactDecimalText(cell('amount'), '입출금 수량은 부호·쉼표·지수 표기 없이 정수 30자리·소수 30자리 이내의 0보다 큰 숫자여야 해요. 수량 열을 확인해 주세요.', { positive: true });
        const fee = movementFee(cell('fee'), config.feeFormat === 'amount-currency', cell('feeCurrency'));
        movements.push({
          id: createHash('sha256').update(JSON.stringify([accountId, documentId, row, kind])).digest('hex'),
          kind, date, asset: asset.toUpperCase(), amount, amountBasis: 'unverified', ...fee,
          exchangeId: config.exchangeId, exchange: exchangeName,
          source: { kind: 'file', accountId, documentId, row, ...sourceIds() }, calculation: 'excluded',
        });
        continue;
      }
      const [coin, quoteCurrency] = config.pair
        ? splitMappedPair(cells[indices.get(config.pair.column)!], config.pair)
        : [currency('base'), currency('quote')];
      const embeddedFee = config.feeFormat === 'amount-currency' ? feeWithCurrency(cell('fee')) : undefined;
      const feeCurrency = embeddedFee?.currency ?? currency('feeCurrency');
      if (coin === quoteCurrency) throw new ParseError('거래 자산과 결제 통화가 같아요. 두 통화 열이나 고정값을 확인해 주세요.');
      const type = rawSide === config.sideValues.buy ? 'BUY' : rawSide === config.sideValues.sell ? 'SELL' : undefined;
      if (!type) {
        throw new ParseError(config.movementValues
          ? '지정한 매수·매도·입금·출금 값에 해당하지 않는 거래가 있어요. 체결 유형 열과 각 표기를 확인해 주세요.'
          : '지정한 매수·매도 값에 해당하지 않는 거래가 있어요. 체결 유형 열과 매수·매도 값을 확인해 주세요.');
      }
      const amount = config.amountFormat === 'amount-currency' ? amountWithCurrency(cell('amount'), coin) : decimal(cell('amount'), '수량');
      const fee = embeddedFee?.fee ?? decimal(cell('fee'), '수수료');
      const price = config.columns.price ? decimal(cell('price'), '단가') : undefined;
      const total = config.columns.total ? decimal(cell('total'), '거래금액') : undefined;
      if (amount.value === 0 || price?.value === 0 || total?.value === 0) throw new ParseError('체결 수량·단가·거래금액은 0보다 커야 해요. 각 항목의 열을 확인해 주세요.');
      if (price && total) assertTotalConsistent(amount, price, total);
      const pricePerUnit = price?.value ?? total!.value / amount.value;
      const tradeTotal = total?.value ?? amount.value * price!.value;
      const numbers = { amount: amount.value, pricePerUnit, total: tradeTotal, fee: fee.value };
      assertValidTradeNumbers(numbers, exchangeName);
      if ([pricePerUnit, tradeTotal].some((value) => value < 1e-18 || value > Number.MAX_SAFE_INTEGER)) {
        throw new ParseError('계산한 단가나 거래금액이 지원 범위를 넘어요. 수량·단가·거래금액 열을 확인해 주세요.');
      }
      const ids = sourceIds();
      trades.push({
        id: randomUUID(), date: timestamp(cell('timestamp'), config), type, coin, ...numbers,
        exchange: exchangeName, quoteCurrency, feeCurrency,
        ...(isCryptoQuote(quoteCurrency) && { isSwap: true }),
        source: { ...source(row, `${coin}/${quoteCurrency}`, ids), accountId },
      });
    } catch (error) {
      if (error instanceof ParseError) throw new ParseError(`${exchangeName} CSV ${row + 2}번째 행: ${error.message}`, error);
      throw error;
    }
  }
  if (config.rowFilter && !trades.length && !movements.length) {
    throw new ParseError(`${exchangeName} CSV ${rows.length.toLocaleString('ko-KR')}행 중 '${config.rowFilter.column}' 열이 '${config.rowFilter.value}'인 행이 없어요. 현물 체결 행을 고르는 열과 값을 확인해 주세요.`);
  }
  return { trades, movements, excluded: [...excluded].map(([value, { count, sided }]) => ({ value, count, sided }))
    .sort((a, b) => b.count - a.count || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0)) };
}
