# Bitfinex source Trades CSV fixture

Synthetic values only. No downloaded account file or private API was used.

The header and optional `FEE PERC` distinction come from Bitfinex's own report generator at commit `69c7bb9f7a08ff46d1da2e4693af1012cfd2b4ab`: [getTradesFileJobData and getOrderTradesFileJobData](https://github.com/bitfinexcom/bfx-report/blob/69c7bb9f7a08ff46d1da2e4693af1012cfd2b4ab/workers/loc.api/generate-report-file/report.file.job.data.js).

The official [Trades report guide](https://support.bitfinex.com/hc/en-us/articles/115003361173-What-are-my-Trades-Reports) allows selecting a date format. Dates, signed amounts, fees, percentages and currency strings stay raw. These columns do not establish spot versus margin, timezone, account identity, full account history or tax meaning. The reader does not convert this file into tax trades. Long numeric strings are intentional; JSON round trips preserve them, annotated CSV protects them with a leading quote.

The fixture's exact header was checked against current official source on 2026-09-16. The generated sample is specification evidence, not a downloaded-export verification.
