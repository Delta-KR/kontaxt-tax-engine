import {
  kucoinHistoryResultSchema,
  kucoinHistorySourceId,
  type KucoinHistoryScope,
} from "@/lib/connectors/kucoin-history";

/** Synthetic official-contract values, never a real account or key. */
export function syntheticKucoinHistory(
  ownerId: string,
  scope: KucoinHistoryScope,
) {
  const accountId = "a".repeat(64);
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const endTime =
    Date.parse(`${scope.endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  const market = {
    symbol: scope.symbol,
    baseCurrency: scope.symbol.split("-")[0],
    quoteCurrency: scope.symbol.split("-")[1],
    name: scope.symbol,
    enableTrading: false,
    isMarginEnabled: true,
  };
  const fixtureTime = new Date(endTime + 120_001).toISOString();
  return kucoinHistoryResultSchema.parse({
    schemaVersion: 2,
    sourceVersion: "kucoin-classic-native-v1",
    marketEvidenceStatus: "available",
    marketEvidence: {
      symbol: market.symbol,
      baseCurrency: market.baseCurrency,
      quoteCurrency: market.quoteCurrency,
      rawJson: JSON.stringify(market),
      jsonNumberPaths: [],
    },
    ownerId,
    accountId,
    scope,
    requestedRange: { startTime, endTime },
    requestedAt: fixtureTime,
    fetchedAt: fixtureTime,
    source: "KuCoin Classic SPOT",
    endpoint: "/api/v1/hf/fills",
    accountMode: "CLASSIC",
    accountRole: "main",
    status: "empty-page-observed",
    coverageBasis: "unverified",
    pagesRead: 2,
    numberEncoding: "exact-text-with-json-number-fields",
    connectorValidation: "synthetic-only",
    records: ["11029373945659392", "11029373945659393"].map(
      (tradeId, index) => {
        const row = {
          sourceId: kucoinHistorySourceId(accountId, scope.symbol, tradeId),
          jsonNumberFields: ["id", "tradeId", "createdAt"],
          raw: {
            id: String(19814995255305 + index),
            tradeId,
            orderId: "6717422bd51c29000775ea03",
            counterOrderId: "67174228135f9e000709da8c",
            symbol: scope.symbol,
            side: "buy",
            liquidity: "taker",
            type: "limit",
            forceTaker: false,
            price: "9007199254740993.123456789012345678",
            size: "0.000000000000000001",
            funds: "0.009007199254740993123456789012345678",
            fee: "-0.000000000000000001",
            feeRate: "0.001",
            feeCurrency: "KCS",
            stop: "",
            tradeType: "TRADE",
            tax: "-0.000000000000000002",
            taxRate: "0",
            createdAt: String(startTime + index),
          },
        };
        return {
          ...row,
          rawJson: JSON.stringify(row.raw),
          jsonNumberPaths: ["/id", "/tradeId", "/createdAt"],
        };
      },
    ),
  });
}
