import {
  COINONE_SPOT_PROVIDERS,
  COINONE_SPOT_VERSION,
  type CoinoneSpotHistoryResult,
} from "@/lib/connectors/coinone-spot-history";

/** Invented source evidence only. Ledger eligibility is checked separately. */
export function syntheticCoinoneSpotHistory(
  ownerId: string,
  scope: { symbol?: string; startDate?: string; endDate?: string } = {},
): CoinoneSpotHistoryResult {
  const symbol = scope.symbol ?? "BTC/KRW";
  const startDate = scope.startDate ?? "2026-09-08";
  const endDate = scope.endDate ?? startDate;
  const timestamp = Date.parse(`${startDate}T12:00:00+09:00`);
  const endTime = Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  const requestedAt = new Date(endTime + 1).toISOString();
  const [target, quote] = symbol.split("/");
  const raw = {
    trade_id: "0e2bb80f-1e4d-11e9-9ec7-00e04c3600d1",
    order_id: "0e30219d-1e4d-11e9-9ec7-00e04c3600d7",
    quote_currency: quote,
    target_currency: target,
    order_type: "LIMIT",
    is_ask: false,
    is_maker: true,
    price: "100000000.00000000",
    qty: "0.00100000",
    timestamp: String(timestamp),
    fee_rate: "0.0002",
    fee: "20.00000000",
    fee_currency: quote,
  };
  return {
    schemaVersion: 1,
    ownerId,
    exchangeSlug: "coinone",
    adapterId: "native:coinone",
    adapterVersion: COINONE_SPOT_VERSION,
    credentialFingerprint: "a".repeat(64),
    scope: { exchangeSlug: "coinone", symbol, startDate, endDate },
    requestedRange: { startTime: Date.parse(`${startDate}T00:00:00+09:00`), endTime },
    requestedAt,
    fetchedAt: requestedAt,
    status: "single-page",
    rangeStatus: "full-kst-days",
    providerTimeFilter: "from-to-requested-unverified",
    providerReceipt: {
      endpoint: "/v2.1/order/completed_orders",
      metadata: { result: "success", errorCode: "0", requestedSize: 100, cursor: "not-requested" },
    },
    sourceUnit: "execution",
    timeBasis: "trade-executed",
    coverage: "unverified",
    permissionVerification: "not-verified",
    connectorValidation: "synthetic-only",
    economicValidation: "unverified",
    taxImport: false,
    numberEncoding: "source-number-text-with-json-pointers",
    requestsMade: 1,
    providerBytes: 600,
    constraints: [...COINONE_SPOT_PROVIDERS.coinone.constraints],
    recordsReceived: 1,
    recordsOutsideRange: 0,
    pageLimitReached: false,
    records: [{
      row: 0, id: raw.trade_id, orderId: raw.order_id, timestamp, symbol,
      side: "buy", price: raw.price, amount: raw.qty, cost: null,
      fees: [{ currency: quote, cost: raw.fee }],
      sourceUnit: "execution", timeBasis: "trade-executed",
      normalization: "source-fields-unverified",
      rawJson: JSON.stringify(raw), jsonNumberPaths: ["/timestamp"], rawStatus: "source-row",
    }],
  };
}
