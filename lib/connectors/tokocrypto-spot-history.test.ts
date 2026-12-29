import { describe, expect, it } from 'vitest';
import { makeTokocryptoSourceResult } from '@/lib/testing/tokocrypto-source-fixtures';
import { spotHistoryLimits, spotHistoryProviderTimeFilter, spotHistoryResultSchema, spotHistoryCsv, spotHistoryJson } from './spot-history';

const owner = '00000000-0000-4000-8000-000000000001';
describe('Tokocrypto native source evidence', () => {
  it('keeps the app window separate from retention and claims no completed coverage', () => {
    expect(spotHistoryLimits('tokocrypto')).toEqual({ maxDays: 31 });
    expect(spotHistoryProviderTimeFilter('tokocrypto')).toBe('from-to-requested-unverified');
    expect(spotHistoryResultSchema.parse(makeTokocryptoSourceResult(owner))).toMatchObject({ coverage: 'unverified', taxImport: false, permissionVerification: 'not-verified' });
  });
  it.each(['provider', 'adapter', 'range', 'native-symbol', 'base', 'quote', 'scope', 'page-count', 'duplicate-id', 'row-position', 'row-id', 'permissions', 'null-market-pointers'] as const)('rejects inconsistent %s evidence', field => {
    const result = makeTokocryptoSourceResult(owner), proof = result.tokocryptoEvidence!;
    switch (field) {
      case 'provider': result.exchangeSlug = 'bingx'; break;
      case 'adapter': result.adapterId = 'bingx'; break;
      case 'range': proof.request.endTime--; break;
      case 'native-symbol': proof.market.symbol = 'ETH_USDT'; break;
      case 'base': proof.market.base = 'ETH'; break;
      case 'quote': proof.market.quote = 'IDR'; break;
      case 'scope': result.scope.symbol = 'ETH/USDT'; break;
      case 'page-count': proof.pageTradeIds = []; break;
      case 'duplicate-id': proof.pageTradeIds.push(proof.pageTradeIds[0]); break;
      case 'row-position': result.records[0].row = 1; break;
      case 'row-id': result.records[0].id = '987'; break;
      case 'permissions': result.permissionVerification = 'read-only-verified'; break;
      case 'null-market-pointers': proof.market.rawJson = null; break;
    }
    expect(spotHistoryResultSchema.safeParse(result).success).toBe(false);
  });
  it('preserves unknown gross, signed commission and tax fields in JSON and CSV', () => {
    const result = makeTokocryptoSourceResult(owner, { missingQuoteQty: true, commission: '-0.25' });
    const decoded = JSON.parse(spotHistoryJson(result)), csv = spotHistoryCsv(result);
    expect(decoded.records[0]).toMatchObject({ cost: null, fees: [{ currency: 'TKO', cost: '-0.25' }] });
    expect(JSON.parse(decoded.records[0].rawJson)).toMatchObject({ taxAmount: '0.0942900000000000', taxRate: '0.0021000000000000', rebateStatus: '10' });
    expect(csv).toContain('tokocrypto_evidence');
    expect(csv).toContain('Missing fields remain null');
    expect(csv).toContain('not verified exchange account identity');
    expect(csv).toContain('0.0942900000000000');
    expect(csv).not.toContain('native account identity and read-only permissions were checked');
  });
});
