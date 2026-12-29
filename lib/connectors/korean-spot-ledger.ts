import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { FIAT_LIKE_QUOTES, type ParsedTransaction } from '@/lib/engine/types';
import { orderFeeDecimalSchema } from '@/lib/validation/order-fee-allocation';
import { applyOrderFeeAllocation } from '@/lib/engine/order-fee-allocation';
import { getSpotExchange } from '@/lib/exchanges/spot-catalog';
import { koreanSpotHistoryResultSchema, KOREAN_SPOT_HISTORY_MAX_BYTES, type KoreanSpotHistoryRecord } from './korean-spot-history';
import { spotLedgerSource, type SpotLedgerSource } from './spot-ledger-records';
import { DirectSpotLedgerError, assertGrossConsistent, fail, ledgerDecimal } from './spot-ledger-values';

const orderFields = new Set(['uuid', 'market', 'side', 'ord_type', 'price', 'state', 'created_at', 'volume', 'remaining_volume', 'executed_volume', 'executed_funds', 'reserved_fee', 'remaining_fee', 'paid_fee', 'locked', 'trades_count', 'time_in_force', 'smp_type', 'stp_type', 'prevented_volume', 'prevented_locked', 'cancel_type', 'canceling_uuid']);
const fillFields = new Set(['market', 'uuid', 'price', 'volume', 'funds', 'trend', 'created_at', 'side']);
const currency = /^[A-Z0-9]{1,16}$/;
export type KoreanOrderExclusion = { orderId: string; fills: number; reason: 'open-order' | 'partial-order' | 'no-fills' | 'missing-fee' };

function text(raw: SpotLedgerSource, key: string): string {
  const value = raw[key];
  if (typeof value !== 'string' || !value || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) return fail();
  return value;
}
function equalAmount(projected: string, raw: string, positive = true) {
  const amount = ledgerDecimal(raw, positive);
  if (ledgerDecimal(projected, positive) !== amount) return fail();
  return amount;
}
// Number-representability is checked before any exponent reaches BigInt. The
// exact decimal sum, rather than binary floating-point addition, proves volume.
function decimalParts(value: string) {
  const canonical = String(ledgerDecimal(value, false));
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(canonical);
  if (!match) return fail();
  return { units: BigInt(match[1] + (match[2] ?? '')), scale: (match[2]?.length ?? 0) - Number(match[3] ?? 0) };
}
function assertSum(values: string[], total: string) {
  const parts = [...values, total].map(decimalParts), scale = Math.max(...parts.map(part => part.scale));
  const units = parts.map(part => part.units * 10n ** BigInt(scale - part.scale));
  const expected = units.pop()!;
  if (units.reduce((a, b) => a + b, 0n) !== expected) return fail();
}
function canonicalSource(raw: SpotLedgerSource) {
  return Object.keys(raw).sort().map(key => [key, raw[key]]);
}

/** paid_fee is an order total. Terminal orders are reviewed only when all their
 * executions are present and their exact volume matches executed_volume. An
 * IOC done order may retain unfilled volume; cancel may contain valid fills.
 * Bithumb documents fee in market base currency (KRW-/BTC- prefix); Upbit's
 * market-denominated fee and settlement formula imply the same quote currency.
 * Per-fill allocation is our disclosed policy, never a provider-reported fee. */
