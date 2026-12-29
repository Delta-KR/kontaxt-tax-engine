import { makeBingxSpotLedgerResult } from "./bingx-spot-ledger-fixtures";
import { makeBitfinexSpotLedgerResult } from "./bitfinex-spot-ledger-fixtures";
import { makeCryptoComSpotLedgerResult } from "./cryptocom-spot-ledger-fixtures";
import { syntheticHtxSpotHistory } from "./htx-spot-ledger-fixtures";
import { syntheticGateSpotHistory } from "./gate-spot-ledger-fixtures";
import { syntheticCoinbaseExchangeSpotHistory } from "./coinbase-exchange-spot-ledger-fixtures";
import { syntheticBitoproSpotHistory } from "./bitopro-spot-ledger-fixtures";
import { syntheticToobitSpotHistory } from "./toobit-spot-ledger-fixtures";
import { syntheticBitbankSpotHistory } from "./bitbank-spot-ledger-fixtures";
import { syntheticGeminiSpotHistory } from "./gemini-spot-ledger-fixtures";
import { syntheticWhitebitSpotHistory } from "./whitebit-spot-ledger-fixtures";
import { syntheticBitvavoSpotHistory } from "./bitvavo-spot-ledger-fixtures";
import type { SpotHistoryResult } from "@/lib/connectors/spot-history";
import type { CcxtSpotLedgerProvider } from "@/lib/connectors/ccxt-spot-ledger";

/** Invented fixtures only; no private API, real key or user account is used. */
export function syntheticCcxtSpotHistory(
  ownerId: string,
  exchangeSlug: CcxtSpotLedgerProvider = "binance-us",
  scope: { symbol?: string; startDate?: string; endDate?: string } = {},
): SpotHistoryResult {
  if (exchangeSlug === "bingx")
    return makeBingxSpotLedgerResult(ownerId, { startDate: "2026-09-08", ...scope });
  if (exchangeSlug === "bitfinex")
    return makeBitfinexSpotLedgerResult(ownerId, { startDate: "2026-09-08", ...scope });
  if (exchangeSlug === "crypto-com-exchange")
    return makeCryptoComSpotLedgerResult(ownerId, { startDate: "2026-09-08", ...scope });
  if (exchangeSlug === "htx")
    return syntheticHtxSpotHistory(ownerId, { startDate: "2026-09-08", ...scope });
  if (exchangeSlug === "gate")
    return syntheticGateSpotHistory(ownerId, { startDate: "2026-09-08", ...scope });
  if (exchangeSlug === "coinbase-exchange")
    return syntheticCoinbaseExchangeSpotHistory(ownerId, { startDate: "2026-09-08", ...scope });
  if (exchangeSlug === "bitopro")
    return syntheticBitoproSpotHistory(ownerId, scope);
  if (exchangeSlug === "toobit")
    return syntheticToobitSpotHistory(ownerId, scope);
  if (exchangeSlug === "bitbank")
    return syntheticBitbankSpotHistory(ownerId, scope);
  if (exchangeSlug === "gemini")
    return syntheticGeminiSpotHistory(ownerId, { startDate: "2026-09-08", ...scope });
  if (exchangeSlug === "bitvavo")
    return syntheticBitvavoSpotHistory(ownerId, { startDate: "2026-09-08", ...scope });
  if (exchangeSlug === "whitebit")
    return syntheticWhitebitSpotHistory(ownerId, scope);
  const symbol = scope.symbol ?? "BTC/USDT",
    startDate = scope.startDate ?? "2026-09-08",
    endDate = scope.endDate ?? startDate;
  const timestamp = Date.parse(`${startDate}T12:00:00+09:00`);
  const endTime = Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  const requestedAt = new Date(endTime + 1).toISOString();
  const raw =
    exchangeSlug === "coinex"
      ? {
          deal_id: "123456",
          order_id: "654321",
          market: symbol.replace("/", ""),
          margin_market: null,
          created_at: String(timestamp),
          side: "buy",
          price: "30000.00",
          amount: "0.10000000",
          role: "taker",
          fee: "0.01000000",
          fee_ccy: "USDT",
        }
      : {
          symbol: symbol.replace("/", ""),
          id: "123456",
          orderId: "654321",
          orderListId: "-1",
          price: "30000.00",
          qty: "0.10000000",
          quoteQty: "3000.00000000",
          commission: "0.01000000",
          commissionAsset: "USDT",
          time: String(timestamp),
          isBuyer: true,
          isMaker: false,
          isBestMatch: true,
          ...(exchangeSlug === "mexc" && {
            isSelfTrade: false,
            clientOrderId: null,
          }),
        };
  return {
    schemaVersion: 1,
    ownerId,
    exchangeSlug,
    adapterId: exchangeSlug === "binance-us" ? "binanceus" : exchangeSlug,
    adapterVersion: "4.5.78",
    credentialFingerprint: "a".repeat(64),
    scope: { exchangeSlug, symbol, startDate, endDate },
    requestedRange: {
      startTime: Date.parse(`${startDate}T00:00:00+09:00`),
      endTime,
    },
    requestedAt,
    fetchedAt: requestedAt,
    status: "single-page",
    providerTimeFilter: "since-requested-unverified",
    coverage: "unverified",
    permissionVerification: "not-verified",
    connectorValidation: "synthetic-only",
    economicValidation: "unverified",
    taxImport: false,
    numberEncoding: "source-number-text-with-json-pointers",
    recordsReceived: 1,
    recordsOutsideRange: 0,
    records: [
      {
        row: 0,
        id: "123456",
        orderId: "654321",
        timestamp,
        symbol,
        side: "buy",
        price: "30000",
        amount: "0.1",
        cost: "3000",
        fees: [{ currency: "USDT", cost: "0.01" }],
        normalization: "ccxt-unverified",
        rawJson: JSON.stringify(raw),
        jsonNumberPaths:
          exchangeSlug === "coinex"
            ? ["/deal_id", "/order_id", "/created_at"]
            : ["/orderListId", "/time"],
        rawStatus: "source-row",
      },
    ],
  };
}
