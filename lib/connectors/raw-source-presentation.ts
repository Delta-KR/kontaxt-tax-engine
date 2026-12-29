import type { RawSourceHistoryResult } from "./raw-source-history";

const side = (value: "buy" | "sell" | null) =>
  value === "buy" ? "매수" : value === "sell" ? "매도" : "미확인";
const money = (value: string | null, currency: string | null): string | null =>
  value === null
    ? null
    : currency
      ? `${value} ${currency}`
      : `${value} (통화 미확인)`;
type SourceTable = {
  headers: string[];
  rows: { id: string; cells: (string | null)[] }[];
};

/** Display only supplied source fields; no order-to-fill or fee arithmetic. */
export function rawSourceTable(result: RawSourceHistoryResult): SourceTable {
  if (result.exchangeSlug === "poloniex")
    return {
      headers: ["체결 ID", "주문 ID", "페이지 ID", "거래쌍", "매수·매도", "체결 시각 원문 (밀리초)", "수량 원문", "대금 원문", "가격 원문", "수수료 원문", "수수료 통화 원문", "계정 유형 원문", "체결 역할 원문"],
      rows: result.records.map(row => ({
        id: row.sourceId,
        cells: [row.tradeId, row.orderId, row.pageId, row.symbol, side(row.side), row.sourceTimeRaw,
          row.amount, row.quoteAmount, row.price, row.fee, row.feeCurrency, row.accountTypeRaw, row.makerTakerRaw],
      })),
    };
  if (result.exchangeSlug === "lbank")
    return {
      headers: ["체결 ID", "주문 ID", "거래쌍", "매수·매도", "시각 원문 (의미 미확인)", "수량 원문", "대금 원문", "가격 원문", "수수료 원문", "매수 여부 원문", "메이커 여부 원문"],
      rows: result.records.map(row => ({
        id: row.sourceId,
        cells: [row.tradeId, row.orderId, row.symbol, side(row.side), row.sourceTimeRaw,
          row.amount, row.quoteAmount, row.price, money(row.fee, row.feeCurrency),
          row.isBuyerRaw === null ? null : String(row.isBuyerRaw),
          row.isMakerRaw === null ? null : String(row.isMakerRaw)],
      })),
    };
  if (result.exchangeSlug === "bitstamp")
    return {
      headers: ["거래 ID", "주문 ID", "거래쌍", "거래 유형 원문", "시각 원문 (시간대 미확인)", "기초 자산 증감 원문", "결제 자산 증감 원문", "가격 원문", "수수료 원문", "자전 거래 원문"],
      rows: result.records.map(row => ({
        id: row.sourceId,
        cells: [row.transactionId, row.orderId, row.symbol, row.typeRaw, row.sourceTimeRaw,
          row.baseAmount, row.quoteAmount, row.price, money(row.fee, row.feeCurrency),
          row.selfTradeRaw === null ? null : String(row.selfTradeRaw)],
      })),
    };
  if (result.exchangeSlug === "gopax")
    return {
      headers: ["체결 ID", "주문 ID", "거래쌍", "매수·매도 원문", "시각 원문", "기초 자산 수량 원문", "결제 자산 금액 원문", "가격 원문", "수수료 원문", "수수료 자산", "체결 역할 원문"],
      rows: result.records.map(row => ({
        id: row.sourceId,
        cells: [row.tradeId, row.orderId, row.symbol, row.sideRaw, row.sourceTimeRaw,
          row.baseAmount, row.quoteAmount, row.price, row.fee, row.feeAsset, row.positionRaw]
          .map(value => value === "" ? "빈 문자열" : value),
      })),
    };
  if (result.exchangeSlug === "mercado-bitcoin")
    return {
      headers: ["주문 ID", "거래쌍", "매수·매도", "상태 원문", "주문 유형", "주문 수량", "누적 체결량", "지정 가격", "정지 가격", "생성 시각 원문", "수정 시각 원문", "생성 시각 원문 (마이크로초)", "수정 시각 원문 (마이크로초)", "외부 주문 ID", "수수료", "수수료 통화"],
      rows: result.records.map(r => ({
        id: r.sourceId,
        cells: [r.orderId, r.symbol, side(r.side), r.statusRaw, r.orderTypeRaw, r.orderAmount, r.filledAmount,
          r.limitPrice, r.stopPrice, r.sourceTimeRaw, r.updatedTimeRaw, r.createdAtMicrosecondsRaw,
          r.updatedAtMicrosecondsRaw, r.externalId, r.fee, r.feeCurrency].map(v => v === "" ? "빈 문자열" : v),
      })),
    };
  if (result.exchangeSlug === "dex-trade")
    return {
      headers: [
        "주문 ID",
        "거래쌍",
        "매수·매도",
        "상태 원문",
        "주문 유형 원문",
        "생성 시각 원문",
        "완료 시각 원문",
        "주문 수량",
        "누적 체결량",
        "주문 가격",
        "주문 금액",
        "누적 체결 금액",
        "수수료율 (%)",
        "수수료 금액",
        "수수료 통화",
      ],
      rows: result.records.map((r) => ({
        id: r.sourceId,
        cells: [
          r.orderId,
          r.symbol,
          side(r.side),
          r.statusRaw,
          r.orderTypeRaw,
          r.sourceTimeRaw,
          r.completedTimeRaw,
          r.orderAmount,
          r.filledAmount,
          r.orderPrice,
          r.orderCost,
          r.filledCost,
          r.commissionRatePercent,
          r.fee,
          r.feeCurrency,
        ].map((v) => (v === "" ? "빈 문자열" : v)),
      })),
    };
  if (result.exchangeSlug === "tapbit" || result.exchangeSlug === "crypfine")
    return {
      headers: [
        "주문 ID",
        "거래쌍",
        "매수·매도",
        "상태 원문",
        "주문 시각 원문",
        "주문 유형",
        "주문 수량",
        "주문 금액",
        "주문 가격",
        "누적 체결량",
        "누적 체결 금액",
        "평균 체결가",
        "수수료 원문",
        "수수료 통화",
        "메이커 수수료율",
        "테이커 수수료율",
      ],
      rows: result.records.map((r) => ({
        id: r.sourceId,
        cells: [
          r.orderId,
          r.symbol,
          side(r.side),
          r.statusRaw,
          r.sourceTimeRaw,
          r.orderTypeRaw,
          r.orderAmount,
          r.orderCost,
          r.orderPrice,
          r.filledAmount,
          r.filledCost,
          r.averagePrice,
          r.fee,
          r.feeCurrency,
          r.makerFeeRate,
          r.takerFeeRate,
        ].map((v) => (v === "" ? "빈 문자열" : v)),
      })),
    };
  if (result.exchangeSlug === "websea")
    return {
      headers: [
        "주문 일련번호",
        "주문 ID",
        "매수·매도",
        "상태 원문",
        "주문 시각 원문",
        "주문 유형 원문",
        "주문 수량 원문",
        "주문 가격 원문",
        "주문 금액 원문",
        "누적 체결량 원문",
        "평균 체결가 원문",
        "체결 상세",
      ],
      rows: result.records.map((row) => ({
        id: row.sourceId,
        cells: [
          row.orderSn,
          row.orderId,
          side(row.side),
          row.statusRaw,
          row.sourceTimeRaw,
          row.orderTypeRaw,
          row.orderAmount,
          row.orderPrice,
          row.orderCost,
          row.filledAmount,
          row.averagePrice,
          row.detail.status === "not-requested"
            ? "미조회"
            : row.fills === null
              ? "미확인"
              : row.detail.fillsTruncated
                ? row.detail.fillsReceived +
                  "건 중 " +
                  row.fills.length +
                  "건 표시"
                : row.fills.length + "건 제공",
        ],
      })),
    };
  if (result.exchangeSlug === "ndax")
    return {
      headers: [
        "체결 ID",
        "거래 ID",
        "주문 ID",
        "거래쌍",
        "상품 ID",
        "매수·매도",
        "시각 원문 (TradeTime)",
        "시각 원문 (TradeTimeMS)",
        "수량 원문",
        "가격 원문",
        "금액 원문",
        "수수료 원문",
        "수수료 통화 ID",
      ],
      rows: result.records.map((row) => ({
        id: row.sourceId,
        cells: [
          row.executionId,
          row.tradeId,
          row.orderId,
          row.market?.symbol ?? null,
          row.instrumentId,
          side(row.side),
          row.sourceTimeRaw,
          row.tradeTimeMsRaw,
          row.amount,
          row.price,
          row.cost,
          row.fee,
          row.feeProductId,
        ],
      })),
    };
  if (result.exchangeSlug === "paymium")
    return {
      headers: [
        "주문 ID",
        "주문 유형",
        "상태 원문",
        "매수·매도",
        "생성 시각 원문",
        "수정 시각 원문",
        "통화 필드 원문",
        "주문 수량 원문",
        "주문 금액 원문",
        "누적 수량 원문",
        "누적 금액 원문",
        "가격 원문",
        "수수료 원문 (btc_fee)",
        "수수료 원문 (currency_fee)",
      ],
      rows: result.records.map((row) => ({
        id: row.sourceId,
        cells: [
          row.uuid,
          row.orderTypeRaw,
          row.stateRaw,
          side(row.side),
          row.sourceTimeRaw,
          row.updatedAtRaw,
          row.currencyRaw,
          row.orderAmount,
          row.currencyAmount,
          row.tradedBtc,
          row.tradedCurrency,
          row.orderPrice,
          row.btcFee,
          row.currencyFee,
        ],
      })),
    };
  if (result.exchangeSlug === "zebpay")
    return {
      headers: [
        "주문 ID",
        "상태 원문",
        "매수·매도",
        "시각 원문",
        "주문 수량 원문",
        "누적 체결량 원문",
        "남은 수량 원문",
        "주문 가격 원문",
        "수수료 원문",
        "세금 원문",
        "원천징수 원문 (TDS)",
        "수수료 통화",
        "체결 상세",
      ],
      rows: result.records.map((row) => ({
        id: row.sourceId,
        cells: [
          row.orderId,
          row.statusRaw,
          side(row.side),
          row.sourceTimeRaw,
          row.orderAmount,
          row.filledAmount,
          row.remainingAmount,
          row.orderPrice,
          row.fees,
          row.tax,
          row.tds,
          row.feeCurrency,
          row.detailStatus === "not-requested"
            ? "조회 범위 밖"
            : row.fills === null
              ? "미확인"
              : row.detail?.fillsReceived != null &&
                  row.detail.fillsReceived > row.fills.length
                ? `${row.detail.fillsReceived}건 중 ${row.fills.length}건 표시`
                : `${row.fills.length}건 제공`,
        ],
      })),
    };
  if (result.exchangeSlug === "bit2me")
    return {
      headers: [
        "체결 ID",
        "주문 ID",
        "매수·매도",
        "체결 생성 시각 원문",
        "수량",
        "가격",
        "금액",
        "수수료",
      ],
      rows: result.records.map((row) => ({
        id: row.sourceId,
        cells: [
          row.tradeId,
          row.orderId,
          side(row.side),
          row.sourceTimeRaw,
          money(row.amount, row.amountCurrency),
          money(row.price, row.priceCurrency),
          money(row.cost, row.costCurrency),
          money(row.fee, row.feeCurrency),
        ],
      })),
    };
  if (result.exchangeSlug === "cex-io")
    return {
      headers: [
        "주문 ID",
        "매수·매도",
        "시각 원문",
        "마지막 거래 시각 원문",
        "주문 수량 원문",
        "남은 수량 원문",
        "주문 가격 원문",
        "메이커 수수료율 (%)",
        "테이커 수수료율 (%)",
        "수수료 필드 원문",
      ],
      rows: result.records.map((row) => ({
        id: row.sourceId,
        cells: [
          row.orderId ?? row.id,
          side(row.side),
          row.sourceTimeRaw,
          row.lastTxTimeRaw,
          row.orderAmount,
          row.remainingAmount,
          row.orderPrice,
          row.makerFeeRatePercent,
          row.takerFeeRatePercent,
          row.sourceFeeFields.length
            ? row.sourceFeeFields
                .map((fee) => `${fee.field}: ${fee.amount ?? "미제공"}`)
                .join(" / ")
            : null,
        ],
      })),
    };
  if (result.exchangeSlug === "hibt")
    return {
      headers: [
        "주문 ID",
        "매수·매도",
        "완료 시각 원문",
        "주문 수량 원문",
        "누적 체결량 원문",
        "누적 금액 원문",
        "평균 가격 원문",
        "수수료",
      ],
      rows: result.records.map((row) => ({
        id: row.sourceId,
        cells: [
          row.orderId,
          side(row.side),
          row.sourceTimeRaw,
          row.orderSize,
          row.sourceExecutedQuantity,
          row.sourceTurnover,
          row.averagePrice,
          row.fee,
        ],
      })),
    };
  if (result.exchangeSlug === "coinw")
    return {
      headers: [
        "주문 ID",
        "매수·매도",
        "시각 원문",
        "주문 수량",
        "주문 가격",
        "수수료 원문",
      ],
      rows: result.records.map((row) => ({
        id: row.sourceId,
        cells: [
          row.orderId,
          side(row.side),
          row.sourceTimeRaw,
          money(row.orderSize, row.orderSizeCurrency),
          money(row.orderPrice, row.orderPriceCurrency),
          row.fee,
        ],
      })),
    };
  return {
    headers: [
      "체결 식별자",
      "주문 ID",
      "매수·매도",
      "시각 원문",
      "체결 수량 원문",
      "체결 금액 원문",
      "수수료 원문",
      "수수료 통화 ID",
    ],
    rows: result.records.map((row) => ({
      id: row.sourceId,
      cells: [
        row.tradeId ?? row.matchId ?? row.id,
        row.orderId,
        side(row.side),
        row.matchTimeRaw,
        row.execQty,
        row.execAmt,
        row.fee,
        row.feeCurrencyId,
      ],
    })),
  };
}

