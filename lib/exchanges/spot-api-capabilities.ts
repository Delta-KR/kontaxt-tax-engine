// Reviewed 2026-09-09. Capability declarations are library
// availability, not real-account validation. Regional brands are never inferred.
// Runtime enforces these fixed hosts and the exact pinned adapter version.
export const SPOT_API_CCXT_VERSION = "4.5.78";
export const SPOT_API_CHECKED_AT = "2026-09-09";
export type SpotCredentialKey = "apiKey" | "secret" | "password" | "uid";
export type SpotApiUnavailableReason =
  | "adapter-unavailable"
  | "trade-history-unavailable"
  | "spot-unavailable"
  | "unsupported-credentials"
  | "regional-unverified";
export type SpotApiCapability =
  | { status: "unavailable"; reason: SpotApiUnavailableReason }
  | {
      status: "experimental" | "dedicated";
      adapterId: string;
      credentials: readonly SpotCredentialKey[];
      apiHosts: readonly string[];
      /** Coinbase CDP API signing key only; never a wallet key. */
      secretFormat?: "api-ec-pem";
      route?: string;
    };

export const SPOT_API_CAPABILITIES: Readonly<
  Record<string, SpotApiCapability>
> = {
  binance: {
    status: "dedicated",
    adapterId: "binance",
    credentials: ["apiKey", "secret"],
    apiHosts: [
      "api.binance.com",
      "dapi.binance.com",
      "eapi.binance.com",
      "fapi.binance.com",
      "papi.binance.com",
    ],
    route: "/transactions/connect",
  },
  "coinbase-exchange": {
    status: "experimental",
    adapterId: "coinbaseexchange",
    credentials: ["apiKey", "secret", "password"],
    apiHosts: ["api.exchange.coinbase.com"],
  },
  upbit: {
    status: "unavailable",
    reason: "trade-history-unavailable",
  },
  okx: {
    status: "dedicated",
    adapterId: "okx",
    credentials: ["apiKey", "secret", "password"],
    apiHosts: ["www.okx.com"],
    route: "/transactions/connect/okx",
  },
  bybit: {
    status: "dedicated",
    adapterId: "bybit",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.bybit.com"],
    route: "/transactions/connect/bybit",
  },
  bitget: {
    status: "dedicated",
    adapterId: "bitget",
    credentials: ["apiKey", "secret", "password"],
    apiHosts: ["api.bitget.com"],
    route: "/transactions/connect/bitget",
  },
  gate: {
    status: "experimental",
    adapterId: "gate",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.gateio.ws"],
  },
  kucoin: {
    status: "dedicated",
    adapterId: "kucoin",
    credentials: ["apiKey", "secret", "password"],
    apiHosts: [
      "api-broker.kucoin.com",
      "api-futures.kucoin.com",
      "api.kucoin.com",
      "kucoin.com",
    ],
    route: "/transactions/connect/kucoin",
  },
  mexc: {
    status: "experimental",
    adapterId: "mexc",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.mexc.com", "www.mexc.com"],
  },
  htx: {
    status: "experimental",
    adapterId: "htx",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.huobi.pro"],
  },
  "crypto-com-exchange": {
    status: "experimental",
    adapterId: "cryptocom",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.crypto.com"],
  },
  bitfinex: {
    status: "experimental",
    adapterId: "bitfinex",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api-pub.bitfinex.com", "api.bitfinex.com"],
  },
  bingx: {
    status: "experimental",
    adapterId: "bingx",
    credentials: ["apiKey", "secret"],
    apiHosts: ["open-api.bingx.com"],
  },
  kraken: {
    status: "dedicated",
    adapterId: "kraken",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.kraken.com", "kraken.zendesk.com"],
    route: "/transactions/connect/kraken",
  },
  "binance-tr": {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  lbank: {
    // Dedicated native source route preserves the complete response page.
    status: "unavailable",
    reason: "trade-history-unavailable",
  },
  // Dedicated raw-source collector preserves all native transaction categories
  // and authenticates response bytes. Do not expose the generic CCXT projection.
  bitstamp: {
    status: "unavailable",
    reason: "trade-history-unavailable",
  },
  bithumb: {
    status: "unavailable",
    reason: "trade-history-unavailable",
  },
  xt: {
    status: "experimental",
    adapterId: "xt",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.xt.com", "dapi.xt.com", "fapi.xt.com", "sapi.xt.com"],
  },
  tokocrypto: {
    status: "experimental",
    adapterId: "tokocrypto",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.binance.com", "www.tokocrypto.com"],
  },
  bitflyer: {
    status: "experimental",
    adapterId: "bitflyer",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.bitflyer.com"],
  },
  "binance-us": {
    status: "experimental",
    adapterId: "binanceus",
    credentials: ["apiKey", "secret"],
    apiHosts: [
      "api.binance.com",
      "api.binance.us",
      "dapi.binance.com",
      "eapi.binance.com",
      "fapi.binance.com",
      "papi.binance.com",
      "www.binance.us",
    ],
  },
  gemini: {
    status: "experimental",
    adapterId: "gemini",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.gemini.com", "docs.gemini.com", "exchange.gemini.com"],
  },
  pionex: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  toobit: {
    status: "experimental",
    adapterId: "toobit",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.toobit.com"],
  },
  ourbit: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  coinw: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  btcc: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  deepcoin: {
    status: "experimental",
    adapterId: "deepcoin",
    credentials: ["apiKey", "secret", "password"],
    apiHosts: ["api.deepcoin.com"],
  },
  "binance-th": {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  whitebit: {
    status: "experimental",
    adapterId: "whitebit",
    credentials: ["apiKey", "secret"],
    apiHosts: ["whitebit.com"],
  },
  coinex: {
    status: "experimental",
    adapterId: "coinex",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.coinex.com"],
  },
  biconomy: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  "hotcoin-global": {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  weex: {
    status: "experimental",
    adapterId: "weex",
    credentials: ["apiKey", "secret", "password"],
    apiHosts: ["api-contract.weex.com", "api-spot.weex.com"],
  },
  mgbx: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  bitunix: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  poloniex: {
    // Native source route sends exact scope and preserves the entire page.
    status: "unavailable",
    reason: "trade-history-unavailable",
  },
  bigone: {
    status: "experimental",
    adapterId: "bigone",
    credentials: ["apiKey", "secret"],
    apiHosts: ["big.one"],
  },
  blofin: {
    status: "unavailable",
    reason: "spot-unavailable",
  },
  yubit: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  echobit: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  hibt: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  orangex: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  "bifinance-exchange": {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  bitvavo: {
    status: "experimental",
    adapterId: "bitvavo",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.bitvavo.com"],
  },
  fameex: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  coincheck: {
    status: "experimental",
    adapterId: "coincheck",
    credentials: ["apiKey", "secret"],
    apiHosts: ["coincheck.com"],
  },
  azbit: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  tapbit: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  bvox: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  phemex: {
    status: "experimental",
    adapterId: "phemex",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.phemex.com"],
  },
  uzx: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  "hashkey-global": {
    status: "experimental",
    adapterId: "hashkey",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api-glb.hashkey.com"],
  },
  zaif: {
    status: "unavailable",
    reason: "trade-history-unavailable",
  },
  latoken: {
    status: "experimental",
    adapterId: "latoken",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.latoken.com"],
  },
  p2b: {
    status: "experimental",
    adapterId: "p2b",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.p2pb2b.com"],
  },
  coinchief: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  bitrue: {
    status: "experimental",
    adapterId: "bitrue",
    credentials: ["apiKey", "secret"],
    apiHosts: ["fapi.bitrue.com", "www.bitrue.com"],
  },
  websea: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  // Pinned CCXT uses the legacy v2 currency/time contract. The native v2.1
  // completed_orders route is selected by exchangeHistoryCapability instead.
  coinone: {
    status: "unavailable",
    reason: "trade-history-unavailable",
  },
  "bitbase-com": {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  bitso: {
    status: "experimental",
    adapterId: "bitso",
    credentials: ["apiKey", "secret"],
    apiHosts: ["bitso.com"],
  },
  kcex: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  crypfine: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  bitbank: {
    status: "experimental",
    adapterId: "bitbank",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.bitbank.cc", "public.bitbank.cc"],
  },
  luno: {
    status: "experimental",
    adapterId: "luno",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.luno.com"],
  },
  btse: {
    status: "experimental",
    adapterId: "btse",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.btse.com"],
  },
  "hashkey-exchange": {
    status: "unavailable",
    reason: "regional-unverified",
  },
  "backpack-exchange": {
    status: "experimental",
    adapterId: "backpack",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.backpack.exchange"],
  },
  "btcturk-kripto": {
    status: "experimental",
    adapterId: "btcturk",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.btcturk.com", "graph-api.btcturk.com"],
  },
  bitkub: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  "dex-trade": {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  "c-patex": {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  "coinup-io": {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  bitmex: {
    status: "experimental",
    adapterId: "bitmex",
    credentials: ["apiKey", "secret"],
    apiHosts: ["www.bitmex.com"],
  },
  pointpay: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  "voox-exchange": {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  bit2me: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  "mercado-bitcoin": {
    status: "unavailable",
    reason: "trade-history-unavailable",
  },
  "max-exchange": {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  "cex-io": {
    status: "unavailable",
    reason: "trade-history-unavailable",
  },
  korbit: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  bitopro: {
    status: "experimental",
    adapterId: "bitopro",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.bitopro.com"],
  },
  indodax: {
    status: "unavailable",
    reason: "trade-history-unavailable",
  },
  "okcoin-japan": {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  paribu: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  bittrade: {
    status: "experimental",
    adapterId: "bittrade",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api-cloud.bittrade.co.jp"],
  },
  secondbtc: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  koinbay: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  zoomex: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  exmo: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  woox: {
    status: "experimental",
    adapterId: "woo",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api-pub.woox.io", "api.woox.io"],
  },
  coinstore: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  astralx: {
    status: "unavailable",
    reason: "adapter-unavailable",
  },
  digifinex: {
    status: "experimental",
    adapterId: "digifinex",
    credentials: ["apiKey", "secret"],
    apiHosts: ["openapi.digifinex.com"],
  },
  bullish: {
    status: "experimental",
    adapterId: "bullish",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.exchange.bullish.com"],
  },
  foxbit: {
    status: "experimental",
    adapterId: "foxbit",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.foxbit.com.br", "metadata-v2.foxbit.com.br"],
  },
  hitbtc: {
    status: "experimental",
    adapterId: "hitbtc",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.hitbtc.com"],
  },
  "btc-markets": {
    status: "experimental",
    adapterId: "btcmarkets",
    credentials: ["apiKey", "secret"],
    apiHosts: ["api.btcmarkets.net"],
  },
};

// Additional APIs have separate provenance.
export const SUPPLEMENTAL_SPOT_API_CAPABILITIES: Readonly<Record<string, SpotApiCapability>> = {
  "bequant": {
    "status": "experimental",
    "adapterId": "bequant",
    "credentials": [
      "apiKey",
      "secret"
    ],
    "apiHosts": [
      "api.bequant.io"
    ]
  },
  "bit2c": {
    "status": "experimental",
    "adapterId": "bit2c",
    "credentials": [
      "apiKey",
      "secret"
    ],
    "apiHosts": [
      "bit2c.co.il"
    ]
  },
  "bitbns": {
    "status": "experimental",
    "adapterId": "bitbns",
    "credentials": [
      "apiKey",
      "secret"
    ],
    "apiHosts": [
      "api.bitbns.com",
      "bitbns.com"
    ]
  },
  "bit-team": {
    "status": "experimental",
    "adapterId": "bitteam",
    "credentials": [
      "apiKey",
      "secret"
    ],
    "apiHosts": [
      "bit.team",
      "history.bit.team"
    ]
  },
  "blockchain-com-exchange": {
    "status": "experimental",
    "adapterId": "blockchaincom",
    "credentials": [
      "secret"
    ],
    "apiHosts": [
      "api.blockchain.com"
    ]
  },
  "coinbase-advanced": {
    "status": "experimental",
    "adapterId": "coinbase",
    "credentials": [
      "apiKey",
      "secret"
    ],
    "apiHosts": [
      "api.coinbase.com"
    ],
    "secretFormat": "api-ec-pem"
  },
  "coinbase-international": {
    "status": "experimental",
    "adapterId": "coinbaseinternational",
    "credentials": [
      "apiKey",
      "secret",
      "password"
    ],
    "apiHosts": [
      "api.international.coinbase.com"
    ]
  },
  "coinmate": {
    "status": "experimental",
    "adapterId": "coinmate",
    "credentials": [
      "apiKey",
      "secret",
      "uid"
    ],
    "apiHosts": [
      "coinmate.io"
    ]
  },
  "coins-ph": {
    "status": "experimental",
    "adapterId": "coinsph",
    "credentials": [
      "apiKey",
      "secret"
    ],
    "apiHosts": [
      "api.pro.coins.ph"
    ]
  },
  "coinspot": {
    "status": "experimental",
    "adapterId": "coinspot",
    "credentials": [
      "apiKey",
      "secret"
    ],
    "apiHosts": [
      "www.coinspot.com.au"
    ]
  },
  "delta-exchange": {
    "status": "experimental",
    "adapterId": "delta",
    "credentials": [
      "apiKey",
      "secret"
    ],
    "apiHosts": [
      "api.delta.exchange"
    ]
  },
  "deribit": {
    "status": "experimental",
    "adapterId": "deribit",
    "credentials": [
      "apiKey",
      "secret"
    ],
    "apiHosts": [
      "www.deribit.com"
    ]
  },
  "fmfw-io": {
    "status": "experimental",
    "adapterId": "fmfwio",
    "credentials": [
      "apiKey",
      "secret"
    ],
    "apiHosts": [
      "api.fmfw.io"
    ]
  },
  "gate-eu": {
    "status": "experimental",
    "adapterId": "gateeu",
    "credentials": [
      "apiKey",
      "secret"
    ],
    "apiHosts": [
      "api.gateeu.com"
    ]
  },
  "hollaex": {
    "status": "experimental",
    "adapterId": "hollaex",
    "credentials": [
      "apiKey",
      "secret"
    ],
    "apiHosts": [
      "api.hollaex.com"
    ]
  },
  "independent-reserve": {
    "status": "experimental",
    "adapterId": "independentreserve",
    "credentials": [
      "apiKey",
      "secret"
    ],
    "apiHosts": [
      "api.independentreserve.com"
    ]
  },
  "okx-eea": {
    "status": "experimental",
    "adapterId": "myokx",
    "credentials": [
      "apiKey",
      "secret",
      "password"
    ],
    "apiHosts": [
      "eea.okx.com"
    ]
  },
  "okx-us": {
    "status": "experimental",
    "adapterId": "okxus",
    "credentials": [
      "apiKey",
      "secret",
      "password"
    ],
    "apiHosts": [
      "us.okx.com"
    ]
  },
  "one-trading": {
    "status": "experimental",
    "adapterId": "onetrading",
    "credentials": [
      "apiKey"
    ],
    "apiHosts": [
      "api.onetrading.com"
    ]
  }
};

export function spotApiCapability(slug: string): SpotApiCapability {
  if (Object.prototype.hasOwnProperty.call(SPOT_API_CAPABILITIES, slug)) return SPOT_API_CAPABILITIES[slug];
  if (Object.prototype.hasOwnProperty.call(SUPPLEMENTAL_SPOT_API_CAPABILITIES, slug)) return SUPPLEMENTAL_SPOT_API_CAPABILITIES[slug];
  return { status: "unavailable", reason: "adapter-unavailable" };
}
