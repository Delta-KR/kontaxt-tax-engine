# Kraken specification-based synthetic fixture

`trades-spec-synthetic.csv` is authored test data based on official field definitions. It is NOT a CSV downloaded from a Kraken account and does not establish real-file support validation. Its TEST IDs and amounts are invented for deterministic tests. No customer data is included.

Sources verified 2026-09-08:
- https://support.kraken.com/articles/360001184886-how-to-interpret-trades-history-fields: txid is the execution ID; ordertxid can repeat; UTC time; cost excludes fee; fee is quote-equivalent, not necessarily the actually debited asset.
- https://docs.kraken.com/api-reference/account-data/request-export-report: API export spells the order field `ordertype`; support article spells it `order-type`. Both documented aliases are tested; simultaneous aliases are rejected as duplicate.
- https://support.kraken.com/articles/208267878-how-to-export-your-account-history: Trades exports, all fields, CSV; Ledgers separate.
- https://api.kraken.com/0/public/AssetPairs: public response inspected 2026-09-08 for deterministic `kraken-pairs.ts`; 75 observed pairs for 14 crypto bases and selected quote currencies. This is market metadata, not a downloaded trade CSV.

Validation record: manifest `validationStatus: spec_verified` stays as data until a separately authorized anonymized actual CSV is tested end to end. This synthetic fixture must keep its provenance.
