import {
  EXMO_SPOT_PROVIDERS,
  EXMO_SPOT_VERSION,
  type ExmoSpotHistoryResult,
} from "@/lib/connectors/exmo-spot-history";

/** Invented spot fill, not an exchange account or a downloaded export. */
export function syntheticExmoSpotHistory(
  ownerId: string,
  scope: { symbol?: string; startDate?: string; endDate?: string } = {},
): ExmoSpotHistoryResult {
  const symbol = scope.symbol ?? "BTC/USDT",
    startDate = scope.startDate ?? "2026-09-08",
    endDate = scope.endDate ?? startDate;
  const timestamp = Date.parse(`${startDate}T12:00:00+09:00`),
    endTime = Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  const requestedAt = new Date(endTime + 1).toISOString();
  const raw = {
    trade_id: "123456",
    order_id: "654321",
    date: String(timestamp / 1000),
    type: "buy",
    pair: symbol.replace("/", "_"),
    quantity: "0.1",
    price: "30000",
    amount: "3000",
    exec_type: "taker",
    commission_amount: "0.01",
    commission_currency: symbol.split("/")[1],
    client_id: "0",
  };
  return {
    schemaVersion: 1,
    ownerId,
    exchangeSlug: "exmo",
    adapterId: "native:exmo",
    adapterVersion: EXMO_SPOT_VERSION,
    credentialFingerprint: "a".repeat(64),
    scope: { exchangeSlug: "exmo", symbol, startDate, endDate },
    requestedRange: {
      startTime: Date.parse(`${startDate}T00:00:00+09:00`),
      endTime,
    },
    requestedAt,
    fetchedAt: requestedAt,
    status: "single-page",
    rangeStatus: "full-kst-days",
    sourceUnit: "execution",
    timeBasis: "trade-executed",
    coverage: "unverified",
    permissionVerification: "not-verified",
    connectorValidation: "synthetic-only",
    economicValidation: "unverified",
    taxImport: false,
    numberEncoding: "source-number-text-with-json-pointers",
    requestsMade: 1,
    providerBytes: 400,
    constraints: [...EXMO_SPOT_PROVIDERS.exmo.constraints],
    recordsReceived: 1,
    recordsOutsideRange: 0,
    pageLimitReached: false,
    records: [
      {
        row: 0,
        id: raw.trade_id,
        orderId: raw.order_id,
        timestamp,
        symbol,
        side: "buy",
        price: raw.price,
        amount: raw.quantity,
        cost: raw.amount,
        fees: [
          { cost: raw.commission_amount, currency: raw.commission_currency },
        ],
        sourceUnit: "execution",
        timeBasis: "trade-executed",
        normalization: "source-fields-unverified",
        rawJson: JSON.stringify(raw),
        jsonNumberPaths: ["/trade_id", "/order_id", "/date"],
        rawStatus: "source-row",
      },
    ],
  };
}
