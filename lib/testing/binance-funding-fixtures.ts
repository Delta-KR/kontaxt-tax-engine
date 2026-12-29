import { parseFundingPage, type FundingResult, type FundingScope } from '@/lib/connectors/binance-funding';

// Synthetic specification fixtures, not downloaded records or a live-account test.
// Official field examples: checked 2026-09-09
// https://developers.binance.com/en/docs/catalog/core-trading-wallet/api/rest-api/capital
export const fundingPermissions = { enableReading: true, enableFixReadOnly: false,
  enableWithdrawals: false, enableInternalTransfer: false, enableMargin: false,
  enableFutures: false, permitsUniversalTransfer: false, enableVanillaOptions: false,
  enableFixApiTrade: false, enableSpotAndMarginTrading: false, enablePortfolioMarginTrading: false };
export const syntheticDeposit = {
  id: '9007199254740993123', coin: 'USDT', amount: '0.000000000000000001', status: 1,
  network: 'ETH', address: `0x${'1'.repeat(40)}`, sourceAddress: `0x${'2'.repeat(40)}`,
  addressTag: '', txId: `0x${'a'.repeat(64)}`, transferType: 0, walletType: 0,
  insertTime: 1788278400123, completeTime: 1788278460123,
};
export const syntheticWithdrawal = {
  id: 'synthetic-withdrawal-001', coin: 'USDT', amount: '9007199254740993.123456789012345678',
  transactionFee: '0.000000000000000001', status: 6, address: `0x${'3'.repeat(40)}`,
  txId: 'Internal', transferType: 1, applyTime: '2026-09-01 01:02:03', completeTime: '', walletType: 1,
};
export function syntheticFundingResult(ownerId: string, scope: FundingScope, partial = false): FundingResult {
  const accountId = 'a'.repeat(64);
  const deposits = parseFundingPage(partial ? Array.from({ length: 1000 }, (_, i) => ({ ...syntheticDeposit, id: `synthetic-${i}`, coin: scope.coin })) : [{ ...syntheticDeposit, coin: scope.coin }], 'deposit', accountId, scope.coin);
  const withdrawals = parseFundingPage([{ ...syntheticWithdrawal, coin: scope.coin }], 'withdrawal', accountId, scope.coin);
  if (!deposits || !withdrawals) throw new Error('Invalid synthetic fixture');
  return { ownerId, accountId, scope: { coin: scope.coin, startDate: scope.startDate, endDate: scope.endDate }, requestedRange: { startTime: Date.parse(`${scope.startDate}T00:00:00+09:00`), endTime: Math.min(Date.parse(`${scope.endDate}T23:59:59.999+09:00`), Date.now()) },
    requestedAt: new Date().toISOString(), fetchedAt: new Date().toISOString(), source: 'Binance USER_DATA', connectorValidation: 'synthetic-only',
    coverageBasis: 'requested-first-pages', status: partial ? 'partial' : 'pages-returned', deposits, withdrawals };
}
