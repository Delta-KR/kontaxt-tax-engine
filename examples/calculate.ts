// 바이낸스 현물 체결 CSV 한 개를 읽어 2029년 세액을 계산한다. 거래와 환율은 지어낸 값이다.
//   npm run example
import { calculateTax } from '@/lib/engine/tax-calculator';
import { dedupeParsedTransactions } from '@/lib/engine/dedupe';
import { StaticExchangeRateProvider } from '@/lib/engine/exchange-rate';
import { normalize } from '@/lib/engine/normalizer';
import { parseText } from '@/lib/parsers/binance-spot.parser';

const csv = `Time,Pair,Side,Price,Executed,Amount,Fee
29-02-10 01:30:00,BTCUSDT,BUY,40000.00,0.1BTC,4000USDT,4USDT
29-06-15 05:15:00,BTCUSDT,BUY,50000.00,0.05BTC,2500USDT,2.5USDT
29-10-20 07:20:00,BTCUSDT,SELL,70000.00,0.1BTC,7000USDT,7USDT`;

// 실제로 쓸 때는 거래일마다 확인한 환율을 넣는다.
const rates = new StaticExchangeRateProvider([
  ['2029-02-10', 'USDT', 'KRW', 1400],
  ['2029-06-15', 'USDT', 'KRW', 1400],
  ['2029-10-20', 'USDT', 'KRW', 1400],
]);

const parsed = dedupeParsedTransactions(parseText(csv)).unique;
const transactions = [
  // 국내 거래소에서 원화로 USDT를 먼저 샀다. 이 기록이 빠지면 USDT로 코인을 산 거래가 '산 기록이 없는 매도'가 된다.
  {
    id: 'usdt-buy', date: new Date('2029-02-01T10:00:00+09:00'), type: 'BUY' as const, coin: 'USDT', amount: 7000,
    pricePerUnitKRW: 1400, totalKRW: 9_800_000, feeKRW: 4_900, exchange: 'Upbit', originalCurrency: 'KRW',
  },
  ...(await normalize(parsed, rates)),
];
const result = calculateTax({ transactions, year: 2029 });

const won = (value: number) => `${value.toLocaleString('ko-KR')}원`;
console.log(`읽은 거래: ${parsed.length}건`);
for (const gain of result.realizedGains) {
  console.log(`${gain.coin} 매도 ${gain.sellAmount}: 손익 ${won(gain.pnlKRW)}`);
}
console.log(`순손익: ${won(result.netPnLKRW)}`);
console.log(`과세표준: ${won(result.taxableIncomeKRW)}`);
console.log(`세액: ${won(result.taxAmountKRW)} (소득세 ${won(result.incomeTaxKRW)} + 지방소득세 ${won(result.localTaxKRW)})`);
for (const warning of result.warnings) console.log(`확인할 것: ${warning}`);
