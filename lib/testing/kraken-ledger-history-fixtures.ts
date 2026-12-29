import { krakenLedgerResultSchema, krakenLedgerFieldStates, krakenLedgerSourceId,
  KRAKEN_LEDGER_ASSETS, type KrakenLedgerScope, type KrakenLedgerRaw } from '@/lib/connectors/kraken-ledger-history';

/** Synthetic values only, not an authenticated Kraken response. */
export function syntheticKrakenLedger(ownerId: string, scope: KrakenLedgerScope) {
  const accountId = 'a'.repeat(64), startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const raw: KrakenLedgerRaw = { time: `${startTime / 1000 + 120}.123456789`, type: 'trade', aclass: 'currency',
    asset: KRAKEN_LEDGER_ASSETS[scope.asset].internal, refid: 'T-SHARED-REFERENCE', subtype: '',
    amount: '-9007199254740993.123456789012345678', fee: '-0.000000000000000001', balance: null };
  const second: KrakenLedgerRaw = { time: `${startTime / 1000 + 119}.999999999`, type: 'trade', aclass: 'currency',
    asset: raw.asset, refid: raw.refid, amount: '+0', fee: '', balance: '0.0000' };
  return krakenLedgerResultSchema.parse({ schemaVersion: 1, ownerId, accountId, scope,
    requestedRange: { startTime, endExclusive: Date.parse(`${scope.endDate}T00:00:00+09:00`) + 86_400_000 },
    requestedAt: new Date().toISOString(), fetchedAt: new Date().toISOString(), source: 'Kraken main wallet trade ledgers',
    endpoint: '/0/private/Ledgers', walletType: 'main', status: 'complete', coverageBasis: 'provider-pages',
    count: 2, boundaryExcludedCount: 0, pagesRead: 1, numberEncoding: 'exact-text-with-json-number-fields',
    connectorValidation: 'spec-and-synthetic', records: [raw, second].map((value, i) => ({
      ledgerId: `L-SYNTHETIC-${i + 1}`, sourceId: krakenLedgerSourceId(accountId, `L-SYNTHETIC-${i + 1}`),
      raw: value, jsonNumberFields: ['time'], ...krakenLedgerFieldStates(value),
    })),
  });
}
