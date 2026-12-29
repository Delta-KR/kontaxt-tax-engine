import {
  LIMITED_SPOT_MAX_RESULT_BYTES,
  limitedSpotHistoryResultSchema,
} from './limited-spot-history';
import { reviewSpotLedgerRecords, spotLedgerSource, type SpotLedgerFill } from './spot-ledger-records';
import { DirectSpotLedgerError, fail } from './spot-ledger-values';

const fields = new Set(['symbol', 'tradeId', 'orderId', 'side', 'price', 'qty', 'amt', 'tradedAt', 'isTaker', 'feeCurrency', 'feeQty', 'accountSeq']);
const numericFields = new Set(['/tradeId', '/orderId', '/tradedAt', '/accountSeq']);
const nativeId = /^[1-9]\d{0,39}$/;

/** Korbit /v2/myTrades contains executions, not order aggregates. `qty` and
 * `amt` are base/quote gross; feeQty and feeCurrency are separate and optional.
 * Only rows with explicit fees can enter the current ledger. Funding history
 * is outside this record contract and is not inferred from an execution.
 * https://docs.digitalx.miraeasset.com/llms/ko/rest_api/trading.md */
export function reviewKorbitSpotHistory(result: unknown) {
  try {
    if (new TextEncoder().encode(JSON.stringify(result)).byteLength > LIMITED_SPOT_MAX_RESULT_BYTES) return fail();
    const parsed = limitedSpotHistoryResultSchema.safeParse(result);
    if (!parsed.success || parsed.data.exchangeSlug !== 'korbit') return fail();
    const evidence = parsed.data;
    const fills = new Map<number, SpotLedgerFill>();
    const records = evidence.records.map(row => {
      const raw = spotLedgerSource(row);
      if (Object.keys(raw).some(key => !fields.has(key))) return fail();
      // These native fields are JSON numbers in the documented contract. The
      // reader must retain their original tokens, including IDs beyond 2^53.
      if (['/tradeId', '/orderId', '/tradedAt'].some(path => !row.jsonNumberPaths.includes(path))
        || row.jsonNumberPaths.some(path => !numericFields.has(path))) return fail();
      const text = (key: string): string => {
        const value = raw[key];
        if (typeof value !== 'string' || !value || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) return fail();
        return value;
      };
      if (raw.symbol !== evidence.scope.symbol.replace('/', '_').toLowerCase()
        || (raw.side !== 'buy' && raw.side !== 'sell') || typeof raw.isTaker !== 'boolean') return fail();
      if (Object.hasOwn(raw, 'accountSeq') && (text('accountSeq') !== evidence.scope.accountSeq
        || !row.jsonNumberPaths.includes('/accountSeq'))) return fail();
      const tradeId = text('tradeId'), orderId = text('orderId'), timestamp = text('tradedAt');
      if (!nativeId.test(tradeId) || !nativeId.test(orderId) || !/^\d{1,16}$/.test(timestamp)
        || !Number.isSafeInteger(Number(timestamp))) return fail();
      const feeCurrency = text('feeCurrency');
      // Native asset codes are lowercase (for example krw/btc). Check the raw
      // projection before uppercasing a copy for the shared ledger contract.
      if (!/^[a-z0-9]{1,16}$/.test(feeCurrency) || row.fees.length !== 1 || row.fees[0].currency !== feeCurrency) return fail();
      fills.set(row.row, {
        tradeId, orderId, time: Number(timestamp), side: raw.side,
        price: text('price'), amount: text('qty'), cost: text('amt'),
        fee: text('feeQty'), feeCurrency: feeCurrency.toUpperCase(),
      });
      return { ...row, fees: [{ ...row.fees[0], currency: feeCurrency.toUpperCase() }] };
    });
    // The source result and rawJson remain unchanged. Account sequence is
    // already part of the native reader's credential fingerprint and scope.
    return reviewSpotLedgerRecords({ ...evidence, records }, row => fills.get(row.row) ?? fail());
  } catch {
    throw new DirectSpotLedgerError();
  }
}
