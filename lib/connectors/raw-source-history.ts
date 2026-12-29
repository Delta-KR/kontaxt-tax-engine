import {
  poloniexSourceHistoryRequestSchema,
  poloniexSourceHistoryResultSchema,
  poloniexSourceHistoryMatchesRequest,
  poloniexSourceHistoryJson,
  poloniexSourceHistoryCsv,
} from "./poloniex-source-history";
import {
  lbankSourceHistoryRequestSchema,
  lbankSourceHistoryResultSchema,
  lbankSourceHistoryMatchesRequest,
  lbankSourceHistoryJson,
  lbankSourceHistoryCsv,
} from "./lbank-source-history";
import {
  bitstampSourceHistoryRequestSchema,
  bitstampSourceHistoryResultSchema,
  bitstampSourceHistoryMatchesRequest,
  bitstampSourceHistoryJson,
  bitstampSourceHistoryCsv,
} from "./bitstamp-source-history";
import {
  gopaxSourceHistoryRequestSchema,
  gopaxSourceHistoryResultSchema,
  gopaxSourceHistoryMatchesRequest,
  gopaxSourceHistoryJson,
  gopaxSourceHistoryCsv,
} from "./gopax-source-history";
import {
  mercadoBitcoinSourceHistoryRequestSchema,
  mercadoBitcoinSourceHistoryResultSchema,
  mercadoBitcoinSourceHistoryMatchesRequest,
  mercadoBitcoinSourceHistoryJson,
  mercadoBitcoinSourceHistoryCsv,
} from "./mercado-bitcoin-source-history";
import {
  dextradeSourceHistoryRequestSchema,
  dextradeSourceHistoryResultSchema,
  dextradeSourceHistoryMatchesRequest,
  dextradeSourceHistoryJson,
  dextradeSourceHistoryCsv,
} from "./dextrade-source-history";
import {
  crypfineSourceHistoryRequestSchema,
  crypfineSourceHistoryResultSchema,
  crypfineSourceHistoryMatchesRequest,
  crypfineSourceHistoryJson,
  crypfineSourceHistoryCsv,
} from "./crypfine-source-history";
import {
  tapbitSourceHistoryRequestSchema,
  tapbitSourceHistoryResultSchema,
  tapbitSourceHistoryMatchesRequest,
  tapbitSourceHistoryJson,
  tapbitSourceHistoryCsv,
} from "./tapbit-source-history";
import {
  webseaSourceHistoryRequestSchema,
  webseaSourceHistoryResultSchema,
  webseaSourceHistoryJson,
  webseaSourceHistoryCsv,
} from "./websea-source-history";
import {
  ndaxSourceHistoryRequestSchema,
  ndaxSourceHistoryResultSchema,
  ndaxSourceHistoryMatchesRequest,
  ndaxSourceHistoryJson,
  ndaxSourceHistoryCsv,
} from "./ndax-source-history";
import {
  zebpaySourceHistoryRequestSchema,
  zebpaySourceHistoryResultSchema,
  zebpaySourceHistoryMatchesRequest,
  zebpaySourceHistoryJson,
  zebpaySourceHistoryCsv,
} from "./zebpay-source-history";
import {
  paymiumSourceHistoryRequestSchema,
  paymiumSourceHistoryResultSchema,
  paymiumSourceHistoryMatchesRequest,
  paymiumSourceHistoryJson,
  paymiumSourceHistoryCsv,
} from "./paymium-source-history";
import { z } from "zod";
import {
  bit2meSourceHistoryRequestSchema,
  bit2meSourceHistoryResultSchema,
  bit2meSourceHistoryMatchesRequest,
  bit2meSourceHistoryJson,
  bit2meSourceHistoryCsv,
} from "./bit2me-source-history";
import {
  cexioSourceHistoryRequestSchema,
  cexioSourceHistoryResultSchema,
  cexioSourceHistoryJson,
  cexioSourceHistoryCsv,
} from "./cexio-source-history";
import {
  hibtSourceHistoryRequestSchema,
  hibtSourceHistoryResultSchema,
  hibtSourceHistoryMatchesRequest,
  hibtSourceHistoryJson,
  hibtSourceHistoryCsv,
} from "./hibt-source-history";
import {
  coinwSourceHistoryRequestSchema,
  coinwSourceHistoryResultSchema,
  coinwSourceHistoryJson,
  coinwSourceHistoryCsv,
} from "./coinw-source-history";
import {
  coinstoreSourceHistoryRequestSchema,
  coinstoreSourceHistoryResultSchema,
  coinstoreSourceHistoryJson,
  coinstoreSourceHistoryCsv,
} from "./coinstore-source-history";

