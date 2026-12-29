/** Personal order/execution evidence with source fields kept explicitly unverified. */
export const RAW_SOURCE_EXCHANGES = [
  "poloniex",
  "lbank",
  "bitstamp",
  "gopax",
  "mercado-bitcoin",
  "dex-trade",
  "crypfine",
  "tapbit",
  "websea",
  "ndax",
  "coinw",
  "coinstore",
  "hibt",
  "bit2me",
  "cex-io",
  "zebpay",
  "paymium",
] as const;
export type RawSourceExchangeId = (typeof RAW_SOURCE_EXCHANGES)[number];
export function isRawSourceExchangeId(
  value: unknown,
): value is RawSourceExchangeId {
  return (
    typeof value === "string" &&
    (RAW_SOURCE_EXCHANGES as readonly string[]).includes(value)
  );
}
export const RAW_SOURCE_CAPABILITIES = {
  poloniex: {
    name: "Poloniex",
    sourceUnit: "execution",
    maxRecords: 100,
    symbolLabel: "Poloniex 거래쌍",
    placeholder: "BTC/USDT",
    description: "최근 180일 안에서 완료된 한국 시간 날짜로 최대 31일을 선택해요. 거래쌍 하나의 체결 첫 페이지를 최대 100건까지 확인해요.",
  },
  lbank: {
    name: "LBank",
    sourceUnit: "execution",
    maxRecords: 100,
    symbolLabel: "LBank 거래쌍",
    placeholder: "BTC/USDT",
    description: "완료된 한국 시간 날짜로 최대 2일을 선택해요. 거래쌍 하나의 체결 첫 페이지를 최대 100건까지 원문으로 확인해요.",
  },
  bitstamp: {
    name: "Bitstamp",
    sourceUnit: "transaction",
    maxRecords: 100,
    symbolLabel: "Bitstamp 거래쌍",
    placeholder: "BTC/USD",
    description: "최근 30일 안의 기간을 지정해 거래 기록 첫 페이지를 조회해요. 거래소에서 반환한 기록을 최대 100건까지 원문으로 확인해요.",
  },
  gopax: {
    name: "고팍스",
    sourceUnit: "execution",
    maxRecords: 100,
    symbolLabel: "고팍스 거래쌍",
    placeholder: "BTC-KRW",
    description: "거래쌍별 최근 한 달 체결 원문을 최대 100건 조회해요. 체결 ID로 이전 구간을 직접 요청할 수 있어요.",
  },
  "mercado-bitcoin": {
    name: "Mercado Bitcoin",
    sourceUnit: "order",
    maxRecords: 100,
    symbolLabel: "Mercado Bitcoin 거래쌍",
    placeholder: "BTC-BRL",
    description: "계정과 거래쌍을 지정해 체결이 있는 최근 주문을 조회해요. 주문 수량과 누적 체결량을 구분해 확인해요.",
  },
  "dex-trade": {
    name: "Dex-Trade",
    sourceUnit: "order",
    maxRecords: 100,
    symbolLabel: "Dex-Trade 거래쌍 코드",
    placeholder: "BTCUSDT",
    description:
      "거래쌍과 페이지를 지정해 주문 원문을 조회해요. 주문 합계·누적 체결량·수수료율을 구분해 확인해요.",
  },
  crypfine: {
    name: "CrypFine",
    sourceUnit: "order",
    maxRecords: 20,
    symbolLabel: "CrypFine 거래쌍",
    placeholder: "BTC/USDT",
    description:
      "거래쌍별 종료 주문과 누적 체결량을 확인해요. 주문 ID로 이전 구간을 직접 조회할 수 있어요.",
  },
  tapbit: {
    name: "Tapbit",
    sourceUnit: "order",
    maxRecords: 20,
    symbolLabel: "Tapbit 거래쌍",
    placeholder: "BTC/USDT",
    description:
      "거래쌍별 종료 주문과 누적 체결량을 확인해요. 주문 ID로 이전 구간을 직접 조회할 수 있어요.",
  },
  websea: {
    name: "Websea",
    sourceUnit: "order",
    maxRecords: 100,
    symbolLabel: "Websea 거래쌍 코드",
    placeholder: "BTC-USDT",
    description:
      "주문 첫 페이지와 주문별 체결 원문을 조회해요. 주문 합계와 개별 체결을 나눠 확인해요.",
  },
  ndax: {
    name: "NDAX",
    sourceUnit: "execution",
    maxRecords: 100,
    symbolLabel: "",
    placeholder: "",
    description:
      "계정 ID와 조회 위치를 지정해 체결 원문을 확인해요. 한 번에 최근 체결부터 최대 100건을 받아요.",
  },
  zebpay: {
    name: "ZebPay",
    sourceUnit: "order",
    maxRecords: 20,
    symbolLabel: "ZebPay 거래쌍 코드",
    placeholder: "BTC-INR",
    description:
      "선택한 상태의 주문과 주문별 체결 원문을 조회해요. 주문 합계·수수료·세금 항목을 구분해 확인해요.",
  },
  paymium: {
    name: "Paymium",
    sourceUnit: "order",
    maxRecords: 20,
    symbolLabel: "",
    placeholder: "",
    description:
      "계정의 첫 페이지 주문 원문을 조회해요. 거래쌍이나 날짜로 제한하지 않은 자료예요.",
  },
  bit2me: {
    name: "Bit2Me",
    sourceUnit: "execution",
    maxRecords: 50,
    symbolLabel: "거래쌍",
    placeholder: "BTC/EUR",
    description:
      "선택한 거래쌍의 체결 자료 첫 페이지를 조회해요. 응답에 제공된 수량·금액·수수료와 통화를 함께 확인해요.",
  },
  "cex-io": {
    name: "CEX.IO",
    sourceUnit: "order",
    maxRecords: 100,
    symbolLabel: "거래쌍",
    placeholder: "BTC/USD",
    description:
      "API 사용자 ID에 연결된 보관 주문 첫 페이지를 조회해요. 주문 수량·남은 수량·수수료율을 원문대로 구분해요.",
  },
  hibt: {
    name: "Hibt",
    sourceUnit: "order",
    maxRecords: 100,
    symbolLabel: "거래쌍",
    placeholder: "BTC/USDT",
    description:
      "선택한 거래쌍의 주문 자료를 조회해요. 주문 수량과 주문에 누적된 체결 수량을 원문대로 구분해요.",
  },
  coinw: {
    name: "CoinW",
    sourceUnit: "order",
    maxRecords: 100,
    symbolLabel: "거래쌍",
    placeholder: "BTC/USDT",
    description:
      "선택한 거래쌍의 주문 자료 첫 페이지를 조회해요. 주문 수량과 실제 체결 수량은 다를 수 있어요.",
  },
  coinstore: {
    name: "Coinstore",
    sourceUnit: "execution",
    maxRecords: 20,
    symbolLabel: "Coinstore 거래쌍 코드",
    placeholder: "btcusdt",
    description:
      "Coinstore에 표시된 거래쌍 코드로 체결 자료 첫 페이지를 조회해요. 코드에서 기초·결제 자산을 임의로 나누지 않아요.",
  },
} as const;