/** Nested provider fills stay separate from order aggregates and have no exchange fill ID. */
export function rawSourceFillTable(
  result: RawSourceHistoryResult,
): SourceTable | null {
  if (result.exchangeSlug === "websea")
    return {
      headers: [
        "주문 일련번호",
        "체결 ID",
        "체결 시각 원문",
        "수량 원문",
        "가격 원문",
        "금액 원문",
        "수수료 원문",
        "수수료 통화",
      ],
      rows: result.records.flatMap((order) =>
        (order.fills ?? []).map((fill) => ({
          id: fill.sourceId,
          cells: [
            order.orderSn,
            fill.tradeId,
            fill.sourceTimeRaw,
            fill.amount,
            fill.price,
            fill.cost,
            fill.fee,
            fill.feeCurrency,
          ],
        })),
      ),
    };
  if (result.exchangeSlug !== "zebpay") return null;
  return {
    headers: [
      "주문 ID",
      "자료 순서",
      "시각 원문",
      "수량 원문",
      "가격 원문",
      "금액 원문",
      "수수료 원문",
      "당일 수수료 원문",
      "세금 원문",
      "원천징수 원문 (TDS)",
      "총수수료 필드 원문",
      "수수료 통화",
    ],
    rows: result.records.flatMap((order) =>
      (order.fills ?? []).map((fill, index) => ({
        id: fill.sourceId,
        cells: [
          order.orderId,
          String(index + 1),
          fill.sourceTimeRaw,
          fill.amount,
          fill.price,
          fill.cost,
          fill.fees,
          fill.intradayFees,
          fill.tax,
          fill.tds,
          fill.totalFees,
          fill.feeCurrency,
        ],
      })),
    ),
  };
}
