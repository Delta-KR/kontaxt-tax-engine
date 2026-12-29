import {
  exmoSpotHistoryResultSchema,
  EXMO_SPOT_MAX_RESULT_BYTES,
} from "./exmo-spot-history";
import {
  reviewSpotLedgerRecords,
  spotLedgerSource,
  type SpotLedgerFill,
} from "./spot-ledger-records";
import {
  DirectSpotLedgerError,
  fail,
  ledgerDecimal,
} from "./spot-ledger-values";

/** EXMO's native /v1.1/user_trades is the fixed spot execution endpoint. Its
 * amount is the gross trade total; commission_amount/currency are separate.
 * user_trades and order_trades share the execution schema (date: Unix seconds).
 * https://github.com/exmo-dev/exmo-skills-hub/blob/01cc0ddde84e8ab105cb8f7e1a5a6f9fd2f8ca91/skills/exmo/SKILL.md */
export function reviewExmoSpotHistory(result: unknown) {
  try {
    if (
      new TextEncoder().encode(JSON.stringify(result)).byteLength >
      EXMO_SPOT_MAX_RESULT_BYTES
    )
      return fail();
    const parsed = exmoSpotHistoryResultSchema.safeParse(result);
    if (!parsed.success) return fail();
    return reviewSpotLedgerRecords(
      parsed.data,
      (row, symbol): SpotLedgerFill => {
        const raw = spotLedgerSource(row);
        const allowed = [
          "trade_id",
          "date",
          "type",
          "pair",
          "order_id",
          "quantity",
          "price",
          "amount",
          "exec_type",
          "commission_amount",
          "commission_currency",
          "commission_percent",
          "client_id",
        ];
        if (Object.keys(raw).some((key) => !allowed.includes(key)))
          return fail();
        const text = (key: string): string => {
          const value = raw[key];
          if (
            typeof value !== "string" ||
            !value ||
            value.length > 256 ||
            /[\u0000-\u001f\u007f]/.test(value)
          )
            return fail();
          return value;
        };
        if (
          raw.pair !== symbol.replace("/", "_") ||
          (raw.type !== "buy" && raw.type !== "sell") ||
          (raw.exec_type !== "maker" && raw.exec_type !== "taker")
        )
          return fail();
        const tradeId = text("trade_id"),
          orderId = text("order_id"),
          date = text("date");
        if (
          !/^[1-9]\d{0,39}$/.test(tradeId) ||
          !/^[1-9]\d{0,39}$/.test(orderId) ||
          !/^\d+$/.test(date) ||
          !Number.isSafeInteger(Number(date) * 1000)
        )
          return fail();
        if (raw.commission_percent !== undefined)
          ledgerDecimal(text("commission_percent"), false);
        if (raw.client_id !== undefined) text("client_id");
        return {
          tradeId,
          orderId,
          time: Number(date) * 1000,
          side: raw.type,
          price: text("price"),
          amount: text("quantity"),
          cost: text("amount"),
          fee: text("commission_amount"),
          feeCurrency: text("commission_currency"),
        };
      },
    );
  } catch {
    throw new DirectSpotLedgerError();
  }
}