export function reviewKoreanSpotHistory(result: unknown) {
  try {
    if (new TextEncoder().encode(JSON.stringify(result)).byteLength > KOREAN_SPOT_HISTORY_MAX_BYTES) return fail();
    const evidence = koreanSpotHistoryResultSchema.parse(result);
    const exchange = getSpotExchange(evidence.exchangeSlug)?.exportName;
    const [base, quote] = evidence.scope.symbol.split('/');
    if (!exchange || !currency.test(base) || !currency.test(quote) || base === quote
      || (evidence.exchangeSlug === 'upbit' && !['KRW', 'BTC', 'USDT'].includes(quote))) return fail();
    const byRow = new Map<number, { row: KoreanSpotHistoryRecord; raw: SpotLedgerSource; tx: ParsedTransaction }>();
    const ids = new Set<string>();
    for (const row of evidence.records) {
      const raw = spotLedgerSource(row);
      if (Object.keys(raw).some(key => !fillFields.has(key)) || row.jsonNumberPaths.length !== 0
        || text(raw, 'uuid') !== row.id || ids.has(row.id)
        || text(raw, 'market') !== `${quote}-${base}`
        || text(raw, 'side') !== (row.side === 'buy' ? 'bid' : 'ask')
        || Date.parse(text(raw, 'created_at')) !== row.timestamp) return fail();
      ids.add(row.id);
      const price = text(raw, 'price'), amount = text(raw, 'volume'), cost = text(raw, 'funds');
      const pricePerUnit = equalAmount(row.price, price), quantity = equalAmount(row.amount, amount), total = equalAmount(row.cost, cost);
      assertGrossConsistent(price, amount, cost);
      const id = `${evidence.exchangeSlug}:${evidence.scope.symbol}:${row.id}`;
      if (id.length > 64 || new Date(row.timestamp).getUTCFullYear() < 2009) return fail();
      byRow.set(row.row, { row, raw, tx: { id, date: new Date(row.timestamp), type: row.side === 'buy' ? 'BUY' : 'SELL',
        coin: base, amount: quantity, pricePerUnit, total, fee: 0, quoteCurrency: quote, feeCurrency: quote, exchange,
        source: { kind: 'api', accountId: `credential:${evidence.credentialFingerprint}`, market: evidence.scope.symbol, tradeId: row.id, orderId: row.orderId },
        ...(!FIAT_LIKE_QUOTES.includes(quote) && { isSwap: true }),
      } });
    }
    const transactions: ParsedTransaction[] = [], excludedOrders: KoreanOrderExclusion[] = [];
    for (const order of evidence.orders) {
      const raw = spotLedgerSource(order);
      if (Object.keys(raw).some(key => !orderFields.has(key))
        || order.jsonNumberPaths.length !== 1 || order.jsonNumberPaths[0] !== '/trades_count'
        || text(raw, 'uuid') !== order.orderId || text(raw, 'market') !== order.market
        || text(raw, 'state') !== order.observedState || text(raw, 'created_at') !== order.createdAt
        || text(raw, 'trades_count') !== order.reportedTradesCount
        || !['limit', 'price', 'market', 'best'].includes(text(raw, 'ord_type'))
        || !['bid', 'ask'].includes(text(raw, 'side'))) return fail();
      if (order.paidFee === null ? raw.paid_fee !== null && raw.paid_fee !== undefined
        : order.paidFee !== text(raw, 'paid_fee') || !orderFeeDecimalSchema.safeParse(order.paidFee).success
          || !Number.isFinite(Number(order.paidFee)) || Number(order.paidFee) > 1e15) return fail();
      const fills = order.recordRows.map(row => byRow.get(row) ?? fail());
      if (fills.some(fill => fill.row.orderId !== order.orderId || fill.raw.side !== raw.side
        || fill.row.timestamp < Date.parse(order.createdAt))) return fail();
      const exclude = (reason: KoreanOrderExclusion['reason']) => excludedOrders.push({ orderId: order.orderId, fills: fills.length, reason });
      if (order.observedState !== 'done' && order.observedState !== 'cancel') { exclude('open-order'); continue; }
      if (Number(order.reportedTradesCount) < order.returnedTradesCount) return fail();
      if (Number(order.reportedTradesCount) !== order.returnedTradesCount || fills.length !== order.returnedTradesCount) { exclude('partial-order'); continue; }
      if (!fills.length) {
        if (ledgerDecimal(text(raw, 'executed_volume'), false) !== 0
          || (raw.executed_funds != null && ledgerDecimal(text(raw, 'executed_funds'), false) !== 0)
          || (order.paidFee !== null && /[1-9]/.test(order.paidFee.split(/[eE]/)[0]))) return fail();
        exclude('no-fills'); continue;
      }
      assertSum(fills.map(fill => text(fill.raw, 'volume')), text(raw, 'executed_volume'));
      if (evidence.exchangeSlug === 'bithumb' || raw.executed_funds != null)
        assertSum(fills.map(fill => text(fill.raw, 'funds')), text(raw, 'executed_funds'));
      if (order.paidFee === null) { exclude('missing-fee'); continue; }
      const ordered = [...fills].sort((a, b) => a.row.timestamp - b.row.timestamp || (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0));
      const evidenceDigest = bytesToHex(sha256(JSON.stringify([
        'kontaxt:korean-order-evidence:v1', evidence.exchangeSlug, evidence.credentialFingerprint,
        canonicalSource(raw), order.jsonNumberPaths,
        ordered.map(fill => [canonicalSource(fill.raw), fill.row.jsonNumberPaths]),
      ])));
      transactions.push(...applyOrderFeeAllocation(ordered.map(fill => fill.tx), {
        totalFee: order.paidFee, currency: quote, evidenceDigest, weights: ordered.map(fill => text(fill.raw, 'funds')),
      }));
    }
    return { exchange, transactions: transactions.sort((a, b) => a.date.getTime() - b.date.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)), derivedGross: false, allocatedOrderFees: true, excludedOrders };
  } catch { throw new DirectSpotLedgerError(); }
}