export const rawSourceHistoryRequestSchema = z.union([
  poloniexSourceHistoryRequestSchema,
  lbankSourceHistoryRequestSchema,
  bitstampSourceHistoryRequestSchema,
  gopaxSourceHistoryRequestSchema,
  mercadoBitcoinSourceHistoryRequestSchema,
  dextradeSourceHistoryRequestSchema,
  crypfineSourceHistoryRequestSchema,
  tapbitSourceHistoryRequestSchema,
  webseaSourceHistoryRequestSchema,
  ndaxSourceHistoryRequestSchema,
  paymiumSourceHistoryRequestSchema,
  zebpaySourceHistoryRequestSchema,
  bit2meSourceHistoryRequestSchema,
  cexioSourceHistoryRequestSchema,
  hibtSourceHistoryRequestSchema,
  coinwSourceHistoryRequestSchema,
  coinstoreSourceHistoryRequestSchema,
]);
export const rawSourceHistoryResultSchema = z.union([
  poloniexSourceHistoryResultSchema,
  lbankSourceHistoryResultSchema,
  bitstampSourceHistoryResultSchema,
  gopaxSourceHistoryResultSchema,
  mercadoBitcoinSourceHistoryResultSchema,
  dextradeSourceHistoryResultSchema,
  crypfineSourceHistoryResultSchema,
  tapbitSourceHistoryResultSchema,
  webseaSourceHistoryResultSchema,
  ndaxSourceHistoryResultSchema,
  paymiumSourceHistoryResultSchema,
  zebpaySourceHistoryResultSchema,
  bit2meSourceHistoryResultSchema,
  cexioSourceHistoryResultSchema,
  hibtSourceHistoryResultSchema,
  coinwSourceHistoryResultSchema,
  coinstoreSourceHistoryResultSchema,
]);
export type RawSourceHistoryRequest = z.infer<
  typeof rawSourceHistoryRequestSchema
>;
export type RawSourceHistoryResult = z.infer<
  typeof rawSourceHistoryResultSchema
>;
export type RawSourceHistoryActionResult =
  | { ok: true; result: RawSourceHistoryResult }
  | { ok: false; error: string; retryAt?: number };
