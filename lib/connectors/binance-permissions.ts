import { z } from 'zod';

// Shared key permissions only; account trading flags do not authorize a key.
const writes = [
  'enableWithdrawals', 'enableInternalTransfer', 'enableMargin', 'enableFutures',
  'permitsUniversalTransfer', 'enableVanillaOptions', 'enableFixApiTrade',
  'enableSpotAndMarginTrading', 'enablePortfolioMarginTrading',
] as const;

export function assertBinanceReadOnly(value: unknown) {
  const parsed = z.record(z.string(), z.unknown()).safeParse(value);
  if (!parsed.success || parsed.data.enableReading !== true ||
    writes.some((key) => parsed.data[key] !== false)) {
    return false;
  }
  // Fail closed if Binance adds a new enabled permission we have not reviewed.
  const knownRead = new Set(['enableReading', 'enableFixReadOnly']);
  if (Object.entries(parsed.data).some(([key, value]) =>
    /^(enable|permit)/i.test(key) && value === true && !knownRead.has(key))) {
    return false;
  }
  return true;
}