export function clearRawSourceCredentials(request: RawSourceHistoryRequest) {
  request.credentials.apiKey = "";
  request.credentials.secret = "";
  if (request.exchangeSlug === "cex-io" || request.exchangeSlug === "ndax")
    request.credentials.userId = "";
}
export function rawSourceHistoryMatchesRequest(
  result: RawSourceHistoryResult,
  request: RawSourceHistoryRequest,
) {
  if (request.exchangeSlug === "poloniex")
    return result.exchangeSlug === "poloniex" && poloniexSourceHistoryMatchesRequest(result, request);
  if (request.exchangeSlug === "bitstamp")
    return result.exchangeSlug === "bitstamp" && bitstampSourceHistoryMatchesRequest(result, request);
  if (request.exchangeSlug === "lbank")
    return result.exchangeSlug === "lbank" && lbankSourceHistoryMatchesRequest(result, request);
  if (request.exchangeSlug === "gopax")
    return result.exchangeSlug === "gopax" &&
      gopaxSourceHistoryMatchesRequest(result, request);
  if (request.exchangeSlug === "mercado-bitcoin")
    return (
      result.exchangeSlug === "mercado-bitcoin" &&
      mercadoBitcoinSourceHistoryMatchesRequest(result, request)
    );
  if (request.exchangeSlug === "dex-trade")
    return (
      result.exchangeSlug === "dex-trade" &&
      dextradeSourceHistoryMatchesRequest(result, request)
    );
  if (request.exchangeSlug === "crypfine")
    return (
      result.exchangeSlug === "crypfine" &&
      crypfineSourceHistoryMatchesRequest(result, request)
    );
  if (request.exchangeSlug === "tapbit")
    return (
      result.exchangeSlug === "tapbit" &&
      tapbitSourceHistoryMatchesRequest(result, request)
    );
  if (request.exchangeSlug === "ndax")
    return (
      result.exchangeSlug === "ndax" &&
      ndaxSourceHistoryMatchesRequest(result, request)
    );
  if (request.exchangeSlug === "zebpay")
    return (
      result.exchangeSlug === "zebpay" &&
      zebpaySourceHistoryMatchesRequest(result, request)
    );
  if (request.exchangeSlug === "paymium")
    return (
      result.exchangeSlug === "paymium" &&
      paymiumSourceHistoryMatchesRequest(result, request)
    );
  if (request.exchangeSlug === "bit2me")
    return (
      result.exchangeSlug === "bit2me" &&
      bit2meSourceHistoryMatchesRequest(result, request)
    );
  if (request.exchangeSlug === "cex-io")
    return (
      result.exchangeSlug === "cex-io" &&
      result.ownerId === request.ownerId &&
      result.scope.exchangeSlug === request.exchangeSlug &&
      result.scope.symbol === request.symbol &&
      result.scope.apiUserId === request.credentials.userId
    );
  if (result.exchangeSlug === "paymium" || result.exchangeSlug === "ndax")
    return false;
  return (
    result.ownerId === request.ownerId &&
    result.exchangeSlug === request.exchangeSlug &&
    result.scope.exchangeSlug === request.exchangeSlug &&
    result.scope.symbol === request.symbol &&
    (request.exchangeSlug !== "hibt" ||
      (result.exchangeSlug === "hibt" &&
        hibtSourceHistoryMatchesRequest(result, request)))
  );
}
export function rawSourceHistoryJson(result: RawSourceHistoryResult): string {
  if (result.exchangeSlug === "poloniex") return poloniexSourceHistoryJson(result);
  if (result.exchangeSlug === "bitstamp") return bitstampSourceHistoryJson(result);
  if (result.exchangeSlug === "lbank") return lbankSourceHistoryJson(result);
  if (result.exchangeSlug === "gopax") return gopaxSourceHistoryJson(result);
  if (result.exchangeSlug === "mercado-bitcoin") return mercadoBitcoinSourceHistoryJson(result);
  if (result.exchangeSlug === "dex-trade")
    return dextradeSourceHistoryJson(result);
  if (result.exchangeSlug === "crypfine")
    return crypfineSourceHistoryJson(result);
  if (result.exchangeSlug === "tapbit") return tapbitSourceHistoryJson(result);
  if (result.exchangeSlug === "websea") return webseaSourceHistoryJson(result);
  if (result.exchangeSlug === "ndax") return ndaxSourceHistoryJson(result);
  if (result.exchangeSlug === "paymium")
    return paymiumSourceHistoryJson(result);
  if (result.exchangeSlug === "zebpay") return zebpaySourceHistoryJson(result);
  if (result.exchangeSlug === "bit2me") return bit2meSourceHistoryJson(result);
  if (result.exchangeSlug === "cex-io") return cexioSourceHistoryJson(result);
  if (result.exchangeSlug === "hibt") return hibtSourceHistoryJson(result);
  return result.exchangeSlug === "coinw"
    ? coinwSourceHistoryJson(result)
    : coinstoreSourceHistoryJson(result);
}
export function rawSourceHistoryCsv(result: RawSourceHistoryResult): string {
  if (result.exchangeSlug === "poloniex") return poloniexSourceHistoryCsv(result);
  if (result.exchangeSlug === "bitstamp") return bitstampSourceHistoryCsv(result);
  if (result.exchangeSlug === "lbank") return lbankSourceHistoryCsv(result);
  if (result.exchangeSlug === "gopax") return gopaxSourceHistoryCsv(result);
  if (result.exchangeSlug === "mercado-bitcoin") return mercadoBitcoinSourceHistoryCsv(result);
  if (result.exchangeSlug === "dex-trade")
    return dextradeSourceHistoryCsv(result);
  if (result.exchangeSlug === "crypfine")
    return crypfineSourceHistoryCsv(result);
  if (result.exchangeSlug === "tapbit") return tapbitSourceHistoryCsv(result);
  if (result.exchangeSlug === "websea") return webseaSourceHistoryCsv(result);
  if (result.exchangeSlug === "ndax") return ndaxSourceHistoryCsv(result);
  if (result.exchangeSlug === "paymium") return paymiumSourceHistoryCsv(result);
  if (result.exchangeSlug === "zebpay") return zebpaySourceHistoryCsv(result);
  if (result.exchangeSlug === "bit2me") return bit2meSourceHistoryCsv(result);
  if (result.exchangeSlug === "cex-io") return cexioSourceHistoryCsv(result);
  if (result.exchangeSlug === "hibt") return hibtSourceHistoryCsv(result);
  return result.exchangeSlug === "coinw"
    ? coinwSourceHistoryCsv(result)
    : coinstoreSourceHistoryCsv(result);
}
